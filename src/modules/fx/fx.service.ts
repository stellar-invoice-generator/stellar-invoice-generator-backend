/**
 * @file src/modules/fx/fx.service.ts
 * @summary Pluggable Fiat-to-Crypto FX Quote Service (USD/EUR to XLM/USDC) with in-memory TTL cache,
 *          stale-rate rejection, provider fallback, and configurable rate-lock window.
 *
 * Purpose:
 *   Allows merchants to quote and denominate invoices in fiat currencies (USD, EUR) and
 *   automatically compute exact 7-decimal Stellar crypto amounts (XLM, USDC) using
 *   high-precision Decimal arithmetic.
 *
 * Inputs:
 *   - fiatCurrency ('USD' | 'EUR'), fiatAmount (positive decimal string), assetCode ('XLM' | 'USDC').
 *
 * Outputs:
 *   - FxConversionQuote with 7-decimal cryptoAmount, rate, lockedUntil, lockTtlSeconds, provider, cached.
 *
 * Interacting Modules:
 *   - Consumed by modules/fx/fx.controller.ts and modules/invoices/invoices.service.ts.
 *   - Uses utils/amount.util.ts (Decimal arithmetic), utils/logger.util.ts,
 *     and middleware/errorHandler.middleware.ts.
 */

import {
  BadRequestError,
  ServiceUnavailableError,
} from '../../middleware/errorHandler.middleware.js';
import {
  formatStellarAmount,
  toDecimal,
} from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';

export const SUPPORTED_FIAT_CURRENCIES = ['USD', 'EUR'] as const;
export type FiatCurrency = (typeof SUPPORTED_FIAT_CURRENCIES)[number];

export const SUPPORTED_FX_ASSETS = ['XLM', 'USDC'] as const;
export type FxAssetCode = (typeof SUPPORTED_FX_ASSETS)[number];

export const DEFAULT_CACHE_TTL_MS = 60_000; // 60 seconds
export const DEFAULT_MAX_RATE_AGE_MS = 300_000; // 5 minutes
export const DEFAULT_RATE_LOCK_TTL_MS = 900_000; // 15 minutes
export const DEFAULT_MAX_FUTURE_SKEW_MS = 30_000; // 30 seconds clock skew tolerance

/**
 * Raw FX rate quote returned by an IFxRateProvider.
 * `rate` represents the fiat price of 1 unit of `assetCode` (e.g., 0.125 USD per 1 XLM).
 */
export interface FxRateQuote {
  fiatCurrency: FiatCurrency;
  assetCode: FxAssetCode;
  rate: string;
  fetchedAt: Date;
  provider: string;
}

/**
 * Computed fiat-to-crypto conversion quote with rate-lock expiration metadata.
 */
export interface FxConversionQuote {
  fiatCurrency: FiatCurrency;
  fiatAmount: string;
  assetCode: FxAssetCode;
  cryptoAmount: string;
  rate: string;
  lockedUntil: Date;
  lockTtlSeconds: number;
  fetchedAt: Date;
  provider: string;
  cached: boolean;
}

export interface FxQuoteRequest {
  fiatCurrency: FiatCurrency;
  fiatAmount: string;
  assetCode: FxAssetCode;
  lockTtlMs?: number;
}

/**
 * Pluggable FX oracle provider interface.
 */
export interface IFxRateProvider {
  readonly name: string;
  getRate(fiatCurrency: FiatCurrency, assetCode: FxAssetCode): Promise<FxRateQuote>;
}

/**
 * Specialized 503 error thrown when a provider returns a stale or clock-skewed FX rate.
 */
export class StaleFxRateError extends ServiceUnavailableError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export interface CoinGeckoProviderOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

const COINGECKO_ASSET_IDS: Record<FxAssetCode, string> = {
  XLM: 'stellar',
  USDC: 'usd-coin',
};

/**
 * Live FX rate provider backed by CoinGecko's public simple price API.
 */
export class CoinGeckoFxRateProvider implements IFxRateProvider {
  readonly name = 'coingecko';
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(options: CoinGeckoProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://api.coingecko.com/api/v3').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
  }

