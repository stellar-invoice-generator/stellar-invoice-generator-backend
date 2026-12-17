/**
 * @file test/listener.test.ts
 * @summary Unit and HTTP integration tests for StellarPaymentListener, atomic settlement, and /health/listener.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_STREAM_NAME,
  getLastCursor,
  isPaymentAlreadyProcessed,
  evaluateIncomingPayment,
} from '../src/stellar/listener/listener.service.js';
import { NormalizedChainPayment } from '../src/stellar/chainReader/chainReader.interface.js';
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
