/**
 * @file test/reconciler.test.ts
 * @summary Unit tests for ReconcilerService fallback ledger sweeps and missed payment processing.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  ReconcilerService,
  RECONCILER_STREAM_NAME,
} from '../src/stellar/reconciler/reconciler.service.js';
import { IChainReader, NormalizedChainPayment } from '../src/stellar/chainReader/index.js';
import { prisma } from '../src/config/prisma.js';

const walletAddress = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const senderAddress = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

function makePayment(overrides: Partial<NormalizedChainPayment> = {}): NormalizedChainPayment {
  return {
    txHash: 'a'.repeat(64),
    operationIndex: 0,
    senderAddress,
    destinationAddress: walletAddress,
    amount: '50.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    memo: 'INV-8F3K2A',
    memoType: 'text',
    ledger: '600100',
    timestamp: new Date('2026-12-18T10:00:00Z'),
    pagingToken: '1001',
    ...overrides,
  };
}

describe('Step 91: ReconcilerService.runSweep() Recent Ledger Query', () => {
  it('should query recent ledger payments from IChainReader and order them chronologically', async () => {
    const newerPayment = makePayment({ txHash: '2'.repeat(64), pagingToken: '1002' });
    const olderPayment = makePayment({ txHash: '1'.repeat(64), pagingToken: '1001' });

    const fetchRecentPayments = vi.fn().mockResolvedValue([newerPayment, olderPayment]);
    const mockReader: IChainReader = {
      driver: 'horizon',
      streamPayments: vi.fn(() => () => {}),
      fetchRecentPayments,
    };

    const mockPrisma = {
      payment: { findUnique: vi.fn().mockResolvedValue({ id: 'already-saved' }) },
    } as unknown as typeof prisma;

    const reconciler = new ReconcilerService({
      chainReader: mockReader,
      prismaClient: mockPrisma,
      accountAddress: walletAddress,
      limit: 25,
    });

    const summary = await reconciler.runSweep();

    expect(fetchRecentPayments).toHaveBeenCalledWith(walletAddress, 25);
    expect(summary.fetchedCount).toBe(2);
    expect(summary.payments.map((p) => p.txHash)).toEqual([
      olderPayment.txHash,
      newerPayment.txHash,
    ]);
  });
});

describe('Step 92: Filter Persisted Payments & Settle Missed Operations', () => {
  it('should skip already-persisted payments and settle missed payments through matcher transaction', async () => {
    const persistedPayment = makePayment({
      txHash: '1'.repeat(64),
      operationIndex: 0,
      pagingToken: '1001',
    });
    const missedPayment = makePayment({
      txHash: '2'.repeat(64),
      operationIndex: 0,
      amount: '100.0000000',
      memo: 'INV-MISSED',
      pagingToken: '1002',
    });

    const mockReader: IChainReader = {
      driver: 'horizon',
      streamPayments: vi.fn(() => () => {}),
      fetchRecentPayments: vi.fn().mockResolvedValue([missedPayment, persistedPayment]),
    };

    const paymentCreate = vi.fn().mockResolvedValue({ id: 'pay-missed' });
    const invoiceUpdate = vi.fn().mockResolvedValue({ id: 'inv-missed', status: 'PAID' });
    const listenerUpsert = vi.fn().mockResolvedValue({});

    const txClient = {
      invoice: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'inv-missed',
          reference: 'INV-MISSED',
          amount: '100.0000000',
          amountPaid: '0.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          status: 'PENDING',
          dueDate: new Date('2027-01-01T00:00:00Z'),
        }),
        update: invoiceUpdate,
      },
      payment: { create: paymentCreate },
      listenerState: { upsert: listenerUpsert },
    };

    const findPaymentUnique = vi.fn(
      async ({ where }: { where: { txHash_operationIndex: { txHash: string } } }) => {
        if (where.txHash_operationIndex.txHash === persistedPayment.txHash) {
          return { id: 'existing-payment' };
        }
        return null;
      },
    );

    const mockPrisma = {
      payment: { findUnique: findPaymentUnique },
      listenerState: { upsert: listenerUpsert },
      $transaction: vi.fn(async (cb: (tx: typeof txClient) => Promise<unknown>) => cb(txClient)),
    } as unknown as typeof prisma;

    const reconciler = new ReconcilerService({
      chainReader: mockReader,
      prismaClient: mockPrisma,
      accountAddress: walletAddress,
    });

    const summary = await reconciler.runSweep();

    expect(summary.fetchedCount).toBe(2);
    expect(summary.alreadyProcessedCount).toBe(1);
    expect(summary.newlySettledCount).toBe(1);

    expect(paymentCreate).toHaveBeenCalledTimes(1);
    expect(paymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        invoiceId: 'inv-missed',
        txHash: missedPayment.txHash,
        matchResult: 'MATCHED',
      }),
    });
    expect(invoiceUpdate).toHaveBeenCalledWith({
      where: { id: 'inv-missed' },
      data: expect.objectContaining({
        status: 'PAID',
        amountPaid: '100.0000000',
      }),
    });
    expect(listenerUpsert).toHaveBeenCalledWith({
      where: { streamName: RECONCILER_STREAM_NAME },
      update: { lastCursor: '1002' },
      create: { streamName: RECONCILER_STREAM_NAME, lastCursor: '1002' },
    });
  });
});
