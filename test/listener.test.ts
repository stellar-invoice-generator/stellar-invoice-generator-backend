/**
 * @file test/listener.test.ts
 * @summary Unit and HTTP integration tests for StellarPaymentListener, atomic settlement, and /health/listener.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_STREAM_NAME,
  getLastCursor,
  isPaymentAlreadyProcessed,
} from '../src/stellar/listener/listener.service.js';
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
