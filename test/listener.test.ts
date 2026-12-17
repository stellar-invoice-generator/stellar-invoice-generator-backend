/**
 * @file test/listener.test.ts
 * @summary Unit and HTTP integration tests for StellarPaymentListener, atomic settlement, and /health/listener.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_STREAM_NAME,
  getLastCursor,
  isPaymentAlreadyProcessed,
  evaluateIncomingPayment,
  processIncomingPayment,
  isPrismaUniqueConstraintError,
  computeBackoffDelay,
  StellarPaymentListener,
  getListenerHealthStatus,
} from '../src/stellar/listener/listener.service.js';
import { IChainReader, NormalizedChainPayment } from '../src/stellar/chainReader/chainReader.interface.js';
import { createApp } from '../src/server.js';
import { prisma } from '../src/config/prisma.js';

describe('Step 84: ListenerState Cursor Retrieval (getLastCursor)', () => {
  it('should return persisted lastCursor when ListenerState record exists', async () => {
    const findUnique = vi.fn().mockResolvedValue({ lastCursor: '9876543210' });
    const mockPrisma = { listenerState: { findUnique } } as unknown as typeof prisma;

    const cursor = await getLastCursor(DEFAULT_STREAM_NAME, mockPrisma);

    expect(findUnique).toHaveBeenCalledWith({
      where: { streamName: DEFAULT_STREAM_NAME },
      select: { lastCursor: true },
    });
    expect(cursor).toBe('9876543210');
  });

  it('should return undefined when no ListenerState record exists yet', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const mockPrisma = { listenerState: { findUnique } } as unknown as typeof prisma;

    const cursor = await getLastCursor('custom_stream', mockPrisma);
    expect(cursor).toBeUndefined();
  });
});

describe('Step 85: Idempotency Check by (txHash, operationIndex)', () => {
  it('should return true if Payment with (txHash, operationIndex) already exists, false otherwise', async () => {
    const txHash = 'a'.repeat(64);
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({ id: 'pay-uuid-1' })
      .mockResolvedValueOnce(null);

    const mockPrisma = { payment: { findUnique } } as unknown as typeof prisma;

    expect(await isPaymentAlreadyProcessed(txHash, 0, mockPrisma)).toBe(true);
    expect(findUnique).toHaveBeenCalledWith({
      where: {
        txHash_operationIndex: {
          txHash,
          operationIndex: 0,
        },
      },
      select: { id: true },
    });

    expect(await isPaymentAlreadyProcessed(txHash, 1, mockPrisma)).toBe(false);
  });
});

describe('Step 86: Wire Incoming Payment Stream to MatcherService', () => {
  const samplePayment: NormalizedChainPayment = {
    txHash: 'b'.repeat(64),
    operationIndex: 0,
    senderAddress: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    destinationAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    amount: '100.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    memo: 'inv-8f3k2a',
    memoType: 'text',
    ledger: '500100',
    timestamp: new Date('2026-12-17T15:00:00Z'),
    pagingToken: '123456789',
  };

  it('should look up candidate invoice by uppercase memo and return MATCHED/PAID', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: 'inv-uuid-100',
      reference: 'INV-8F3K2A',
      amount: '100.0000000',
      amountPaid: '0.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      status: 'PENDING',
      dueDate: new Date('2027-01-01T00:00:00Z'),
    });

    const mockPrisma = { invoice: { findUnique } } as unknown as typeof prisma;
    const evaluation = await evaluateIncomingPayment(samplePayment, mockPrisma);

    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { reference: 'INV-8F3K2A' } }),
    );
    expect(evaluation.matchResult).toBe('MATCHED');
    expect(evaluation.newInvoiceStatus).toBe('PAID');
    expect(evaluation.invoiceId).toBe('inv-uuid-100');
  });

  it('should skip invoice query and return NO_MEMO when memo is null', async () => {
    const findUnique = vi.fn();
    const mockPrisma = { invoice: { findUnique } } as unknown as typeof prisma;

    const evaluation = await evaluateIncomingPayment(
      { ...samplePayment, memo: null },
      mockPrisma,
    );

    expect(findUnique).not.toHaveBeenCalled();
    expect(evaluation.matchResult).toBe('NO_MEMO');
  });
});

describe('Step 87: Atomic Database Settlement Transaction', () => {
  const samplePayment: NormalizedChainPayment = {
    txHash: 'c'.repeat(64),
    operationIndex: 1,
    senderAddress: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    destinationAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    amount: '100.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    memo: 'INV-8F3K2A',
    memoType: 'text',
    ledger: '500200',
    timestamp: new Date('2026-12-17T15:05:00Z'),
    pagingToken: '999999999',
  };

  it('should insert Payment, update Invoice to PAID, and upsert ListenerState inside $transaction', async () => {
    const paymentCreate = vi.fn().mockResolvedValue({ id: 'pay-1' });
    const invoiceUpdate = vi.fn().mockResolvedValue({ id: 'inv-1', status: 'PAID' });
    const listenerUpsert = vi.fn().mockResolvedValue({ streamName: DEFAULT_STREAM_NAME });

    const txClient = {
      invoice: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'inv-1',
          reference: 'INV-8F3K2A',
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

    const mockPrisma = {
      payment: { findUnique: vi.fn().mockResolvedValue(null) },
      listenerState: { upsert: listenerUpsert },
      $transaction: vi.fn(async (cb: (tx: typeof txClient) => Promise<unknown>) => cb(txClient)),
    } as unknown as typeof prisma;

    const outcome = await processIncomingPayment(samplePayment, DEFAULT_STREAM_NAME, mockPrisma);

    expect(outcome.status).toBe('settled');
    expect(outcome.skipped).toBe(false);
    expect(outcome.evaluation?.matchResult).toBe('MATCHED');

    expect(paymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        invoiceId: 'inv-1',
        txHash: samplePayment.txHash,
        operationIndex: 1,
        matchResult: 'MATCHED',
        ledger: 500200n,
      }),
    });

    expect(invoiceUpdate).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: expect.objectContaining({
        amountPaid: '100.0000000',
        status: 'PAID',
        paidDate: samplePayment.timestamp,
      }),
    });

    expect(listenerUpsert).toHaveBeenCalledWith({
      where: { streamName: DEFAULT_STREAM_NAME },
      update: { lastCursor: '999999999' },
      create: { streamName: DEFAULT_STREAM_NAME, lastCursor: '999999999' },
    });
  });

  it('should skip transaction when pre-check finds duplicate payment', async () => {
    const listenerUpsert = vi.fn().mockResolvedValue({});
    const transactionSpy = vi.fn();
    const mockPrisma = {
      payment: { findUnique: vi.fn().mockResolvedValue({ id: 'existing-pay' }) },
      listenerState: { upsert: listenerUpsert },
      $transaction: transactionSpy,
    } as unknown as typeof prisma;

    const outcome = await processIncomingPayment(samplePayment, DEFAULT_STREAM_NAME, mockPrisma);

    expect(outcome).toEqual({ status: 'duplicate', skipped: true });
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(listenerUpsert).toHaveBeenCalledTimes(1);
  });
});

describe('Step 88: Graceful P2002 Duplicate Constraint Handling', () => {
  const samplePayment: NormalizedChainPayment = {
    txHash: 'd'.repeat(64),
    operationIndex: 0,
    senderAddress: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    destinationAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    amount: '25.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    memo: 'INV-RACE01',
    memoType: 'text',
    ledger: '500300',
    timestamp: new Date('2026-12-17T15:10:00Z'),
    pagingToken: '101010101',
  };

  it('should detect P2002 unique constraint errors and return duplicate without crashing', async () => {
    const p2002Error = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    expect(isPrismaUniqueConstraintError(p2002Error)).toBe(true);
    expect(isPrismaUniqueConstraintError(new Error('Other error'))).toBe(false);

    const listenerUpsert = vi.fn().mockResolvedValue({});
    const mockPrisma = {
      payment: { findUnique: vi.fn().mockResolvedValue(null) },
      listenerState: { upsert: listenerUpsert },
      $transaction: vi.fn().mockRejectedValue(p2002Error),
    } as unknown as typeof prisma;

    const outcome = await processIncomingPayment(samplePayment, DEFAULT_STREAM_NAME, mockPrisma);

    expect(outcome).toEqual({ status: 'duplicate', skipped: true });
    expect(listenerUpsert).toHaveBeenCalledWith({
      where: { streamName: DEFAULT_STREAM_NAME },
      update: { lastCursor: '101010101' },
      create: { streamName: DEFAULT_STREAM_NAME, lastCursor: '101010101' },
    });
  });

  it('should rethrow non-P2002 database errors', async () => {
    const dbDownError = Object.assign(new Error('Connection lost'), { code: 'P1001' });
    const mockPrisma = {
      payment: { findUnique: vi.fn().mockResolvedValue(null) },
      listenerState: { upsert: vi.fn() },
      $transaction: vi.fn().mockRejectedValue(dbDownError),
    } as unknown as typeof prisma;

    await expect(
      processIncomingPayment(samplePayment, DEFAULT_STREAM_NAME, mockPrisma),
    ).rejects.toThrow('Connection lost');
  });
});

describe('Step 89: Exponential Backoff Reconnection Loop', () => {
  it('should compute capped exponential backoff delays across attempts', () => {
    expect(computeBackoffDelay(1, 1000, 10_000)).toBe(1000);
    expect(computeBackoffDelay(2, 1000, 10_000)).toBe(2000);
    expect(computeBackoffDelay(3, 1000, 10_000)).toBe(4000);
    expect(computeBackoffDelay(4, 1000, 10_000)).toBe(8000);
    expect(computeBackoffDelay(5, 1000, 10_000)).toBe(10_000); // capped
  });

  it('should reconnect with exponential backoff on SSE errors and stop cleanly', async () => {
    vi.useFakeTimers();
    try {
      let onErrorCb: ((err: Error) => void) | null = null;
      const unsubscribeMock = vi.fn();
      const streamPaymentsMock = vi.fn(
        (
          _addr: string,
          _cursor: string | undefined,
          _onPayment: (p: NormalizedChainPayment) => Promise<void>,
          onError: (err: Error) => void,
        ) => {
          onErrorCb = onError;
          return unsubscribeMock;
        },
      );

      const mockReader: IChainReader = {
        driver: 'horizon',
        streamPayments: streamPaymentsMock,
        fetchRecentPayments: vi.fn().mockResolvedValue([]),
      };

      const mockPrisma = {
        listenerState: {
          findUnique: vi.fn().mockResolvedValue({ lastCursor: 'cursor-100' }),
        },
      } as unknown as typeof prisma;

      const listener = new StellarPaymentListener({
        chainReader: mockReader,
        prismaClient: mockPrisma,
        accountAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
        baseReconnectDelayMs: 1000,
        maxReconnectDelayMs: 10_000,
      });

      await listener.start();
      expect(streamPaymentsMock).toHaveBeenCalledTimes(1);
      expect(listener.getStatus()).toMatchObject({
        status: 'streaming',
        activeCursor: 'cursor-100',
        reconnectAttempts: 0,
      });

      // Trigger first disconnect -> schedules 1000ms reconnect
      onErrorCb?.(new Error('SSE stream dropped'));
      expect(unsubscribeMock).toHaveBeenCalledTimes(1);
      expect(listener.getStatus()).toMatchObject({
        status: 'reconnecting',
        reconnectAttempts: 1,
        lastError: 'SSE stream dropped',
      });

      await vi.advanceTimersByTimeAsync(1000);
      expect(streamPaymentsMock).toHaveBeenCalledTimes(2);
      expect(listener.getStatus().status).toBe('streaming');

      // Trigger second disconnect -> schedules 2000ms reconnect
      onErrorCb?.(new Error('SSE timeout'));
      expect(listener.getStatus().reconnectAttempts).toBe(2);

      await vi.advanceTimersByTimeAsync(1999);
      expect(streamPaymentsMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(streamPaymentsMock).toHaveBeenCalledTimes(3);

      listener.stop();
      expect(listener.getStatus().status).toBe('stopped');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Step 90: GET /health/listener Endpoint', () => {
  let server: http.Server;
  let baseUrl: string;

  const updatedAt = new Date('2026-12-17T15:30:00Z');
  const mockPrisma = {
    listenerState: {
      findUnique: vi.fn().mockResolvedValue({
        lastCursor: '555666777',
        updatedAt,
      }),
    },
  } as unknown as typeof prisma;

  beforeAll(async () => {
    const app = createApp({
      getListenerHealth: () => getListenerHealthStatus(DEFAULT_STREAM_NAME, mockPrisma) as unknown as Promise<Record<string, unknown>>,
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('should report active cursor and stream status on GET /health/listener', async () => {
    const res = await fetch(`${baseUrl}/health/listener`);
    expect(res.status).toBe(200);

    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toMatchObject({
      status: 'active',
      streamName: DEFAULT_STREAM_NAME,
      lastCursor: '555666777',
      updatedAt: updatedAt.toISOString(),
    });
  });

  it('should report idle when no cursor exists and degraded if DB query fails', async () => {
    const idlePrisma = {
      listenerState: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as typeof prisma;
    const idle = await getListenerHealthStatus(DEFAULT_STREAM_NAME, idlePrisma);
    expect(idle.status).toBe('idle');
    expect(idle.lastCursor).toBeNull();

    const errPrisma = {
      listenerState: { findUnique: vi.fn().mockRejectedValue(new Error('DB offline')) },
    } as unknown as typeof prisma;
    const degraded = await getListenerHealthStatus(DEFAULT_STREAM_NAME, errPrisma);
    expect(degraded.status).toBe('degraded');
  });
});
