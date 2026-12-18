/**
 * @file test/reconciler.test.ts
 * @summary Unit tests for ReconcilerService fallback ledger sweeps and missed payment processing.
 */

import { describe, it, expect, vi } from 'vitest';
import { ReconcilerService } from '../src/stellar/reconciler/reconciler.service.js';
import { IChainReader, NormalizedChainPayment } from '../src/stellar/chainReader/index.js';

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

    const reconciler = new ReconcilerService({
      chainReader: mockReader,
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
