/**
 * @file src/middleware/rateLimit.middleware.ts
 * @summary Tiered IP/API-key rate limiting middleware with pluggable in-memory and Redis stores.
 *
 * Purpose:
 *   Hardens public checkout endpoints (30 req/min default) and authenticated merchant endpoints
 *   (120 req/min default) against brute-force enumeration, abuse, and DDoS. Returns standard
 *   `RateLimit-*` headers and structured JSON HTTP 429 responses:
 *   `{ error: { code: "RATE_LIMITED", message, retryAfter } }`.
 *
 * Inputs:
 *   - Express Request (client IP, `X-API-Key`, `Authorization: Bearer ...`, or `req.user.merchantId`).
 *   - Optional env configuration (`PUBLIC_RATE_LIMIT_*`, `MERCHANT_RATE_LIMIT_*`, `RATE_LIMIT_REDIS_URL` / `REDIS_URL`).
 *
 * Outputs:
 *   - Express RequestHandler enforcing configured quotas with pluggable storage backends.
 *
 * Interacting Modules:
 *   - Uses `express-rate-limit` and `extractCredentials` from `middleware/auth.middleware.ts`.
 *   - Wired into `src/server.ts` and `src/modules/invoices/invoices.routes.ts`.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { Request, RequestHandler, Response } from 'express';
import rateLimit, {
  type Options as ExpressRateLimitOptions,
  type Store,
} from 'express-rate-limit';
import { extractCredentials } from './auth.middleware.js';

export type RateLimitTier = 'public' | 'merchant';

export interface RateLimitPreset {
  readonly tier: RateLimitTier;
  readonly windowMs: number;
  readonly max: number;
  readonly message: string;
}

export const PUBLIC_RATE_LIMIT_PRESET: RateLimitPreset = {
  tier: 'public',
  windowMs: 60_000,
  max: 30,
  message: 'Too many requests to public checkout endpoints, please try again later.',
};

export const MERCHANT_RATE_LIMIT_PRESET: RateLimitPreset = {
  tier: 'merchant',
  windowMs: 60_000,
  max: 120,
  message: 'Too many authenticated merchant API requests, please try again later.',
};

export interface RateLimitIncrementResult {
  totalHits: number;
  resetTime?: Date;
}

/**
 * Pluggable rate-limit storage interface compatible with `express-rate-limit`.
 */
export interface RateLimitStore {
  prefix?: string;
  localKeys?: boolean;
  init?(options: { windowMs: number }): void;
  increment(key: string): Promise<RateLimitIncrementResult> | RateLimitIncrementResult;
  decrement(key: string): Promise<void> | void;
  resetKey(key: string): Promise<void> | void;
  resetAll?(): Promise<void> | void;
  shutdown?(): Promise<void> | void;
}

interface MemoryRecord {
  totalHits: number;
  resetAt: number;
}

/**
 * Default in-memory fixed-window rate-limit store.
 * Uses lazy expiration so no background timers keep the event loop alive.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  public prefix: string;
  public readonly localKeys = true;
  private windowMs: number;
  private readonly records = new Map<string, MemoryRecord>();

  constructor(options: { windowMs?: number; prefix?: string } = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.prefix = options.prefix ?? 'rl:mem:';
  }

  public init(options: { windowMs: number }): void {
    this.windowMs = options.windowMs;
  }

  public increment(key: string): RateLimitIncrementResult {
    const namespaced = `${this.prefix}${key}`;
    const now = Date.now();
    const existing = this.records.get(namespaced);

    if (!existing || existing.resetAt <= now) {
      const resetAt = now + this.windowMs;
      this.records.set(namespaced, { totalHits: 1, resetAt });
      return { totalHits: 1, resetTime: new Date(resetAt) };
    }

    existing.totalHits += 1;
    return { totalHits: existing.totalHits, resetTime: new Date(existing.resetAt) };
  }

  public decrement(key: string): void {
    const namespaced = `${this.prefix}${key}`;
    const existing = this.records.get(namespaced);
    if (!existing) return;

    if (existing.totalHits <= 1) {
      this.records.delete(namespaced);
    } else {
      existing.totalHits -= 1;
    }
  }

  public resetKey(key: string): void {
    this.records.delete(`${this.prefix}${key}`);
  }

  public resetAll(): void {
    this.records.clear();
  }
}

export type RedisCommandExecutor = (args: string[]) => Promise<unknown>;

export interface RedisRateLimitStoreOptions {
  redisUrl?: string;
  prefix?: string;
  windowMs?: number;
  connectTimeoutMs?: number;
  /** Optional command executor override (for tests or pre-existing Redis clients). */
  sendCommand?: RedisCommandExecutor;
}

