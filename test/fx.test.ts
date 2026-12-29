/**
 * @file test/fx.test.ts
 * @summary Unit and HTTP integration tests for the Live Fiat-to-Crypto FX Quote Service
 *          (precision, TTL caching, stale-rate rejection, provider fallback, HTTP endpoint,
 *          and fiat-denominated invoice creation).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CoinGeckoFxRateProvider,
  FxRateQuote,
  FxService,
  IFxRateProvider,
  StaleFxRateError,
  StaticFxRateProvider,
} from '../src/modules/fx/fx.service.js';
import { createInvoice } from '../src/modules/invoices/invoices.service.js';
import { ServiceUnavailableError } from '../src/middleware/errorHandler.middleware.js';
import { CreateInvoiceSchema, FxQuoteQuerySchema } from '../src/schemas/index.js';
import { createApp } from '../src/server.js';
import { parsePaymentUri } from '../src/stellar/paymentUri/paymentUri.service.js';
import { TESTNET_USDC_ISSUER } from '../src/config/stellar.js';
import { prisma } from '../src/config/prisma.js';

function makeProvider(
  name: string,
  handler: IFxRateProvider['getRate'],
): IFxRateProvider {
  return {
    name,
    getRate: vi.fn(handler),
  };
}

describe('FxService: Decimal Precision & Conversion', () => {
  it('computes exact 7-decimal Stellar amounts without IEEE 754 drift', async () => {
    const fixedNow = Date.parse('2026-12-30T00:00:00.000Z');
    const provider = makeProvider('mock-oracle', async (fiatCurrency, assetCode) => ({
      fiatCurrency,
      assetCode,
      rate: assetCode === 'XLM' ? '0.1234567' : '1.0000000',
      fetchedAt: new Date(fixedNow),
      provider: 'mock-oracle',
    }));

    const fx = new FxService({
      primaryProvider: provider,
      rateLockTtlMs: 900_000,
      now: () => fixedNow,
    });

    // 100 / 0.1234567 = 810.0005913004316... -> 810.0005913
    const xlmQuote = await fx.getQuote({
      fiatCurrency: 'USD',
      fiatAmount: '100',
      assetCode: 'XLM',
    });
    expect(xlmQuote.cryptoAmount).toBe('810.0005913');
    expect(xlmQuote.fiatAmount).toBe('100.00');
    expect(xlmQuote.rate).toBe('0.1234567');
    expect(xlmQuote.lockTtlSeconds).toBe(900);
    expect(xlmQuote.lockedUntil.toISOString()).toBe('2026-12-30T00:15:00.000Z');
    expect(xlmQuote.cached).toBe(false);

    // Repeating decimal: 100 / 3 -> 33.3333333 (ROUND_HALF_UP)
    const repeatingProvider = makeProvider('repeating', async (fiatCurrency, assetCode) => ({
      fiatCurrency,
      assetCode,
      rate: '3',
      fetchedAt: new Date(fixedNow),
      provider: 'repeating',
    }));
    const repeatingFx = new FxService({
      primaryProvider: repeatingProvider,
      now: () => fixedNow,
    });
    const eurQuote = await repeatingFx.getQuote({
      fiatCurrency: 'EUR',
      fiatAmount: '100',
      assetCode: 'XLM',
    });
    expect(eurQuote.cryptoAmount).toBe('33.3333333');

    // Exact 1:1 USD -> USDC
    const usdcQuote = await fx.getQuote({
      fiatCurrency: 'USD',
      fiatAmount: '250.50',
      assetCode: 'USDC',
    });
    expect(usdcQuote.cryptoAmount).toBe('250.5000000');
  });

  it('supports custom per-quote lockTtlMs window', async () => {
    const fixedNow = Date.parse('2026-12-30T00:00:00.000Z');
    const fx = new FxService({
      primaryProvider: new StaticFxRateProvider({ now: () => fixedNow }),
      now: () => fixedNow,
    });

    const quote = await fx.getQuote({
      fiatCurrency: 'EUR',
      fiatAmount: '92',
      assetCode: 'USDC',
      lockTtlMs: 120_000,
    });

    expect(quote.cryptoAmount).toBe('100.0000000');
    expect(quote.lockTtlSeconds).toBe(120);
    expect(quote.lockedUntil.toISOString()).toBe('2026-12-30T00:02:00.000Z');
  });
});

describe('FxService: In-Memory TTL Cache', () => {
  it('serves cached rates within TTL and refetches after expiry', async () => {
    let currentTime = Date.parse('2026-12-30T00:00:00.000Z');
    let callCount = 0;

    const provider = makeProvider('counting-oracle', async (fiatCurrency, assetCode) => {
      callCount += 1;
      return {
        fiatCurrency,
        assetCode,
        rate: callCount === 1 ? '0.1000000' : '0.2000000',
        fetchedAt: new Date(currentTime),
        provider: 'counting-oracle',
      };
    });

    const fx = new FxService({
      primaryProvider: provider,
      cacheTtlMs: 30_000,
      maxRateAgeMs: 120_000,
      now: () => currentTime,
    });

    const first = await fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '10', assetCode: 'XLM' });
    expect(first.cached).toBe(false);
    expect(first.cryptoAmount).toBe('100.0000000');
    expect(callCount).toBe(1);

    // 15 seconds later -> still within 30s TTL
    currentTime += 15_000;
    const second = await fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '20', assetCode: 'XLM' });
    expect(second.cached).toBe(true);
    expect(second.cryptoAmount).toBe('200.0000000');
    expect(callCount).toBe(1);

    // 31 seconds after initial fetch -> TTL expired
    currentTime += 16_000;
    const third = await fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '20', assetCode: 'XLM' });
    expect(third.cached).toBe(false);
    expect(third.cryptoAmount).toBe('100.0000000');
    expect(callCount).toBe(2);

    // Manual cache clear forces refetch
    fx.clearCache();
    await fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '20', assetCode: 'XLM' });
    expect(callCount).toBe(3);
  });
});

describe('FxService: Stale-Rate Rejection & Provider Fallback', () => {
  it('rejects stale rates older than maxRateAgeMs when no fresh fallback exists', async () => {
    const nowMs = Date.parse('2026-12-30T01:00:00.000Z');
    const staleProvider = makeProvider('stale-oracle', async (fiatCurrency, assetCode) => ({
      fiatCurrency,
      assetCode,
      rate: '0.1250000',
      fetchedAt: new Date(nowMs - 600_000), // 10 minutes old
      provider: 'stale-oracle',
    }));

    const fx = new FxService({
      primaryProvider: staleProvider,
      maxRateAgeMs: 300_000, // 5 minutes max
      now: () => nowMs,
    });

    await expect(
      fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '100', assetCode: 'XLM' }),
    ).rejects.toThrow(StaleFxRateError);
  });

  it('rejects future-skewed rate timestamps beyond tolerance', async () => {
    const nowMs = Date.parse('2026-12-30T01:00:00.000Z');
    const futureProvider = makeProvider('future-oracle', async (fiatCurrency, assetCode) => ({
      fiatCurrency,
      assetCode,
      rate: '0.1250000',
      fetchedAt: new Date(nowMs + 120_000), // 2 minutes in future
      provider: 'future-oracle',
    }));

    const fx = new FxService({
      primaryProvider: futureProvider,
      maxFutureSkewMs: 30_000,
      now: () => nowMs,
    });

    await expect(
      fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '100', assetCode: 'XLM' }),
    ).rejects.toThrow(StaleFxRateError);
  });

  it('falls back to secondary provider when primary throws or returns a stale rate', async () => {
    const nowMs = Date.parse('2026-12-30T01:00:00.000Z');

    const failingPrimary = makeProvider('primary-down', async () => {
      throw new Error('Upstream 502 Bad Gateway');
    });
    const staleSecondary = makeProvider('secondary-stale', async (fiatCurrency, assetCode) => ({
      fiatCurrency,
      assetCode,
      rate: '0.1000000',
      fetchedAt: new Date(nowMs - 900_000),
      provider: 'secondary-stale',
    }));
    const healthyTertiary = makeProvider('tertiary-ok', async (fiatCurrency, assetCode) => ({
      fiatCurrency,
      assetCode,
      rate: '0.2500000',
      fetchedAt: new Date(nowMs - 5_000),
      provider: 'tertiary-ok',
    }));

    const fx = new FxService({
      primaryProvider: failingPrimary,
      fallbackProviders: [staleSecondary, healthyTertiary],
      maxRateAgeMs: 300_000,
      now: () => nowMs,
    });

    const quote = await fx.getQuote({
      fiatCurrency: 'USD',
      fiatAmount: '50',
      assetCode: 'XLM',
    });

    expect(quote.provider).toBe('tertiary-ok');
    expect(quote.cryptoAmount).toBe('200.0000000');
    expect(failingPrimary.getRate).toHaveBeenCalledTimes(1);
    expect(staleSecondary.getRate).toHaveBeenCalledTimes(1);
    expect(healthyTertiary.getRate).toHaveBeenCalledTimes(1);
  });

  it('throws ServiceUnavailableError (503) when all providers fail', async () => {
    const failingPrimary = makeProvider('p1', async () => {
      throw new Error('timeout');
    });
    const failingSecondary = makeProvider('p2', async () => {
      throw new Error('DNS error');
    });

    const fx = new FxService({
      primaryProvider: failingPrimary,
      fallbackProviders: [failingSecondary],
    });

    await expect(
      fx.getQuote({ fiatCurrency: 'USD', fiatAmount: '100', assetCode: 'XLM' }),
    ).rejects.toThrow(ServiceUnavailableError);
  });
});

describe('CoinGeckoFxRateProvider', () => {
  it('parses valid CoinGecko simple price response with last_updated_at', async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        stellar: {
          usd: 0.1425,
          last_updated_at: 1798588800,
        },
      }),
    })) as unknown as typeof fetch;

    const provider = new CoinGeckoFxRateProvider({ fetchFn: mockFetch });
    const quote: FxRateQuote = await provider.getRate('USD', 'XLM');

    expect(quote.provider).toBe('coingecko');
    expect(quote.rate).toBe('0.1425000');
    expect(quote.fetchedAt.getTime()).toBe(1798588800 * 1000);
  });

  it('throws on non-2xx HTTP status or missing price payload', async () => {
    const errorFetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => ({}),
    })) as unknown as typeof fetch;

    const provider = new CoinGeckoFxRateProvider({ fetchFn: errorFetch });
    await expect(provider.getRate('USD', 'XLM')).rejects.toThrow(/HTTP 429/);
  });
});

describe('HTTP Endpoint: GET /api/v1/fx/quote', () => {
  let server: http.Server;
  let baseUrl: string;
  const fixedNow = Date.parse('2026-12-30T02:00:00.000Z');

  beforeAll(async () => {
    const fxService = new FxService({
      primaryProvider: new StaticFxRateProvider({
        name: 'test-oracle',
        rates: {
          'USD:XLM': '0.2000000',
          'USD:USDC': '1.0000000',
          'EUR:XLM': '0.1800000',
          'EUR:USDC': '0.9200000',
        },
        now: () => fixedNow,
      }),
      rateLockTtlMs: 600_000,
      now: () => fixedNow,
    });

    const app = createApp({
      fxService,
      publicRateLimiter: (_req, _res, next) => next(),
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('returns 200 with 7-decimal cryptoAmount and rate lock for valid query', async () => {
    const res = await fetch(`${baseUrl}/api/v1/fx/quote?fiat=usd&amount=100&asset=xlm`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      status: string;
      data: {
        fiatCurrency: string;
        fiatAmount: string;
        assetCode: string;
        cryptoAmount: string;
        rate: string;
        lockTtlSeconds: number;
        provider: string;
      };
    };

    expect(body.status).toBe('ok');
    expect(body.data.fiatCurrency).toBe('USD');
    expect(body.data.fiatAmount).toBe('100.00');
    expect(body.data.assetCode).toBe('XLM');
    expect(body.data.cryptoAmount).toBe('500.0000000');
    expect(body.data.rate).toBe('0.2000000');
    expect(body.data.lockTtlSeconds).toBe(600);
    expect(body.data.provider).toBe('test-oracle');
  });

  it('returns 400 for unsupported fiat currency, unsupported asset, or invalid amount', async () => {
    const badFiat = await fetch(`${baseUrl}/api/v1/fx/quote?fiat=GBP&amount=100&asset=XLM`);
    expect(badFiat.status).toBe(400);

    const badAsset = await fetch(`${baseUrl}/api/v1/fx/quote?fiat=USD&amount=100&asset=BTC`);
    expect(badAsset.status).toBe(400);

    const zeroAmount = await fetch(`${baseUrl}/api/v1/fx/quote?fiat=USD&amount=0&asset=XLM`);
    expect(zeroAmount.status).toBe(400);

    const missingParams = await fetch(`${baseUrl}/api/v1/fx/quote?fiat=USD`);
    expect(missingParams.status).toBe(400);
  });

  it('validates FxQuoteQuerySchema normalization', () => {
    const parsed = FxQuoteQuerySchema.parse({ fiat: ' eur ', amount: '49.99', asset: ' usdc ' });
    expect(parsed).toEqual({ fiat: 'EUR', amount: '49.99', asset: 'USDC' });
  });
});

describe('Invoices Integration: Optional fiatCurrency & fiatAmount', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const merchantWallet = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const futureDate = new Date('2027-01-15T12:00:00Z').toISOString();

  it('validates fiatCurrency + fiatAmount rules in CreateInvoiceSchema', () => {
    // Valid fiat-denominated XLM invoice without explicit crypto amount
    const parsed = CreateInvoiceSchema.parse({
      fiatCurrency: 'usd',
      fiatAmount: '100',
      assetCode: 'XLM',
      description: 'Monthly SaaS plan',
      dueDate: futureDate,
    });
    expect(parsed.fiatCurrency).toBe('USD');
    expect(parsed.fiatAmount).toBe('100');
    expect(parsed.amount).toBeUndefined();

    // Missing fiatAmount when fiatCurrency is supplied
    expect(() =>
      CreateInvoiceSchema.parse({
        fiatCurrency: 'USD',
        assetCode: 'XLM',
        description: 'Incomplete fiat',
        dueDate: futureDate,
      }),
    ).toThrow(/Both fiatCurrency and fiatAmount/);

    // Neither amount nor fiat fields supplied
    expect(() =>
      CreateInvoiceSchema.parse({
        assetCode: 'XLM',
        description: 'No amount at all',
        dueDate: futureDate,
      }),
    ).toThrow(/Either amount or both fiatCurrency and fiatAmount/);

    // Non-XLM/USDC asset with fiat fields rejected
    expect(() =>
      CreateInvoiceSchema.parse({
        fiatCurrency: 'USD',
        fiatAmount: '50',
        assetCode: 'BTC',
        assetIssuer: TESTNET_USDC_ISSUER,
        description: 'Unsupported FX asset',
        dueDate: futureDate,
      }),
    ).toThrow(/only support XLM or USDC/);
  });

  it('computes 7-decimal crypto amount via FxService and embeds it in SEP-7 paymentLink', async () => {
    const fixedNow = Date.parse('2026-12-30T03:00:00.000Z');
    const fxService = new FxService({
      primaryProvider: new StaticFxRateProvider({
        name: 'invoice-fx',
        rates: { 'USD:XLM': '0.1250000' },
        now: () => fixedNow,
      }),
      rateLockTtlMs: 900_000,
      now: () => fixedNow,
    });

    const createdAt = new Date(fixedNow);
    const mockPrisma = {
      merchant: {
        findUnique: vi.fn().mockResolvedValue({
          id: merchantId,
          walletAddress: merchantWallet,
        }),
      },
      invoice: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
          id: '55555555-5555-4555-8555-555555555555',
          ...data,
          createdAt,
          paidDate: null,
          updatedAt: createdAt,
          items: [],
        })),
      },
    } as unknown as typeof prisma;

    const invoice = await createInvoice(
      merchantId,
      {
        fiatCurrency: 'USD',
        fiatAmount: '100',
        assetCode: 'XLM',
        description: 'Fiat-quoted design invoice',
        dueDate: futureDate,
      },
      mockPrisma,
      fxService,
    );

    // 100 USD / 0.125 USD per XLM = 800.0000000 XLM
    expect(invoice.amount).toBe('800.0000000');
    expect(invoice.fxQuote?.cryptoAmount).toBe('800.0000000');
    expect(invoice.fxQuote?.fiatCurrency).toBe('USD');
    expect(invoice.fxQuote?.fiatAmount).toBe('100.00');
    expect(invoice.fxQuote?.provider).toBe('invoice-fx');
    expect(invoice.fxQuote?.lockTtlSeconds).toBe(900);

    // SEP-7 paymentLink must carry the exact converted crypto amount
    expect(invoice.paymentLink).toBeTruthy();
    const parsedUri = parsePaymentUri(invoice.paymentLink!);
    expect(parsedUri.amount).toBe('800.0000000');
    expect(parsedUri.destination).toBe(merchantWallet);
  });
});
