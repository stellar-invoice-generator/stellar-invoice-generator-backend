/**
 * @file test/rateLimit.test.ts
 * @summary Unit and integration tests for tiered rate limiting middleware and pluggable stores.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { createApp } from '../src/server.js';
import type { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import type { InvoiceDTO } from '../src/modules/invoices/invoices.service.js';
import {
  InMemoryRateLimitStore,
  MERCHANT_RATE_LIMIT_PRESET,
  PUBLIC_RATE_LIMIT_PRESET,
  RedisRateLimitStore,
  buildMerchantRateLimitKey,
  buildPublicRateLimitKey,
  createMerchantRateLimiter,
  createPublicRateLimiter,
  createRateLimitStore,
  createRateLimiter,
  type RateLimitStore,
} from '../src/middleware/rateLimit.middleware.js';

const TEST_WALLET = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

function createMockAuthProvider(): IAuthProvider {
  return {
    authenticate: vi.fn(async (creds) => {
      if (creds.apiKey === 'merchant-key-1') {
        return { userId: 'u-1', merchantId: 'm-1', authMethod: 'api_key' as const };
      }
      if (creds.apiKey === 'merchant-key-2') {
        return { userId: 'u-2', merchantId: 'm-2', authMethod: 'api_key' as const };
      }
      return null;
    }),
    verifyApiKey: vi.fn().mockResolvedValue(null),
    verifyToken: vi.fn().mockResolvedValue(null),
  };
}

function createSampleInvoice(): InvoiceDTO {
  const now = new Date();
  return {
    id: '00000000-0000-4000-8000-000000000001',
    merchantId: 'm-1',
    customerId: null,
    reference: 'INV-RL0001',
    amount: '25.0000000',
    amountPaid: '0.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    description: 'Rate limit test invoice',
    dueDate: new Date(now.getTime() + 86_400_000),
    status: 'PENDING',
    paymentLink: `web+stellar:pay?destination=${TEST_WALLET}&amount=25.0000000&memo=INV-RL0001&memo_type=MEMO_TEXT`,
    createdAt: now,
    paidDate: null,
    updatedAt: now,
    items: [],
  };
}

async function startTestServer(app: ReturnType<typeof createApp>): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('Tiered Rate Limiting Middleware & Pluggable Stores', () => {
  const activeServers: http.Server[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) await closeServer(srv);
    }
    vi.restoreAllMocks();
  });

  it('exposes the expected default presets (30 req/min public, 120 req/min merchant)', () => {
    expect(PUBLIC_RATE_LIMIT_PRESET.windowMs).toBe(60_000);
    expect(PUBLIC_RATE_LIMIT_PRESET.max).toBe(30);
    expect(MERCHANT_RATE_LIMIT_PRESET.windowMs).toBe(60_000);
    expect(MERCHANT_RATE_LIMIT_PRESET.max).toBe(120);
  });

  it('derives distinct keys for public IP vs merchant API key / Bearer token / merchantId', () => {
    const publicReq = {
      ip: '203.0.113.10',
      headers: {},
    } as unknown as Request;
    expect(buildPublicRateLimitKey(publicReq)).toBe('public:ip:203.0.113.10');

    const apiKeyReq1 = {
      ip: '203.0.113.10',
      headers: { 'x-api-key': 'secret-key-alpha' },
    } as unknown as Request;
    const apiKeyReq2 = {
      ip: '203.0.113.10',
      headers: { 'x-api-key': 'secret-key-beta' },
    } as unknown as Request;

    const key1 = buildMerchantRateLimitKey(apiKeyReq1);
    const key2 = buildMerchantRateLimitKey(apiKeyReq2);
    expect(key1).toMatch(/^merchant:apikey:[a-f0-9]{24}$/);
    expect(key2).toMatch(/^merchant:apikey:[a-f0-9]{24}$/);
    expect(key1).not.toBe(key2);
    expect(key1).not.toContain('secret-key-alpha');

    const bearerReq = {
      ip: '203.0.113.10',
      headers: { authorization: 'Bearer jwt-token-xyz' },
    } as unknown as Request;
    expect(buildMerchantRateLimitKey(bearerReq)).toMatch(/^merchant:token:[a-f0-9]{24}$/);

    const authedReq = {
      ip: '203.0.113.10',
      headers: {},
      user: { merchantId: 'merchant-uuid-123' },
    } as unknown as Request;
    expect(buildMerchantRateLimitKey(authedReq)).toBe('merchant:id:merchant-uuid-123');
  });

  it('enforces public checkout rate limits with RateLimit-* headers and structured 429 JSON', async () => {
    const sampleInvoice = createSampleInvoice();
    const app = createApp({
      authProvider: createMockAuthProvider(),
      publicRateLimiter: createPublicRateLimiter({ windowMs: 60_000, max: 2 }),
      merchantRateLimiter: createMerchantRateLimiter({ windowMs: 60_000, max: 5 }),
      invoicesService: {
        createInvoice: vi.fn(),
        getInvoiceById: vi.fn(),
        listInvoices: vi.fn().mockResolvedValue({
          items: [sampleInvoice],
          pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
        }),
        cancelInvoice: vi.fn(),
        getPublicInvoiceByReference: vi.fn().mockResolvedValue({
          reference: sampleInvoice.reference,
          amount: sampleInvoice.amount,
          amountPaid: sampleInvoice.amountPaid,
          assetCode: sampleInvoice.assetCode,
          assetIssuer: sampleInvoice.assetIssuer,
          description: sampleInvoice.description,
          dueDate: sampleInvoice.dueDate,
          status: sampleInvoice.status,
          paymentLink: sampleInvoice.paymentLink,
          createdAt: sampleInvoice.createdAt,
          paidDate: sampleInvoice.paidDate,
          items: [],
        }),
      },
    });

    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    const r1 = await fetch(
      `${baseUrl}/api/v1/invoices/public/${sampleInvoice.reference}`,
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get('ratelimit-limit')).toBe('2');
    expect(r1.headers.get('ratelimit-remaining')).toBe('1');
    expect(r1.headers.get('ratelimit-reset')).toBeTruthy();

    const r2 = await fetch(
      `${baseUrl}/api/v1/invoices/public/${sampleInvoice.reference}`,
    );
    expect(r2.status).toBe(200);
    expect(r2.headers.get('ratelimit-remaining')).toBe('0');

    const r3 = await fetch(
      `${baseUrl}/api/v1/invoices/public/${sampleInvoice.reference}`,
    );
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    const body = (await r3.json()) as {
      error: { code: string; message: string; retryAfter: number };
    };
    expect(body).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: PUBLIC_RATE_LIMIT_PRESET.message,
        retryAfter: expect.any(Number),
      },
    });
    expect(body.error.retryAfter).toBeGreaterThanOrEqual(1);
    expect(body.error.retryAfter).toBeLessThanOrEqual(60);

    // Exhausting the public bucket must NOT block authenticated merchant routes
    const merchantRes = await fetch(`${baseUrl}/api/v1/invoices`, {
      headers: { 'X-API-Key': 'merchant-key-1' },
    });
    expect(merchantRes.status).toBe(200);
    expect(merchantRes.headers.get('ratelimit-limit')).toBe('5');
  });

  it('enforces merchant rate limits independently per API key on authenticated routes', async () => {
    const app = createApp({
      authProvider: createMockAuthProvider(),
      merchantRateLimiter: createMerchantRateLimiter({ windowMs: 60_000, max: 2 }),
    });

    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    // Merchant 1 consumes its 2-request quota
    const m1r1 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'merchant-key-1' },
    });
    expect(m1r1.status).toBe(200);
    expect(m1r1.headers.get('ratelimit-limit')).toBe('2');
    expect(m1r1.headers.get('ratelimit-remaining')).toBe('1');

    const m1r2 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'merchant-key-1' },
    });
    expect(m1r2.status).toBe(200);
    expect(m1r2.headers.get('ratelimit-remaining')).toBe('0');

    const m1r3 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'merchant-key-1' },
    });
    expect(m1r3.status).toBe(429);
    const body = (await m1r3.json()) as {
      error: { code: string; message: string; retryAfter: number };
    };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.message).toBe(MERCHANT_RATE_LIMIT_PRESET.message);
    expect(body.error.retryAfter).toBeGreaterThanOrEqual(1);

    // Merchant 2 still has its full independent quota
    const m2r1 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'merchant-key-2' },
    });
    expect(m2r1.status).toBe(200);
    expect(m2r1.headers.get('ratelimit-remaining')).toBe('1');
  });

  it('supports InMemoryRateLimitStore expiration, decrement, and resetKey', () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryRateLimitStore({ windowMs: 1_000, prefix: 'test:' });
      const first = store.increment('client-a');
      expect(first.totalHits).toBe(1);
      expect(first.resetTime).toBeInstanceOf(Date);

      const second = store.increment('client-a');
      expect(second.totalHits).toBe(2);

      store.decrement('client-a');
      expect(store.increment('client-a').totalHits).toBe(2);

      // Advance past window -> resets counter to 1
      vi.advanceTimersByTime(1_050);
      expect(store.increment('client-a').totalHits).toBe(1);

      store.resetKey('client-a');
      expect(store.increment('client-a').totalHits).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports pluggable RedisRateLimitStore via sendCommand and createRateLimitStore', async () => {
    const counts = new Map<string, number>();
    const commands: string[][] = [];

    const sendCommand = vi.fn(async (args: string[]) => {
      commands.push(args);
      const [cmd, key] = args;
      if (cmd === 'INCR') {
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      }
      if (cmd === 'PEXPIRE') return 1;
      if (cmd === 'PTTL') return 42_000;
      if (cmd === 'DECR') {
        const next = Math.max(0, (counts.get(key) ?? 0) - 1);
        counts.set(key, next);
        return next;
      }
      if (cmd === 'DEL') {
        counts.delete(key);
        return 1;
      }
      return 'OK';
    });

    const redisStore = createRateLimitStore({
      redisUrl: 'redis://localhost:6379/0',
      prefix: 'rl:test:',
      windowMs: 60_000,
      sendCommand,
    });

    expect(redisStore).toBeInstanceOf(RedisRateLimitStore);

    const hit1 = await redisStore.increment('user-1');
    expect(hit1.totalHits).toBe(1);
    expect(hit1.resetTime).toBeInstanceOf(Date);

    const hit2 = await redisStore.increment('user-1');
    expect(hit2.totalHits).toBe(2);

    await redisStore.decrement('user-1');
    await redisStore.resetKey('user-1');

    expect(commands).toEqual([
      ['INCR', 'rl:test:user-1'],
      ['PEXPIRE', 'rl:test:user-1', '60000'],
      ['INCR', 'rl:test:user-1'],
      ['PTTL', 'rl:test:user-1'],
      ['DECR', 'rl:test:user-1'],
      ['DEL', 'rl:test:user-1'],
    ]);

    // Verify custom pluggable store works end-to-end inside Express middleware
    const customStore: RateLimitStore = new RedisRateLimitStore({
      prefix: 'rl:e2e:',
      windowMs: 60_000,
      sendCommand,
    });
    const app = createApp({
      authProvider: createMockAuthProvider(),
      merchantRateLimiter: createRateLimiter({
        tier: 'merchant',
        max: 1,
        windowMs: 60_000,
        store: customStore,
      }),
    });

    const { server, baseUrl } = await startTestServer(app);
    activeServers.push(server);

    const okRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'merchant-key-1' },
    });
    expect(okRes.status).toBe(200);

    const blockedRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'merchant-key-1' },
    });
    expect(blockedRes.status).toBe(429);
    const blockedJson = (await blockedRes.json()) as { error: { code: string } };
    expect(blockedJson.error.code).toBe('RATE_LIMITED');
  });

  it('defaults createRateLimitStore to InMemoryRateLimitStore when no Redis URL is configured', () => {
    const prevRateLimitRedis = process.env.RATE_LIMIT_REDIS_URL;
    const prevRedis = process.env.REDIS_URL;
    delete process.env.RATE_LIMIT_REDIS_URL;
    delete process.env.REDIS_URL;

    try {
      const store = createRateLimitStore({ windowMs: 30_000 });
      expect(store).toBeInstanceOf(InMemoryRateLimitStore);
    } finally {
      if (prevRateLimitRedis !== undefined)
        process.env.RATE_LIMIT_REDIS_URL = prevRateLimitRedis;
      if (prevRedis !== undefined) process.env.REDIS_URL = prevRedis;
    }
  });
});