function encodeRespCommand(args: string[]): string {
  let payload = `*${args.length}\r\n`;
  for (const arg of args) {
    const byteLength = Buffer.byteLength(arg, 'utf8');
    payload += `$${byteLength}\r\n${arg}\r\n`;
  }
  return payload;
}

function parseRespReply(buffer: Buffer): { value: unknown; consumed: number } | null {
  if (buffer.length < 3) return null;
  const lineEnd = buffer.indexOf('\r\n');
  if (lineEnd === -1) return null;

  const type = String.fromCharCode(buffer[0]);
  const line = buffer.subarray(1, lineEnd).toString('utf8');

  if (type === '+') {
    return { value: line, consumed: lineEnd + 2 };
  }
  if (type === '-') {
    throw new Error(`Redis error: ${line}`);
  }
  if (type === ':') {
    return { value: Number.parseInt(line, 10), consumed: lineEnd + 2 };
  }
  if (type === '$') {
    const len = Number.parseInt(line, 10);
    if (len === -1) {
      return { value: null, consumed: lineEnd + 2 };
    }
    const bodyStart = lineEnd + 2;
    const bodyEnd = bodyStart + len;
    if (buffer.length < bodyEnd + 2) return null;
    return {
      value: buffer.subarray(bodyStart, bodyEnd).toString('utf8'),
      consumed: bodyEnd + 2,
    };
  }

  throw new Error(`Unsupported Redis RESP reply prefix: ${type}`);
}

/**
 * Minimal, zero-dependency RESP2 command runner supporting `redis://` and `rediss://` URLs.
 */
async function executeRedisPipeline(
  redisUrl: string,
  commands: string[][],
  timeoutMs: number,
): Promise<unknown[]> {
  const parsed = new URL(redisUrl);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(
      `Unsupported Redis protocol "${parsed.protocol}". Expected redis:// or rediss://.`,
    );
  }

  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const dbPath = parsed.pathname.replace(/^\//, '');
  const dbIndex = dbPath ? Number.parseInt(dbPath, 10) : 0;

  const preamble: string[][] = [];
  if (password) {
    preamble.push(username ? ['AUTH', username, password] : ['AUTH', password]);
  }
  if (Number.isInteger(dbIndex) && dbIndex > 0) {
    preamble.push(['SELECT', String(dbIndex)]);
  }

  const allCommands = [...preamble, ...commands];
  const expectedReplies = allCommands.length;

  return new Promise<unknown[]>((resolve, reject) => {
    const socket =
      parsed.protocol === 'rediss:'
        ? tls.connect({ host, port, servername: host })
        : net.createConnection({ host, port });

    let settled = false;
    let received = Buffer.alloc(0);
    const replies: unknown[] = [];

    const finish = (err?: Error, result?: unknown[]) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(result ?? []);
      }
    };

    socket.setTimeout(timeoutMs, () => {
      finish(new Error(`Redis connection timed out after ${timeoutMs}ms`));
    });

    socket.on('error', (err) => finish(err));

    socket.on('connect', () => {
      const payload = allCommands.map(encodeRespCommand).join('');
      socket.write(payload);
    });

    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      try {
        while (replies.length < expectedReplies) {
          const parsedReply = parseRespReply(received);
          if (!parsedReply) break;
          replies.push(parsedReply.value);
          received = received.subarray(parsedReply.consumed);
        }
        if (replies.length === expectedReplies) {
          finish(undefined, replies.slice(preamble.length));
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.on('end', () => {
      if (!settled) {
        finish(new Error('Redis connection closed before all replies were received'));
      }
    });
  });
}