  async getRate(fiatCurrency: FiatCurrency, assetCode: FxAssetCode): Promise<FxRateQuote> {
    const coinId = COINGECKO_ASSET_IDS[assetCode];
    const vsCurrency = fiatCurrency.toLowerCase();
    const url = `${this.baseUrl}/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=${encodeURIComponent(vsCurrency)}&include_last_updated_at=true`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`CoinGecko HTTP ${response.status}`);
      }

      const body = (await response.json()) as Record<
        string,
        Record<string, number | undefined> | undefined
      >;
      const entry = body?.[coinId];
      const rawPrice = entry?.[vsCurrency];

      if (typeof rawPrice !== 'number' || !Number.isFinite(rawPrice) || rawPrice <= 0) {
        throw new Error(`Invalid CoinGecko price for ${assetCode}/${fiatCurrency}`);
      }

      const lastUpdatedAt = entry?.last_updated_at;
      const fetchedAt =
        typeof lastUpdatedAt === 'number' && Number.isFinite(lastUpdatedAt) && lastUpdatedAt > 0
          ? new Date(lastUpdatedAt * 1000)
          : new Date(this.now());

      return {
        fiatCurrency,
        assetCode,
        rate: formatStellarAmount(rawPrice),
        fetchedAt,
        provider: this.name,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export type StaticFxRatesMap = Partial<Record<`${FiatCurrency}:${FxAssetCode}`, string>>;

const DEFAULT_STATIC_RATES: Record<`${FiatCurrency}:${FxAssetCode}`, string> = {
  'USD:USDC': '1.0000000',
  'USD:XLM': '0.1200000',
  'EUR:USDC': '0.9200000',
  'EUR:XLM': '0.1100000',
};

/**
 * Deterministic FX rate provider useful for fallback, local development, and testing.
 */
export class StaticFxRateProvider implements IFxRateProvider {
  readonly name: string;
  private readonly rates: Record<string, string>;
  private readonly now: () => number;

  constructor(options?: {
    name?: string;
    rates?: StaticFxRatesMap;
    now?: () => number;
  }) {
    this.name = options?.name ?? 'static-fallback';
    this.rates = {
      ...DEFAULT_STATIC_RATES,
      ...(options?.rates ?? {}),
    };
    this.now = options?.now ?? (() => Date.now());
  }

  async getRate(fiatCurrency: FiatCurrency, assetCode: FxAssetCode): Promise<FxRateQuote> {
    const key = `${fiatCurrency}:${assetCode}`;
    const rate = this.rates[key];
    if (!rate) {
      throw new Error(`No static FX rate configured for ${key}`);
    }

    return {
      fiatCurrency,
      assetCode,
      rate: formatStellarAmount(rate),
      fetchedAt: new Date(this.now()),
      provider: this.name,
    };
  }
}

interface CacheEntry {
  quote: FxRateQuote;
  cachedAtMs: number;
}

export interface FxServiceOptions {
  primaryProvider: IFxRateProvider;
  fallbackProviders?: IFxRateProvider[];
  cacheTtlMs?: number;
  maxRateAgeMs?: number;
  rateLockTtlMs?: number;
  maxFutureSkewMs?: number;
  now?: () => number;
}

export interface FxServiceDeps {
  getQuote: (request: FxQuoteRequest) => Promise<FxConversionQuote>;
}

/**
 * Live Fiat-to-Crypto FX Quote Service with TTL caching, stale-rate rejection,
 * ordered provider fallback, and exact 7-decimal Stellar conversion arithmetic.
 */
export class FxService implements FxServiceDeps {
  private readonly providers: IFxRateProvider[];
  private readonly cacheTtlMs: number;
  private readonly maxRateAgeMs: number;
  private readonly rateLockTtlMs: number;
  private readonly maxFutureSkewMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: FxServiceOptions) {
    this.providers = [options.primaryProvider, ...(options.fallbackProviders ?? [])];
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxRateAgeMs = options.maxRateAgeMs ?? DEFAULT_MAX_RATE_AGE_MS;
    this.rateLockTtlMs = options.rateLockTtlMs ?? DEFAULT_RATE_LOCK_TTL_MS;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  clearCache(): void {
    this.cache.clear();
  }

  private validateRateQuote(quote: FxRateQuote, nowMs: number): void {
    const rateDec = toDecimal(quote.rate);
    if (!rateDec.isFinite() || rateDec.lte(0)) {
      throw new Error(`Provider "${quote.provider}" returned non-positive FX rate "${quote.rate}"`);
    }

    const fetchedAtMs = quote.fetchedAt instanceof Date ? quote.fetchedAt.getTime() : NaN;
    if (!Number.isFinite(fetchedAtMs)) {
      throw new StaleFxRateError(`Provider "${quote.provider}" returned an invalid rate timestamp.`);
    }

    const ageMs = nowMs - fetchedAtMs;
    if (ageMs > this.maxRateAgeMs) {
      throw new StaleFxRateError(
        `FX rate from provider "${quote.provider}" is stale (${ageMs}ms old; max allowed ${this.maxRateAgeMs}ms).`,
        {
          provider: quote.provider,
          ageMs,
          maxRateAgeMs: this.maxRateAgeMs,
        },
      );
    }

    if (ageMs < -this.maxFutureSkewMs) {
      throw new StaleFxRateError(
        `FX rate timestamp from provider "${quote.provider}" is too far in the future.`,
        {
          provider: quote.provider,
          skewMs: -ageMs,
          maxFutureSkewMs: this.maxFutureSkewMs,
        },
      );
    }
  }

  private async resolveRate(
    fiatCurrency: FiatCurrency,
    assetCode: FxAssetCode,
  ): Promise<{ quote: FxRateQuote; cached: boolean }> {
    const nowMs = this.now();
    const cacheKey = `${fiatCurrency}:${assetCode}`;
    const existing = this.cache.get(cacheKey);

    if (existing && nowMs - existing.cachedAtMs < this.cacheTtlMs) {
      const rateAgeMs = nowMs - existing.quote.fetchedAt.getTime();
      if (rateAgeMs <= this.maxRateAgeMs && rateAgeMs >= -this.maxFutureSkewMs) {
        return { quote: existing.quote, cached: true };
      }
      this.cache.delete(cacheKey);
    }

    let lastError: unknown;
    let sawStaleError: StaleFxRateError | null = null;

    for (const provider of this.providers) {
      try {
        const quote = await provider.getRate(fiatCurrency, assetCode);
        this.validateRateQuote(quote, this.now());

        const normalizedQuote: FxRateQuote = {
          ...quote,
          rate: formatStellarAmount(quote.rate),
        };

        this.cache.set(cacheKey, {
          quote: normalizedQuote,
          cachedAtMs: this.now(),
        });

        return { quote: normalizedQuote, cached: false };
      } catch (err) {
        lastError = err;
        if (err instanceof StaleFxRateError) {
          sawStaleError = err;
        }
        logger.warn(
          {
            provider: provider.name,
            fiatCurrency,
            assetCode,
            err: err instanceof Error ? err.message : String(err),
          },
          'FX rate provider failed; attempting fallback if available',
        );
      }
    }

    if (sawStaleError) {
      throw sawStaleError;
    }

    throw new ServiceUnavailableError(
      `Unable to fetch live FX rate for ${fiatCurrency}/${assetCode} from any configured provider.`,
      {
        fiatCurrency,
        assetCode,
        lastError: lastError instanceof Error ? lastError.message : String(lastError),
      },
    );
  }

  /**
   * Computes a rate-locked fiat-to-crypto conversion quote using 28-digit Decimal precision
   * rounded half-up to Stellar's 7-decimal stroop standard.
   */
  async getQuote(request: FxQuoteRequest): Promise<FxConversionQuote> {
    const fiatCurrency = request.fiatCurrency.toUpperCase() as FiatCurrency;
    const assetCode = request.assetCode.toUpperCase() as FxAssetCode;

    if (!SUPPORTED_FIAT_CURRENCIES.includes(fiatCurrency)) {
      throw new BadRequestError(
        `Unsupported fiat currency "${request.fiatCurrency}". Supported: ${SUPPORTED_FIAT_CURRENCIES.join(', ')}`,
      );
    }

    if (!SUPPORTED_FX_ASSETS.includes(assetCode)) {
      throw new BadRequestError(
        `Unsupported FX crypto asset "${request.assetCode}". Supported: ${SUPPORTED_FX_ASSETS.join(', ')}`,
      );
    }

    const fiatDec = toDecimal(request.fiatAmount);
    if (!fiatDec.isFinite() || fiatDec.lte(0)) {
      throw new BadRequestError('Fiat amount must be greater than 0.');
    }

    const lockTtlMs = request.lockTtlMs ?? this.rateLockTtlMs;
    if (!Number.isFinite(lockTtlMs) || lockTtlMs <= 0) {
      throw new BadRequestError('Rate lock TTL must be a positive duration.');
    }

    const { quote, cached } = await this.resolveRate(fiatCurrency, assetCode);
    const rateDec = toDecimal(quote.rate);

    // cryptoAmount = fiatAmount / (fiat price per 1 crypto unit), strictly formatted to 7 decimals
    const cryptoDec = fiatDec.dividedBy(rateDec);
    const cryptoAmount = formatStellarAmount(cryptoDec);

    if (toDecimal(cryptoAmount).lte(0)) {
      throw new BadRequestError(
        `Converted ${assetCode} amount rounds to 0 stroops; increase fiatAmount.`,
      );
    }

    const nowMs = this.now();
    const lockedUntil = new Date(nowMs + lockTtlMs);

    return {
      fiatCurrency,
      fiatAmount: fiatDec.toFixed(2),
      assetCode,
      cryptoAmount,
      rate: quote.rate,
      lockedUntil,
      lockTtlSeconds: Math.round(lockTtlMs / 1000),
      fetchedAt: quote.fetchedAt,
      provider: quote.provider,
      cached,
    };
  }
}

/**
 * Creates the default application FxService using CoinGecko as primary oracle
 * with StaticFxRateProvider as deterministic fallback.
 */
export function createDefaultFxService(): FxService {
  return new FxService({
    primaryProvider: new CoinGeckoFxRateProvider(),
    fallbackProviders: [new StaticFxRateProvider()],
  });
}

export const defaultFxService = createDefaultFxService();
