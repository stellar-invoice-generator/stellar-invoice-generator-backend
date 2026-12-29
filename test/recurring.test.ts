/**
 * @file test/recurring.test.ts
 * @summary Unit and HTTP integration tests for Recurring Subscription Invoices Engine.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { prisma } from '../src/config/prisma.js';
import { TESTNET_USDC_ISSUER } from '../src/config/stellar.js';
import {
  CreateSubscriptionSchema,
  ListSubscriptionsQuerySchema,
} from '../src/schemas/index.js';
import {
  advanceBillingDate,
  cancelSubscription,
  createSubscription,
  getSubscriptionById,
  listSubscriptions,
  pauseSubscription,
  resumeSubscription,
} from '../src/modules/subscriptions/subscriptions.service.js';
import { runRecurringInvoicesJob } from '../src/jobs/recurringInvoices.job.js';
import {
  ConflictError,
  NotFoundError,
} from '../src/middleware/errorHandler.middleware.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { createApp } from '../src/server.js';
import { parsePaymentUri } from '../src/stellar/paymentUri/paymentUri.service.js';
import { SubscriptionDTO } from '../src/types/index.js';

const MERCHANT_WALLET =
  'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const SUB_UUID = '11111111-1111-4111-8111-111111111111';
const CUST_UUID = '22222222-2222-4222-8222-222222222222';
const MERCH_UUID = '33333333-3333-4333-8333-333333333333';

describe('Recurring Subscriptions: Schema & Cadence Arithmetic', () => {
  it('should validate native XLM subscription and default dueDays to 7', () => {
    const parsed = CreateSubscriptionSchema.parse({
      cadence: 'MONTHLY',
      amount: '49.99',
      assetCode: ' xlm ',
      description: '  Pro Monthly Plan  ',
    });

    expect(parsed.assetCode).toBe('XLM');
    expect(parsed.description).toBe('Pro Monthly Plan');
    expect(parsed.dueDays).toBe(7);
  });

  it('should require assetIssuer for non-native assets like USDC', () => {
    expect(() =>
      CreateSubscriptionSchema.parse({
        cadence: 'WEEKLY',
        amount: '25.00',
        assetCode: 'USDC',
        description: 'Weekly USDC retainer',
      }),
    ).toThrow(/assetIssuer is required/);

    const valid = CreateSubscriptionSchema.parse({
      cadence: 'YEARLY',
      amount: '500.0000000',
      assetCode: 'USDC',
      assetIssuer: TESTNET_USDC_ISSUER,
      description: 'Annual Enterprise Plan',
      dueDays: 14,
    });
    expect(valid.assetIssuer).toBe(TESTNET_USDC_ISSUER);
    expect(valid.dueDays).toBe(14);
  });

  it('should parse list query filters with defaults', () => {
    const parsed = ListSubscriptionsQuerySchema.parse({
      status: 'PAST_DUE',
      cadence: 'MONTHLY',
    });
    expect(parsed).toEqual({
      page: 1,
      limit: 20,
      status: 'PAST_DUE',
      cadence: 'MONTHLY',
    });
  });

  it('should advance WEEKLY, MONTHLY (with end-of-month clamping), and YEARLY (with leap-day clamping)', () => {
    expect(
      advanceBillingDate(new Date('2026-01-01T10:00:00Z'), 'WEEKLY').toISOString(),
    ).toBe('2026-01-08T10:00:00.000Z');

    // Jan 31 -> Feb 28 (non-leap year 2026)
    expect(
      advanceBillingDate(new Date('2026-01-31T08:30:00Z'), 'MONTHLY').toISOString(),
    ).toBe('2026-02-28T08:30:00.000Z');

    // Jan 31 -> Feb 29 (leap year 2028)
    expect(
      advanceBillingDate(new Date('2028-01-31T08:30:00Z'), 'MONTHLY').toISOString(),
    ).toBe('2028-02-29T08:30:00.000Z');

    // Dec 15 -> Jan 15 next year
    expect(
      advanceBillingDate(new Date('2026-12-15T00:00:00Z'), 'MONTHLY').toISOString(),
    ).toBe('2027-01-15T00:00:00.000Z');

    // Feb 29 2028 -> Feb 28 2029
    expect(
      advanceBillingDate(new Date('2028-02-29T12:00:00Z'), 'YEARLY').toISOString(),
    ).toBe('2029-02-28T12:00:00.000Z');
  });
});

describe('Recurring Subscriptions: Service CRUD & Lifecycle', () => {
  const fixedNow = new Date('2026-12-27T00:00:00Z');

  it('should create an ACTIVE subscription with formatted 7-decimal amount', async () => {
    const mockClient = {
      merchant: {
        findUnique: vi.fn().mockResolvedValue({
          id: MERCH_UUID,
          walletAddress: MERCHANT_WALLET,
        }),
      },
      customer: {
        findFirst: vi.fn().mockResolvedValue({
          id: CUST_UUID,
          merchantId: MERCH_UUID,
        }),
      },
      subscription: {
        create: vi.fn().mockResolvedValue({
          id: SUB_UUID,
          merchantId: MERCH_UUID,
          customerId: CUST_UUID,
          cadence: 'MONTHLY',
          status: 'ACTIVE',
          amount: '99.5000000',
          assetCode: 'USDC',
          assetIssuer: TESTNET_USDC_ISSUER,
          description: 'SaaS Monthly',
          dueDays: 7,
          nextBillingDate: fixedNow,
          currentCycleNumber: 0,
          lastBilledAt: null,
          pausedAt: null,
          cancelledAt: null,
          createdAt: fixedNow,
          updatedAt: fixedNow,
        }),
      },
    } as unknown as typeof prisma;

    const created = await createSubscription(
      MERCH_UUID,
      {
        customerId: CUST_UUID,
        cadence: 'MONTHLY',
        amount: '99.5',
        assetCode: 'USDC',
        assetIssuer: TESTNET_USDC_ISSUER,
        description: 'SaaS Monthly',
      },
      mockClient,
      fixedNow,
    );

    expect(created.status).toBe('ACTIVE');
    expect(created.amount).toBe('99.5000000');
    expect(created.currentCycleNumber).toBe(0);
    expect(mockClient.subscription.create).toHaveBeenCalledTimes(1);
  });

  it('should reject unknown customerId with NotFoundError', async () => {
    const mockClient = {
      merchant: { findUnique: vi.fn().mockResolvedValue({ id: MERCH_UUID }) },
      customer: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as typeof prisma;

    await expect(
      createSubscription(
        MERCH_UUID,
        {
          customerId: CUST_UUID,
          cadence: 'WEEKLY',
          amount: '10',
          assetCode: 'XLM',
          description: 'Weekly Plan',
        },
        mockClient,
        fixedNow,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('should list subscriptions with pagination and filters', async () => {
    const mockClient = {
      subscription: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: SUB_UUID,
            merchantId: MERCH_UUID,
            customerId: null,
            cadence: 'WEEKLY',
            status: 'ACTIVE',
            amount: '15.0000000',
            assetCode: 'XLM',
            assetIssuer: null,
            description: 'Weekly XLM',
            dueDays: 5,
            nextBillingDate: fixedNow,
            currentCycleNumber: 2,
            lastBilledAt: fixedNow,
            pausedAt: null,
            cancelledAt: null,
            createdAt: fixedNow,
            updatedAt: fixedNow,
          },
        ]),
        count: vi.fn().mockResolvedValue(1),
      },
    } as unknown as typeof prisma;

    const result = await listSubscriptions(
      MERCH_UUID,
      { status: 'ACTIVE', cadence: 'WEEKLY', page: 1, limit: 10 },
      mockClient,
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0].amount).toBe('15.0000000');
    expect(result.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      totalPages: 1,
    });
  });

  it('should pause, resume, and cancel subscriptions with proper conflict guards', async () => {
    const baseSub = {
      id: SUB_UUID,
      merchantId: MERCH_UUID,
      customerId: null,
      cadence: 'MONTHLY' as const,
      status: 'ACTIVE' as const,
      amount: '50.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      description: 'Monthly Plan',
      dueDays: 7,
      nextBillingDate: new Date('2026-12-20T00:00:00Z'),
      currentCycleNumber: 1,
      lastBilledAt: null,
      pausedAt: null,
      cancelledAt: null,
      createdAt: fixedNow,
      updatedAt: fixedNow,
    };

    // Pause ACTIVE -> PAUSED
    const pauseClient = {
      subscription: {
        findFirst: vi.fn().mockResolvedValue(baseSub),
        update: vi.fn().mockResolvedValue({
          ...baseSub,
          status: 'PAUSED',
          pausedAt: fixedNow,
        }),
      },
    } as unknown as typeof prisma;

    const paused = await pauseSubscription(MERCH_UUID, SUB_UUID, pauseClient, fixedNow);
    expect(paused.status).toBe('PAUSED');
    expect(paused.pausedAt).toEqual(fixedNow);

    // Pausing already PAUSED throws ConflictError
    const alreadyPausedClient = {
      subscription: {
        findFirst: vi.fn().mockResolvedValue({ ...baseSub, status: 'PAUSED' }),
      },
    } as unknown as typeof prisma;
    await expect(
      pauseSubscription(MERCH_UUID, SUB_UUID, alreadyPausedClient, fixedNow),
    ).rejects.toBeInstanceOf(ConflictError);

    // Resume PAUSED -> ACTIVE (advances past nextBillingDate to now)
    const resumeClient = {
      subscription: {
        findFirst: vi.fn().mockResolvedValue({ ...baseSub, status: 'PAUSED' }),
        update: vi.fn().mockResolvedValue({
          ...baseSub,
          status: 'ACTIVE',
          pausedAt: null,
          nextBillingDate: fixedNow,
        }),
      },
    } as unknown as typeof prisma;
    const resumed = await resumeSubscription(MERCH_UUID, SUB_UUID, resumeClient, fixedNow);
    expect(resumed.status).toBe('ACTIVE');
    expect(resumed.nextBillingDate).toEqual(fixedNow);

    // Cancel ACTIVE -> CANCELLED
    const cancelClient = {
      subscription: {
        findFirst: vi.fn().mockResolvedValue(baseSub),
        update: vi.fn().mockResolvedValue({
          ...baseSub,
          status: 'CANCELLED',
          cancelledAt: fixedNow,
        }),
      },
    } as unknown as typeof prisma;
    const cancelled = await cancelSubscription(MERCH_UUID, SUB_UUID, cancelClient, fixedNow);
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.cancelledAt).toEqual(fixedNow);

    // Cancelling already CANCELLED throws ConflictError
    const alreadyCancelledClient = {
      subscription: {
        findFirst: vi.fn().mockResolvedValue({ ...baseSub, status: 'CANCELLED' }),
      },
    } as unknown as typeof prisma;
    await expect(
      cancelSubscription(MERCH_UUID, SUB_UUID, alreadyCancelledClient, fixedNow),
    ).rejects.toBeInstanceOf(ConflictError);

    // Missing subscription on getSubscriptionById throws NotFoundError
    const missingClient = {
      subscription: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as typeof prisma;
    await expect(
      getSubscriptionById(MERCH_UUID, SUB_UUID, missingClient),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('Recurring Subscriptions: Idempotent Billing Job & PAST_DUE Tracking', () => {
  interface InMemorySub {
    id: string;
    merchantId: string;
    customerId: string | null;
    cadence: 'WEEKLY' | 'MONTHLY' | 'YEARLY';
    status: 'ACTIVE' | 'PAUSED' | 'PAST_DUE' | 'CANCELLED';
    amount: string;
    assetCode: string;
    assetIssuer: string | null;
    description: string;
    dueDays: number;
    nextBillingDate: Date;
    currentCycleNumber: number;
    lastBilledAt: Date | null;
    merchant: { walletAddress: string };
  }

  interface InMemoryInv {
    id: string;
    subscriptionId: string;
    billingCycleNumber: number;
    reference: string;
    amount: string;
    assetCode: string;
    assetIssuer: string | null;
    description: string;
    dueDate: Date;
    status: string;
    paymentLink: string;
  }

  function createInMemoryBillingDb(initialSubs: InMemorySub[], initialInvs: InMemoryInv[] = []) {
    const subs = [...initialSubs];
    const invs = [...initialInvs];
    let invSeq = invs.length;

    const client = {
      subscription: {
        findMany: vi.fn(async (args?: { where?: Record<string, unknown> }) => {
          const where = args?.where ?? {};
          // Phase 1 query: ACTIVE subscriptions with any EXPIRED invoice
          if (where.invoices && (where.invoices as { some?: { status?: string } }).some?.status === 'EXPIRED') {
            return subs
              .filter(
                (s) =>
                  s.status === 'ACTIVE' &&
                  invs.some((i) => i.subscriptionId === s.id && i.status === 'EXPIRED'),
              )
              .map((s) => ({ id: s.id, merchantId: s.merchantId }));
          }
          // Phase 2 query: ACTIVE subscriptions with nextBillingDate <= lte
          const lte = (where.nextBillingDate as { lte?: Date } | undefined)?.lte;
          return subs.filter(
            (s) =>
              s.status === (where.status ?? 'ACTIVE') &&
              (!lte || s.nextBillingDate.getTime() <= lte.getTime()),
          );
        }),
        updateMany: vi.fn(
          async (args: {
            where: { id: { in: string[] }; status: string };
            data: { status: InMemorySub['status'] };
          }) => {
            let count = 0;
            for (const s of subs) {
              if (args.where.id.in.includes(s.id) && s.status === args.where.status) {
                s.status = args.data.status;
                count += 1;
              }
            }
            return { count };
          },
        ),
        update: vi.fn(
          async (args: {
            where: { id: string };
            data: Partial<InMemorySub>;
          }) => {
            const target = subs.find((s) => s.id === args.where.id);
            if (!target) throw new Error('Not found');
            Object.assign(target, args.data);
            return target;
          },
        ),
      },
      invoice: {
        findUnique: vi.fn(async (args: { where: { reference: string } }) => {
          return invs.find((i) => i.reference === args.where.reference) ?? null;
        }),
        findFirst: vi.fn(
          async (args: {
            where: { subscriptionId: string; billingCycleNumber: number };
          }) => {
            return (
              invs.find(
                (i) =>
                  i.subscriptionId === args.where.subscriptionId &&
                  i.billingCycleNumber === args.where.billingCycleNumber,
              ) ?? null
            );
          },
        ),
        create: vi.fn(async (args: { data: Omit<InMemoryInv, 'id'> }) => {
          const dup = invs.find(
            (i) =>
              i.subscriptionId === args.data.subscriptionId &&
              i.billingCycleNumber === args.data.billingCycleNumber,
          );
          if (dup) {
            const err = new Error('Unique constraint failed') as Error & { code: string };
            err.code = 'P2002';
            throw err;
          }
          invSeq += 1;
          const record: InMemoryInv = {
            id: `inv-${invSeq}`,
            ...args.data,
          };
          invs.push(record);
          return record;
        }),
      },
    } as unknown as Pick<typeof prisma, 'subscription' | 'invoice'>;

    return { client, subs, invs };
  }

  it('should generate next-cycle invoice idempotently with zero duplicates across repeated runs', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    const { client, subs, invs } = createInMemoryBillingDb([
      {
        id: SUB_UUID,
        merchantId: MERCH_UUID,
        customerId: CUST_UUID,
        cadence: 'MONTHLY',
        status: 'ACTIVE',
        amount: '100.0000000',
        assetCode: 'USDC',
        assetIssuer: TESTNET_USDC_ISSUER,
        description: 'Pro Subscription',
        dueDays: 7,
        nextBillingDate: new Date('2026-12-27T00:00:00Z'),
        currentCycleNumber: 0,
        lastBilledAt: null,
        merchant: { walletAddress: MERCHANT_WALLET },
      },
    ]);
    const mockLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    // First run generates Cycle #1 invoice and advances nextBillingDate to 2027-01-27
    const first = await runRecurringInvoicesJob(now, client, mockLog);
    expect(first.generatedCount).toBe(1);
    expect(first.skippedDuplicateCount).toBe(0);
    expect(first.pastDueCount).toBe(0);
    expect(invs).toHaveLength(1);
    expect(invs[0].billingCycleNumber).toBe(1);
    expect(invs[0].description).toBe('Pro Subscription (Cycle #1)');
    expect(invs[0].dueDate.toISOString()).toBe('2027-01-03T00:00:00.000Z');

    // Verify valid SEP-7 paymentLink attached
    const parsedUri = parsePaymentUri(invs[0].paymentLink);
    expect(parsedUri.destination).toBe(MERCHANT_WALLET);
    expect(parsedUri.amount).toBe('100.0000000');
    expect(parsedUri.assetCode).toBe('USDC');
    expect(parsedUri.memo).toBe(invs[0].reference);

    expect(subs[0].currentCycleNumber).toBe(1);
    expect(subs[0].nextBillingDate.toISOString()).toBe('2027-01-27T00:00:00.000Z');

    // Second run at same timestamp generates 0 invoices
    const second = await runRecurringInvoicesJob(now, client, mockLog);
    expect(second.generatedCount).toBe(0);
    expect(invs).toHaveLength(1);

    // Simulate crash recovery: subscription pointer rolled back to cycle 0 while Cycle #1 invoice exists
    subs[0].currentCycleNumber = 0;
    subs[0].nextBillingDate = new Date('2026-12-27T00:00:00Z');
    const recovery = await runRecurringInvoicesJob(now, client, mockLog);
    expect(recovery.generatedCount).toBe(0);
    expect(recovery.skippedDuplicateCount).toBe(1);
    expect(invs).toHaveLength(1);
    expect(subs[0].currentCycleNumber).toBe(1);
    expect(subs[0].nextBillingDate.toISOString()).toBe('2027-01-27T00:00:00.000Z');
  });

  it('should handle concurrent P2002 unique constraint race gracefully without throwing', async () => {
    const now = new Date('2026-12-27T12:00:00Z');
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    const mockClient = {
      subscription: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([]) // Phase 1: no expired
          .mockResolvedValueOnce([
            {
              id: SUB_UUID,
              merchantId: MERCH_UUID,
              customerId: null,
              cadence: 'WEEKLY',
              status: 'ACTIVE',
              amount: '20.0000000',
              assetCode: 'XLM',
              assetIssuer: null,
              description: 'Weekly Plan',
              dueDays: 3,
              nextBillingDate: new Date('2026-12-27T00:00:00Z'),
              currentCycleNumber: 0,
              merchant: { walletAddress: MERCHANT_WALLET },
            },
          ]),
        updateMany: vi.fn(),
        update: vi.fn(),
      },
      invoice: {
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockRejectedValue(p2002),
      },
    } as unknown as Pick<typeof prisma, 'subscription' | 'invoice'>;
    const mockLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await runRecurringInvoicesJob(now, mockClient, mockLog);
    expect(result.generatedCount).toBe(0);
    expect(result.skippedDuplicateCount).toBe(1);
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
  });

  it('should transition ACTIVE subscriptions to PAST_DUE when a cycle invoice expires unpaid', async () => {
    const now = new Date('2027-01-27T12:00:00Z');
    const { client, subs, invs } = createInMemoryBillingDb(
      [
        {
          id: SUB_UUID,
          merchantId: MERCH_UUID,
          customerId: CUST_UUID,
          cadence: 'MONTHLY',
          status: 'ACTIVE',
          amount: '100.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          description: 'Monthly Plan',
          dueDays: 7,
          nextBillingDate: new Date('2027-01-27T00:00:00Z'),
          currentCycleNumber: 1,
          lastBilledAt: new Date('2026-12-27T00:00:00Z'),
          merchant: { walletAddress: MERCHANT_WALLET },
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          merchantId: MERCH_UUID,
          customerId: null,
          cadence: 'WEEKLY',
          status: 'PAUSED',
          amount: '10.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          description: 'Paused Plan',
          dueDays: 7,
          nextBillingDate: new Date('2027-01-20T00:00:00Z'),
          currentCycleNumber: 1,
          lastBilledAt: null,
          merchant: { walletAddress: MERCHANT_WALLET },
        },
      ],
      [
        {
          id: 'inv-expired-1',
          subscriptionId: SUB_UUID,
          billingCycleNumber: 1,
          reference: 'INV-EXP001',
          amount: '100.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          description: 'Monthly Plan (Cycle #1)',
          dueDate: new Date('2027-01-03T00:00:00Z'),
          status: 'EXPIRED',
          paymentLink: 'web+stellar:pay?destination=...',
        },
      ],
    );
    const mockLog = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

    const result = await runRecurringInvoicesJob(now, client, mockLog);

    expect(result.pastDueCount).toBe(1);
    expect(result.pastDueSubscriptionIds).toEqual([SUB_UUID]);
    expect(subs[0].status).toBe('PAST_DUE');
    // Neither PAST_DUE nor PAUSED subscriptions should generate new invoices
    expect(result.generatedCount).toBe(0);
    expect(invs).toHaveLength(1);
  });
});

describe('Recurring Subscriptions: HTTP API Endpoints (/api/v1/subscriptions)', () => {
  let server: http.Server;
  let baseUrl: string;

  const sampleSub: SubscriptionDTO = {
    id: SUB_UUID,
    merchantId: MERCH_UUID,
    customerId: CUST_UUID,
    cadence: 'MONTHLY',
    status: 'ACTIVE',
    amount: '49.9900000',
    assetCode: 'XLM',
    assetIssuer: null,
    description: 'Pro Plan',
    dueDays: 7,
    nextBillingDate: new Date('2026-12-27T00:00:00Z'),
    currentCycleNumber: 0,
    lastBilledAt: null,
    pausedAt: null,
    cancelledAt: null,
    createdAt: new Date('2026-12-27T00:00:00Z'),
    updatedAt: new Date('2026-12-27T00:00:00Z'),
  };

  const authContext = {
    authUserId: 'auth-u1',
    email: 'merchant@example.com',
    merchantId: MERCH_UUID,
  };

  const mockAuthProvider: IAuthProvider = {
    mode: 'api_key',
    authenticate: vi.fn().mockResolvedValue(authContext),
    verifyApiKey: vi.fn().mockResolvedValue(authContext),
    verifyToken: vi.fn().mockResolvedValue(authContext),
  };

  const mockSubscriptionsService = {
    createSubscription: vi.fn().mockResolvedValue(sampleSub),
    listSubscriptions: vi.fn().mockResolvedValue({
      items: [sampleSub],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
    }),
    getSubscriptionById: vi.fn().mockResolvedValue(sampleSub),
    pauseSubscription: vi.fn().mockResolvedValue({
      ...sampleSub,
      status: 'PAUSED' as const,
      pausedAt: new Date('2026-12-27T01:00:00Z'),
    }),
    resumeSubscription: vi.fn().mockResolvedValue({
      ...sampleSub,
      status: 'ACTIVE' as const,
      pausedAt: null,
    }),
    cancelSubscription: vi.fn().mockResolvedValue({
      ...sampleSub,
      status: 'CANCELLED' as const,
      cancelledAt: new Date('2026-12-27T02:00:00Z'),
    }),
  };

  beforeAll(async () => {
    const app = createApp({
      authProvider: mockAuthProvider,
      subscriptionsService: mockSubscriptionsService,
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('POST /api/v1/subscriptions creates a subscription (201)', async () => {
    const res = await fetch(`${baseUrl}/api/v1/subscriptions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({
        customerId: CUST_UUID,
        cadence: 'MONTHLY',
        amount: '49.99',
        assetCode: 'XLM',
        description: 'Pro Plan',
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { status: string; data: SubscriptionDTO };
    expect(body.status).toBe('ok');
    expect(body.data.id).toBe(SUB_UUID);
    expect(mockSubscriptionsService.createSubscription).toHaveBeenCalledTimes(1);
  });

  it('GET /api/v1/subscriptions lists merchant subscriptions (200)', async () => {
    const res = await fetch(`${baseUrl}/api/v1/subscriptions?status=ACTIVE`, {
      headers: { Authorization: 'Bearer test-token' },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      data: { items: SubscriptionDTO[] };
    };
    expect(body.data.items).toHaveLength(1);
  });

  it('POST /api/v1/subscriptions/:id/pause and /cancel transition status (200)', async () => {
    const pauseRes = await fetch(
      `${baseUrl}/api/v1/subscriptions/${SUB_UUID}/pause`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token' },
      },
    );
    expect(pauseRes.status).toBe(200);
    const pauseBody = (await pauseRes.json()) as { data: SubscriptionDTO };
    expect(pauseBody.data.status).toBe('PAUSED');

    const cancelRes = await fetch(
      `${baseUrl}/api/v1/subscriptions/${SUB_UUID}/cancel`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token' },
      },
    );
    expect(cancelRes.status).toBe(200);
    const cancelBody = (await cancelRes.json()) as { data: SubscriptionDTO };
    expect(cancelBody.data.status).toBe('CANCELLED');
  });

  it('POST /api/v1/subscriptions returns 400 on invalid cadence', async () => {
    const res = await fetch(`${baseUrl}/api/v1/subscriptions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({
        cadence: 'DAILY',
        amount: '10',
        assetCode: 'XLM',
        description: 'Invalid cadence',
      }),
    });
    expect(res.status).toBe(400);
  });
});