/**
 * Redis-backed rate-limit store for horizontally scaled multi-instance deployments.
 * Compatible with any Redis server reachable via `redis://` or `rediss://`, or an injected `sendCommand`.
 */
export class RedisRateLimitStore implements RateLimitStore {
  public prefix: string;
  public readonly localKeys = false;
  private windowMs: number;
  private readonly redisUrl?: string;
  private readonly connectTimeoutMs: number;
  private readonly customSendCommand?: RedisCommandExecutor;

  constructor(options: RedisRateLimitStoreOptions = {}) {
    if (!options.redisUrl && !options.sendCommand) {
      throw new Error(
        'RedisRateLimitStore requires either a redisUrl or a sendCommand executor.',
      );
    }
    this.redisUrl = options.redisUrl;
    this.prefix = options.prefix ?? 'rl:redis:';
    this.windowMs = options.windowMs ?? 60_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3_000;
    this.customSendCommand = options.sendCommand;
  }

  public init(options: { windowMs: number }): void {
    this.windowMs = options.windowMs;
  }

  private async runCommand(args: string[]): Promise<unknown> {
    if (this.customSendCommand) {
      return this.customSendCommand(args);
    }
    const [reply] = await executeRedisPipeline(
      this.redisUrl!,
      [args],
      this.connectTimeoutMs,
    );
    return reply;
  }

  public async increment(key: string): Promise<RateLimitIncrementResult> {
    const namespaced = `${this.prefix}${key}`;
    const totalHits = Number(await this.runCommand(['INCR', namespaced]));

    let ttlMs = this.windowMs;
    if (totalHits === 1) {
      await this.runCommand(['PEXPIRE', namespaced, String(this.windowMs)]);
    } else {
      const remaining = Number(await this.runCommand(['PTTL', namespaced]));
      if (Number.isFinite(remaining) && remaining > 0) {
        ttlMs = remaining;
      } else {
        await this.runCommand(['PEXPIRE', namespaced, String(this.windowMs)]);
      }
    }

    return {
      totalHits,
      resetTime: new Date(Date.now() + ttlMs),
    };
  }

  public async decrement(key: string): Promise<void> {
    const namespaced = `${this.prefix}${key}`;
    await this.runCommand(['DECR', namespaced]);
  }

  public async resetKey(key: string): Promise<void> {
    const namespaced = `${this.prefix}${key}`;
    await this.runCommand(['DEL', namespaced]);
  }
}

export interface CreateRateLimitStoreOptions {
  redisUrl?: string;
  prefix?: string;
  windowMs?: number;
  sendCommand?: RedisCommandExecutor;
}

/**
 * Creates a rate-limit store: uses Redis when `redisUrl` (or `RATE_LIMIT_REDIS_URL`/`REDIS_URL`)
 * or `sendCommand` is provided, and defaults to `InMemoryRateLimitStore` otherwise.
 */
export function createRateLimitStore(
  options: CreateRateLimitStoreOptions = {},
): RateLimitStore {
  const configuredRedisUrl =
    options.redisUrl ?? process.env.RATE_LIMIT_REDIS_URL ?? process.env.REDIS_URL;

  if (options.sendCommand || (configuredRedisUrl && configuredRedisUrl.trim() !== '')) {
    return new RedisRateLimitStore({
      redisUrl: configuredRedisUrl?.trim() || undefined,
      prefix: options.prefix,
      windowMs: options.windowMs,
      sendCommand: options.sendCommand,
    });
  }

  return new InMemoryRateLimitStore({
    windowMs: options.windowMs,
    prefix: options.prefix,
  });
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function hashCredential(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 24);
}

/**
 * Extracts client IP key for public unauthenticated endpoints.
 */
export function buildPublicRateLimitKey(req: Request): string {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return `public:ip:${ip}`;
}

/**
 * Extracts merchant identity key for authenticated routes:
 * prefers `req.user.merchantId`, then hashed `X-API-Key`, then hashed Bearer token,
 * falling back to client IP when unauthenticated.
 */
