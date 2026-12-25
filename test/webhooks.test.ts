/**
 * @file test/webhooks.test.ts
 * @summary Unit, SSRF security, retry backoff, and HTTP route tests for the Webhook Notification Engine.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { prisma } from '../src/config/prisma.js';
import { createApp } from '../src/server.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { BackgroundWorker } from '../src/worker.js';
import {
  assertSafeWebhookUrl,
  deleteWebhookEndpoint,
  deliverWebhookPayload,
  dispatchWebhookEvent,
  extractDeliveryMetadata,
  getNextRetryDelayMs,
  InMemoryWebhookEndpointStore,
  isBlockedIpAddress,
  listWebhookEndpoints,
  listWebhookLogs,
  MAX_WEBHOOK_ATTEMPTS,
  registerWebhookEndpoint,
  sendTestWebhook,
  signWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_RETRY_BACKOFF_MS,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from '../src/modules/webhooks/webhooks.service.js';
import { runRetryWebhooksJob } from '../src/jobs/retryWebhooks.job.js';

const publicLookup = vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

describe('Webhook HMAC-SHA256 Signing & Verification', () => {
  const secret = 'whsec_0123456789abcdef0123456789abcdef';
  const rawBody = JSON.stringify({
    id: 'evt_1',
    type: 'invoice.paid',
    data: { amount: '100' },
  });

  it('produces sha256=<hex> signature and verifies with timing-safe equality', () => {
    const nowSec = 1_766_700_000;
    const { signature, timestamp } = signWebhookPayload(rawBody, secret, nowSec);

    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(timestamp).toBe(String(nowSec));
    expect(
      verifyWebhookSignature(rawBody, secret, signature, timestamp, {
        nowSeconds: nowSec + 30,
      }),
    ).toBe(true);
  });

  it('rejects tampered body, wrong secret, tampered timestamp, and expired timestamps', () => {
    const nowSec = 1_766_700_000;
    const { signature, timestamp } = signWebhookPayload(rawBody, secret, nowSec);

    expect(
      verifyWebhookSignature(`${rawBody} `, secret, signature, timestamp, {
        nowSeconds: nowSec,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(rawBody, 'whsec_wrong_secret_value', signature, timestamp, {
        nowSeconds: nowSec,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(rawBody, secret, signature, String(nowSec + 1), {
        nowSeconds: nowSec + 1,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(rawBody, secret, signature, timestamp, {
        nowSeconds: nowSec + 600,
        toleranceSeconds: 300,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(rawBody, secret, 'sha256=deadbeef', timestamp, {
        nowSeconds: nowSec,
      }),
    ).toBe(false);
  });
});

describe('Webhook SSRF Protection Guard', () => {
  it.each([
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    '::1',
    '0.0.0.0',
    '::',
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '192.168.1.100',
    '169.254.169.254',
    '169.254.0.1',
    '100.64.0.1',
    '224.0.0.1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.5',
    '::ffff:192.168.1.1',
  ])('blocks private, loopback, link-local, or metadata IP %s', (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(true);
  });

  it.each([
    '93.184.216.34',
    '1.1.1.1',
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
  ])('allows public IP %s', (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(false);
  });

  it('rejects localhost, cloud metadata URLs, RFC1918 literals, credentials, and non-HTTPS in production', async () => {
    await expect(
      assertSafeWebhookUrl('https://localhost/webhook', { isProduction: true }),
    ).rejects.toThrow(/SSRF/);

    await expect(
      assertSafeWebhookUrl('https://127.0.0.1/webhook', { isProduction: true }),
    ).rejects.toThrow(/SSRF/);

    await expect(
      assertSafeWebhookUrl('https://[::1]/webhook', { isProduction: true }),
    ).rejects.toThrow(/SSRF/);

    await expect(
      assertSafeWebhookUrl('http://169.254.169.254/latest/meta-data/', {
        isProduction: false,
      }),
    ).rejects.toThrow(/SSRF/);

    await expect(
      assertSafeWebhookUrl('https://10.0.0.42/hook', { isProduction: true }),
    ).rejects.toThrow(/SSRF/);

    await expect(
      assertSafeWebhookUrl('http://hooks.example.com/stellar', {
        isProduction: true,
        lookup: publicLookup,
      }),
    ).rejects.toThrow(/HTTPS in production/);

    await expect(
      assertSafeWebhookUrl('ftp://hooks.example.com/stellar', {
        isProduction: false,
        lookup: publicLookup,
      }),
    ).rejects.toThrow(/Unsupported webhook URL protocol/);

    await expect(
      assertSafeWebhookUrl('https://user:pass@hooks.example.com/stellar', {
        isProduction: true,
        lookup: publicLookup,
      }),
    ).rejects.toThrow(/credentials/);
  });

  it('rejects hostnames that resolve via DNS to private or metadata IPs (DNS rebinding guard)', async () => {
    const privateDns = vi.fn().mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);

    await expect(
      assertSafeWebhookUrl('https://rebind.attacker.example/hook', {
        isProduction: true,
        lookup: privateDns,
      }),
    ).rejects.toThrow(/resolves to blocked IP/);

    const emptyDns = vi.fn().mockResolvedValue([]);
    await expect(
      assertSafeWebhookUrl('https://empty.example/hook', {
        isProduction: true,
        lookup: emptyDns,
      }),
    ).rejects.toThrow(/did not resolve/);
  });

  it('accepts valid HTTPS webhook URLs resolving to public IPs', async () => {
    const result = await assertSafeWebhookUrl('https://hooks.merchant.example/stellar', {
      isProduction: true,
      lookup: publicLookup,
    });
    expect(result.normalizedUrl).toBe('https://hooks.merchant.example/stellar');
    expect(result.resolvedAddresses).toEqual(['93.184.216.34']);
  });
});

describe('Webhook Delivery, Dispatch & Exponential Backoff Retry Worker', () => {
  it('computes exact exponential backoff delays (1m, 5m, 15m, 1h) and dead-letters at max attempts', () => {
    expect(WEBHOOK_RETRY_BACKOFF_MS).toEqual([60_000, 300_000, 900_000, 3_600_000]);
    expect(MAX_WEBHOOK_ATTEMPTS).toBe(5);
    expect(getNextRetryDelayMs(1)).toBe(60_000);
    expect(getNextRetryDelayMs(2)).toBe(300_000);
    expect(getNextRetryDelayMs(3)).toBe(900_000);
    expect(getNextRetryDelayMs(4)).toBe(3_600_000);
    expect(getNextRetryDelayMs(5)).toBeNull();
  });

  it('dispatches signed payloads with required headers and blocks DNS rebinding at delivery time', async () => {
    const capturedRequests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      capturedRequests.push({ url: String(input), init });
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    });

    const fixedNow = new Date('2026-12-26T00:00:00.000Z');
    const secret = 'whsec_test_signing_secret_123456';

    const okResult = await deliverWebhookPayload(
      {
        url: 'https://hooks.merchant.example/events',
        secret,
        eventId: 'evt_123',
        eventType: 'invoice.paid',
        payload: { reference: 'INV-001', amount: '50.0000000' },
      },
      {
        fetchFn,
        lookup: publicLookup,
        isProduction: true,
        now: () => fixedNow,
      },
    );

    expect(okResult.delivered).toBe(true);
    expect(okResult.statusCode).toBe(200);
    expect(capturedRequests).toHaveLength(1);

    const reqInit = capturedRequests[0].init!;
    expect(reqInit.redirect).toBe('error');
    const headers = reqInit.headers as Record<string, string>;
    const sig = headers[WEBHOOK_SIGNATURE_HEADER];
    const ts = headers[WEBHOOK_TIMESTAMP_HEADER];
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(ts).toBe(String(Math.floor(fixedNow.getTime() / 1000)));
    expect(
      verifyWebhookSignature(String(reqInit.body), secret, sig, ts, {
        nowSeconds: Math.floor(fixedNow.getTime() / 1000),
      }),
    ).toBe(true);

    // DNS rebinding to loopback at delivery time must abort before fetch is ever called
    const rebindFetch = vi.fn();
    const rebindLookup = vi.fn().mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const blockedResult = await deliverWebhookPayload(
      {
        url: 'https://rebind.merchant.example/events',
        secret,
        eventId: 'evt_456',
        eventType: 'invoice.expired',
        payload: { reference: 'INV-002' },
      },
      {
        fetchFn: rebindFetch,
        lookup: rebindLookup,
        isProduction: true,
      },
    );

    expect(blockedResult.delivered).toBe(false);
    expect(blockedResult.error).toMatch(/blocked IP/);
    expect(rebindFetch).not.toHaveBeenCalled();
  });

  it('enqueues failed initial dispatch as PENDING and retries with exponential backoff until dead-letter', async () => {
    const store = new InMemoryWebhookEndpointStore();
    const t0 = new Date('2026-12-26T00:00:00.000Z');

    const endpoint = await registerWebhookEndpoint(
      'merchant-1',
      {
        url: 'https://hooks.merchant.example/stellar',
        events: [
          'invoice.paid',
          'invoice.partially_paid',
          'invoice.overpaid',
          'invoice.expired',
        ],
      },
      { endpointStore: store, lookup: publicLookup, isProduction: true, now: () => t0 },
    );

    const dbEvents = new Map<
      string,
      {
        id: string;
        merchantId: string;
        eventType: string;
        payload: Record<string, unknown>;
        deliveryStatus: string;
        attempts: number;
        createdAt: Date;
        updatedAt: Date;
      }
    >();

    const mockPrisma = {
      webhookEvent: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const rec = {
            id: 'evt-retry-1',
            merchantId: String(data.merchantId),
            eventType: String(data.eventType),
            payload: data.payload as Record<string, unknown>,
            deliveryStatus: String(data.deliveryStatus),
            attempts: Number(data.attempts),
            createdAt: t0,
            updatedAt: t0,
          };
          dbEvents.set(rec.id, rec);
          return rec;
        }),
        update: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const existing = dbEvents.get(where.id)!;
            const updated = {
              ...existing,
              deliveryStatus: String(data.deliveryStatus ?? existing.deliveryStatus),
              attempts: Number(data.attempts ?? existing.attempts),
              payload: (data.payload ?? existing.payload) as Record<string, unknown>,
              updatedAt: new Date(),
            };
            dbEvents.set(where.id, updated);
            return updated;
          },
        ),
        findMany: vi.fn(async () => {
          return Array.from(dbEvents.values()).filter(
            (e) => e.deliveryStatus === 'PENDING' && e.attempts < MAX_WEBHOOK_ATTEMPTS,
          );
        }),
      },
    } as unknown as typeof prisma;

    const failingFetch = vi.fn(
      async () => new Response('Upstream error', { status: 503 }),
    );

    // Attempt 1 (initial dispatch) fails -> PENDING, nextRetryAt = t0 + 1m
    const dispatched = await dispatchWebhookEvent(
      'merchant-1',
      'invoice.paid',
      { invoiceId: 'inv-1', amount: '25.0000000' },
      {
        db: mockPrisma,
        endpointStore: store,
        fetchFn: failingFetch,
        lookup: publicLookup,
        isProduction: true,
        now: () => t0,
      },
    );

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].deliveryStatus).toBe('PENDING');
    expect(dispatched[0].attempts).toBe(1);
    const meta1 = extractDeliveryMetadata(dispatched[0].payload)!;
    expect(meta1.nextRetryAt).toBe(new Date(t0.getTime() + 60_000).toISOString());
    expect(meta1.deadLetter).toBe(false);

    // Running retry job 30s later must skip (not due yet)
    const tooEarly = await runRetryWebhooksJob(
      new Date(t0.getTime() + 30_000),
      mockPrisma,
      {
        endpointStore: store,
        fetchFn: failingFetch,
        lookup: publicLookup,
        isProduction: true,
      },
    );
    expect(tooEarly.skippedCount).toBe(1);
    expect(tooEarly.processedCount).toBe(0);

    // Attempt 2 at t0 + 1m -> fails -> rescheduled +5m
    const t2 = new Date(t0.getTime() + 60_000);
    const r2 = await runRetryWebhooksJob(t2, mockPrisma, {
      endpointStore: store,
      fetchFn: failingFetch,
      lookup: publicLookup,
      isProduction: true,
    });
    expect(r2.rescheduledCount).toBe(1);
    expect(
      extractDeliveryMetadata(dbEvents.get('evt-retry-1')!.payload)!.nextRetryAt,
    ).toBe(new Date(t2.getTime() + 300_000).toISOString());

    // Attempt 3 at t2 + 5m -> fails -> rescheduled +15m
    const t3 = new Date(t2.getTime() + 300_000);
    const r3 = await runRetryWebhooksJob(t3, mockPrisma, {
      endpointStore: store,
      fetchFn: failingFetch,
      lookup: publicLookup,
      isProduction: true,
    });
    expect(r3.rescheduledCount).toBe(1);
    expect(
      extractDeliveryMetadata(dbEvents.get('evt-retry-1')!.payload)!.nextRetryAt,
    ).toBe(new Date(t3.getTime() + 900_000).toISOString());

    // Attempt 4 at t3 + 15m -> fails -> rescheduled +1h
    const t4 = new Date(t3.getTime() + 900_000);
    const r4 = await runRetryWebhooksJob(t4, mockPrisma, {
      endpointStore: store,
      fetchFn: failingFetch,
      lookup: publicLookup,
      isProduction: true,
    });
    expect(r4.rescheduledCount).toBe(1);
    expect(
      extractDeliveryMetadata(dbEvents.get('evt-retry-1')!.payload)!.nextRetryAt,
    ).toBe(new Date(t4.getTime() + 3_600_000).toISOString());

    // Attempt 5 at t4 + 1h -> fails -> dead-letter (FAILED, nextRetryAt = null)
    const t5 = new Date(t4.getTime() + 3_600_000);
    const r5 = await runRetryWebhooksJob(t5, mockPrisma, {
      endpointStore: store,
      fetchFn: failingFetch,
      lookup: publicLookup,
      isProduction: true,
    });
    expect(r5.deadLetteredCount).toBe(1);
    const finalRecord = dbEvents.get('evt-retry-1')!;
    expect(finalRecord.deliveryStatus).toBe('FAILED');
    expect(finalRecord.attempts).toBe(MAX_WEBHOOK_ATTEMPTS);
    const finalMeta = extractDeliveryMetadata(finalRecord.payload)!;
    expect(finalMeta.deadLetter).toBe(true);
    expect(finalMeta.nextRetryAt).toBeNull();
    expect(finalMeta.endpointId).toBe(endpoint.id);
  });

  it('transitions a PENDING event to DELIVERED when a retry succeeds', async () => {
    const store = new InMemoryWebhookEndpointStore();
    const t0 = new Date('2026-12-26T00:00:00.000Z');
    const ep = await registerWebhookEndpoint(
      'merchant-2',
      { url: 'https://hooks.merchant.example/ok', events: ['invoice.overpaid'] },
      { endpointStore: store, lookup: publicLookup, isProduction: true, now: () => t0 },
    );

    const update = vi.fn().mockResolvedValue({});
    const mockPrisma = {
      webhookEvent: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'evt-recover-1',
            merchantId: 'merchant-2',
            eventType: 'invoice.overpaid',
            deliveryStatus: 'PENDING',
            attempts: 2,
            createdAt: t0,
            updatedAt: t0,
            payload: {
              data: { reference: 'INV-OVER-1' },
              _delivery: {
                endpointId: ep.id,
                url: ep.url,
                nextRetryAt: t0.toISOString(),
                deadLetter: false,
                lastError: 'HTTP 502',
                lastStatusCode: 502,
                lastAttemptAt: t0.toISOString(),
                deliveredAt: null,
              },
            },
          },
        ]),
        update,
      },
    } as unknown as typeof prisma;

    const okFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const res = await runRetryWebhooksJob(t0, mockPrisma, {
      endpointStore: store,
      fetchFn: okFetch,
      lookup: publicLookup,
      isProduction: true,
    });

    expect(res.deliveredCount).toBe(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'evt-recover-1' },
        data: expect.objectContaining({
          deliveryStatus: 'DELIVERED',
          attempts: 3,
        }),
      }),
    );
  });

  it('schedules retryWebhooksJob on the BackgroundWorker maintenance interval', async () => {
    vi.useFakeTimers();
    try {
      const retryWebhooksJob = vi.fn().mockResolvedValue({ processedCount: 0 });
      const worker = new BackgroundWorker({
        connectDb: vi.fn().mockResolvedValue(undefined),
        disconnectDb: vi.fn().mockResolvedValue(undefined),
        listener: {
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn(),
          getStatus: vi.fn(),
        },
        reconciler: { runSweep: vi.fn().mockResolvedValue({}) },
        expireInvoicesJob: vi.fn().mockResolvedValue({}),
        remindersJob: vi.fn().mockResolvedValue({}),
        retryWebhooksJob,
        reconcilerIntervalMs: 10_000,
        expiryJobIntervalMs: 1_000,
      });

      await worker.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(retryWebhooksJob).toHaveBeenCalledTimes(2);
      await worker.shutdown('test');
    } finally {
      vi.useRealTimers();
    }
  });
});

function requestJson(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; json: () => Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      urlStr,
      {
        method: options.method ?? 'GET',
        headers: { Connection: 'close', ...(options.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: async () => JSON.parse(text) as unknown,
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('Merchant Webhook CRUD Routes (/api/v1/webhooks)', () => {
  let server: http.Server;
  let baseUrl: string;
  const store = new InMemoryWebhookEndpointStore();

  const resolveToken = async (token: string) => {
    if (token === 'merchant-a-token') {
      return { authUserId: 'auth-a', merchantId: 'merchant-a', email: 'a@example.com' };
    }
    if (token === 'merchant-b-token') {
      return { authUserId: 'auth-b', merchantId: 'merchant-b', email: 'b@example.com' };
    }
    return null;
  };

  const mockAuthProvider: IAuthProvider = {
    mode: 'api_key',
    authenticate: vi.fn(async (creds) => resolveToken(creds.token ?? creds.apiKey ?? '')),
    verifyApiKey: vi.fn(async (key) => resolveToken(key)),
    verifyToken: vi.fn(async (tok) => resolveToken(tok)),
  };

  beforeEach(() => {
    store.clear();
  });

  beforeAll(async () => {
    const app = createApp({
      authProvider: mockAuthProvider,
      webhooksService: {
        registerWebhookEndpoint: (merchantId, input) =>
          registerWebhookEndpoint(merchantId, input, {
            endpointStore: store,
            lookup: publicLookup,
            isProduction: true,
          }),
        listWebhookEndpoints: (merchantId) =>
          listWebhookEndpoints(merchantId, { endpointStore: store }),
        deleteWebhookEndpoint: (merchantId, endpointId) =>
          deleteWebhookEndpoint(merchantId, endpointId, { endpointStore: store }),
        listWebhookLogs: (merchantId, limit) =>
          listWebhookLogs(merchantId, limit, {
            db: {
              webhookEvent: {
                findMany: vi.fn().mockResolvedValue([]),
              },
            } as unknown as typeof prisma,
          }),
        sendTestWebhook: (merchantId, options) =>
          sendTestWebhook(merchantId, options, {
            endpointStore: store,
            lookup: publicLookup,
            isProduction: true,
            fetchFn: vi.fn(async () => new Response('ok', { status: 200 })),
          }),
      },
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
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await requestJson(`${baseUrl}/api/v1/webhooks`);
    expect(res.status).toBe(401);
  });

  it('supports POST, GET (masked secret + tenant isolation), test ping, logs, and DELETE', async () => {
    // 1. Register endpoint for merchant A
    const createRes = await requestJson(`${baseUrl}/api/v1/webhooks`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer merchant-a-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'https://hooks.merchant-a.example/stellar',
        events: ['invoice.paid', 'invoice.expired'],
        description: 'Primary billing hook',
      }),
    });

    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      status: string;
      data: { id: string; signingSecret: string; secretPreview: string; url: string };
    };
    expect(createdBody.data.id).toBeTruthy();
    expect(createdBody.data.signingSecret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(createdBody.data.secretPreview).not.toBe(createdBody.data.signingSecret);

    // 2. Reject SSRF loopback URL at registration time
    const ssrfRes = await requestJson(`${baseUrl}/api/v1/webhooks`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer merchant-a-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: 'https://127.0.0.1/evil',
        events: ['invoice.paid'],
      }),
    });
    expect(ssrfRes.status).toBe(400);

    // 3. List endpoints for merchant A (must not expose full signingSecret)
    const listA = await requestJson(`${baseUrl}/api/v1/webhooks`, {
      headers: { Authorization: 'Bearer merchant-a-token' },
    });
    expect(listA.status).toBe(200);
    const listABody = (await listA.json()) as { data: Array<Record<string, unknown>> };
    expect(listABody.data).toHaveLength(1);
    expect(listABody.data[0].signingSecret).toBeUndefined();

    // 4. Tenant isolation: merchant B sees 0 endpoints and cannot delete merchant A's endpoint
    const listB = await requestJson(`${baseUrl}/api/v1/webhooks`, {
      headers: { Authorization: 'Bearer merchant-b-token' },
    });
    const listBBody = (await listB.json()) as { data: Array<Record<string, unknown>> };
    expect(listBBody.data).toHaveLength(0);

    const crossDelete = await requestJson(
      `${baseUrl}/api/v1/webhooks/${createdBody.data.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: 'Bearer merchant-b-token' },
      },
    );
    expect(crossDelete.status).toBe(404);

    // 5. Test ping and logs endpoints
    const testRes = await requestJson(`${baseUrl}/api/v1/webhooks/test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer merchant-a-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        endpointId: createdBody.data.id,
        eventType: 'invoice.paid',
      }),
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as {
      data: { result: { delivered: boolean } };
    };
    expect(testBody.data.result.delivered).toBe(true);

    const logsRes = await requestJson(`${baseUrl}/api/v1/webhooks/logs`, {
      headers: { Authorization: 'Bearer merchant-a-token' },
    });
    expect(logsRes.status).toBe(200);

    // 6. Merchant A deletes own endpoint
    const delRes = await requestJson(
      `${baseUrl}/api/v1/webhooks/${createdBody.data.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: 'Bearer merchant-a-token' },
      },
    );
    expect(delRes.status).toBe(200);

    // 7. Subsequent delete returns 404
    const delAgain = await requestJson(
      `${baseUrl}/api/v1/webhooks/${createdBody.data.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: 'Bearer merchant-a-token' },
      },
    );
    expect(delAgain.status).toBe(404);
  });
});