export function buildMerchantRateLimitKey(req: Request): string {
  if (req.user?.merchantId) {
    return `merchant:id:${req.user.merchantId}`;
  }

  const credentials = extractCredentials(req);
  if (credentials.apiKey) {
    return `merchant:apikey:${hashCredential(credentials.apiKey)}`;
  }
  if (credentials.token) {
    return `merchant:token:${hashCredential(credentials.token)}`;
  }

  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return `merchant:ip:${ip}`;
}

export interface RateLimiterOptions {
  tier?: RateLimitTier;
  windowMs?: number;
  max?: number;
  message?: string;
  store?: RateLimitStore;
  redisUrl?: string;
  keyPrefix?: string;
  keyGenerator?: (req: Request, res: Response) => string;
  skip?: (req: Request, res: Response) => boolean;
}

interface RequestWithRateLimit extends Request {
  rateLimit?: {
    limit: number;
    used: number;
    remaining: number;
    resetTime?: Date;
  };
}

/**
 * Factory creating a rate-limiting Express middleware with standard `RateLimit-*` headers,
 * structured JSON HTTP 429 responses (`{ error: { code: "RATE_LIMITED", message, retryAfter } }`),
 * and pluggable store support (in-memory default or Redis).
 */
export function createRateLimiter(options: RateLimiterOptions = {}): RequestHandler {
  const tier = options.tier ?? 'public';
  const preset =
    tier === 'merchant' ? MERCHANT_RATE_LIMIT_PRESET : PUBLIC_RATE_LIMIT_PRESET;

  const envWindow =
    tier === 'merchant'
      ? (process.env.MERCHANT_RATE_LIMIT_WINDOW_MS ?? process.env.RATE_LIMIT_WINDOW_MS)
      : (process.env.PUBLIC_RATE_LIMIT_WINDOW_MS ?? process.env.RATE_LIMIT_WINDOW_MS);

  const envMax =
    tier === 'merchant'
      ? process.env.MERCHANT_RATE_LIMIT_MAX_REQUESTS
      : (process.env.PUBLIC_RATE_LIMIT_MAX_REQUESTS ??
        process.env.RATE_LIMIT_MAX_REQUESTS);

  const windowMs = options.windowMs ?? parsePositiveIntEnv(envWindow, preset.windowMs);
  const max = options.max ?? parsePositiveIntEnv(envMax, preset.max);
  const message = options.message ?? preset.message;

  const store =
    options.store ??
    createRateLimitStore({
      redisUrl: options.redisUrl,
      prefix: options.keyPrefix ?? `rl:${tier}:`,
      windowMs,
    });

  const keyGenerator =
    options.keyGenerator ??
    (tier === 'merchant' ? buildMerchantRateLimitKey : buildPublicRateLimitKey);

  const config: Partial<ExpressRateLimitOptions> = {
    windowMs,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    store: store as unknown as Store,
    keyGenerator,
    skip: options.skip,
    validate: {
      xForwardedForHeader: false,
      ip: false,
    },
    handler: (req: Request, res: Response) => {
      const rlInfo = (req as RequestWithRateLimit).rateLimit;
      const resetMs = rlInfo?.resetTime
        ? rlInfo.resetTime.getTime() - Date.now()
        : windowMs;
      const retryAfter = Math.max(1, Math.ceil(resetMs / 1000));

      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message,
          retryAfter,
        },
      });
    },
  };

  return rateLimit(config) as unknown as RequestHandler;
}

/**
 * Preset factory for public checkout routes (default: 30 req/min per IP).
 */
export function createPublicRateLimiter(
  options: Omit<RateLimiterOptions, 'tier'> = {},
): RequestHandler {
  return createRateLimiter({ ...options, tier: 'public' });
}

/**
 * Preset factory for authenticated merchant routes (default: 120 req/min per API key / merchant).
 */
export function createMerchantRateLimiter(
  options: Omit<RateLimiterOptions, 'tier'> = {},
): RequestHandler {
  return createRateLimiter({ ...options, tier: 'merchant' });
}

/**
 * Default rate limiter for public checkout endpoints (30 req/min).
 */
export const publicCheckoutRateLimiter: RequestHandler = createPublicRateLimiter();

/**
 * Default rate limiter for authenticated merchant API endpoints (120 req/min).
 */
export const merchantApiRateLimiter: RequestHandler = createMerchantRateLimiter();
