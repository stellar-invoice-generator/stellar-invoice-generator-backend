/**
 * @file test/matcher.test.ts
 * @summary Unit test suite for the pure payment matcher engine.
 */

import { describe, it, expect } from 'vitest';
import {
  evaluatePayment,
  computePaymentBalances,
} from '../src/stellar/matcher/matcher.service.js';
import {
  MatcherInvoiceCandidate,
  MatcherPaymentInput,
} from '../src/stellar/matcher/matcher.types.js';
import { normalizeHorizonPayment } from '../src/stellar/chainReader/horizonReader.js';

const baseInvoice: MatcherInvoiceCandidate = {
  id: 'inv-uuid-1',
  reference: 'INV-8F3K2A',
  amount: '100.0000000',
  amountPaid: '0.0000000',
  assetCode: 'XLM',
  assetIssuer: null,
  status: 'PENDING',
  dueDate: new Date('2027-01-01T00:00:00Z'),
};

const basePayment: MatcherPaymentInput = {
  txHash: 'a'.repeat(64),
  operationIndex: 0,
  senderAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  amount: '100.0000000',
  assetCode: 'XLM',
  assetIssuer: null,
  memoReceived: 'INV-8F3K2A',
  timestamp: new Date('2026-12-08T12:00:00Z'),
};

describe('Step 64: Rule 1 — Missing or Empty Memo (NO_MEMO)', () => {
  it('should return NO_MEMO when memoReceived is null, undefined, empty, or whitespace', () => {
    for (const memo of [null, undefined, '', '   ']) {
      const result = evaluatePayment(baseInvoice, {
        ...basePayment,
        memoReceived: memo,
      });

      expect(result.matchResult).toBe('NO_MEMO');
      expect(result.invoiceId).toBeUndefined();
      expect(result.isTerminalMatch).toBe(false);
      expect(result.requiresManualReview).toBe(true);
    }
  });
});

describe('Step 65: Rule 2 — Unrecognized or Mismatched Memo (UNKNOWN)', () => {
  it('should return UNKNOWN when invoice candidate is null', () => {
    const result = evaluatePayment(null, basePayment);

    expect(result.matchResult).toBe('UNKNOWN');
    expect(result.invoiceId).toBeUndefined();
    expect(result.isTerminalMatch).toBe(false);
    expect(result.requiresManualReview).toBe(true);
  });

  it('should return UNKNOWN when memo does not match invoice reference', () => {
    const result = evaluatePayment(baseInvoice, {
      ...basePayment,
      memoReceived: 'INV-OTHER99',
    });

    expect(result.matchResult).toBe('UNKNOWN');
    expect(result.invoiceId).toBeUndefined();
    expect(result.isTerminalMatch).toBe(false);
  });
});

describe('Step 66: Rule 3 — Asset Code Mismatch (WRONG_ASSET)', () => {
  it('should return WRONG_ASSET when XLM is sent for a USDC invoice', () => {
    const usdcInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      assetCode: 'USDC',
      assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    };

    const result = evaluatePayment(usdcInvoice, {
      ...basePayment,
      assetCode: 'XLM',
      assetIssuer: null,
    });

    expect(result.matchResult).toBe('WRONG_ASSET');
    expect(result.invoiceId).toBe(usdcInvoice.id);
    expect(result.isTerminalMatch).toBe(false);
    expect(result.requiresManualReview).toBe(true);
    expect(result.notes).toContain('expected "USDC", received "XLM"');
  });
});

describe('Step 67: Rule 4 — Non-Native Asset Issuer Validation (Anti-Spoofing)', () => {
  it('should return WRONG_ASSET when assetCode is USDC but issuer is spoofed or missing', () => {
    const officialIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
    const spoofedIssuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

    const usdcInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      assetCode: 'USDC',
      assetIssuer: officialIssuer,
    };

    const spoofedResult = evaluatePayment(usdcInvoice, {
      ...basePayment,
      assetCode: 'USDC',
      assetIssuer: spoofedIssuer,
    });

    expect(spoofedResult.matchResult).toBe('WRONG_ASSET');
    expect(spoofedResult.invoiceId).toBe(usdcInvoice.id);
    expect(spoofedResult.isTerminalMatch).toBe(false);
    expect(spoofedResult.requiresManualReview).toBe(true);
    expect(spoofedResult.notes).toContain('Asset issuer mismatch');

    const missingIssuerResult = evaluatePayment(usdcInvoice, {
      ...basePayment,
      assetCode: 'USDC',
      assetIssuer: null,
    });
    expect(missingIssuerResult.matchResult).toBe('WRONG_ASSET');
  });
});

describe('Step 75: Spoofed Token Issuer Rejection', () => {
  it.each([
    ['unrelated issuer', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'],
    ['issuer with altered case', 'gbbd47if6lwk7p7mdevscwr7dpuwv3ny3dtqevfl4nat4aqh3zllfla5'],
  ])('rejects a non-matching USDC issuer (%s)', (_description, receivedIssuer) => {
    const usdcInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      assetCode: 'USDC',
      assetIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    };
    const result = evaluatePayment(usdcInvoice, {
      ...basePayment,
      assetCode: 'USDC',
      assetIssuer: receivedIssuer,
    });

    expect(result.matchResult).toBe('WRONG_ASSET');
    expect(result.invoiceId).toBe(usdcInvoice.id);
    expect(result.newInvoiceStatus).toBeUndefined();
    expect(result.requiresManualReview).toBe(true);
  });
});

describe('Step 68: Rule 5 — Exact Decimal Remaining Balance Calculation', () => {
  it('should compute remaining balance and cumulative newTotalPaid with zero float drift', () => {
    const partialInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      amount: '0.3000000',
      amountPaid: '0.1000000',
      status: 'PARTIALLY_PAID',
    };

    const balances = computePaymentBalances(partialInvoice, '0.2000000');

    expect(balances.formattedRemaining).toBe('0.2000000');
    expect(balances.formattedNewTotalPaid).toBe('0.3000000');
    expect(balances.paymentDec.eq(balances.remaining)).toBe(true);
  });
});

describe('Step 69: Rule 6 — Exact Remaining Balance Match (MATCHED -> PAID)', () => {
  it('should return MATCHED and transition PENDING invoice to PAID when payment equals remaining balance', () => {
    const result = evaluatePayment(baseInvoice, basePayment);

    expect(result.matchResult).toBe('MATCHED');
    expect(result.invoiceId).toBe(baseInvoice.id);
    expect(result.newInvoiceStatus).toBe('PAID');
    expect(result.newTotalPaid).toBe('100.0000000');
    expect(result.remainingBalance).toBe('0.0000000');
    expect(result.paidDate).toEqual(basePayment.timestamp);
    expect(result.isTerminalMatch).toBe(true);
    expect(result.requiresManualReview).toBe(false);
  });

  it('should match the remaining balance after an earlier partial payment', () => {
    const partiallyPaidInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      amountPaid: '35.0000000',
      status: 'PARTIALLY_PAID',
    };
    const result = evaluatePayment(partiallyPaidInvoice, {
      ...basePayment,
      amount: '65.0000000',
    });

    expect(result.matchResult).toBe('MATCHED');
    expect(result.newInvoiceStatus).toBe('PAID');
    expect(result.newTotalPaid).toBe('100.0000000');
    expect(result.remainingBalance).toBe('0.0000000');
  });
});

describe('Step 70: Rule 7 — Partial Payment (UNDERPAID -> PARTIALLY_PAID)', () => {
  it('should return UNDERPAID and transition invoice to PARTIALLY_PAID when payment is less than remaining balance', () => {
    const result = evaluatePayment(baseInvoice, {
      ...basePayment,
      amount: '40.0000000',
    });

    expect(result.matchResult).toBe('UNDERPAID');
    expect(result.invoiceId).toBe(baseInvoice.id);
    expect(result.newInvoiceStatus).toBe('PARTIALLY_PAID');
    expect(result.newTotalPaid).toBe('40.0000000');
    expect(result.remainingBalance).toBe('60.0000000');
    expect(result.paidDate).toBeNull();
    expect(result.isTerminalMatch).toBe(false);
    expect(result.requiresManualReview).toBe(false);
  });
});

describe('Step 71: Rule 8 — Overpayment (OVERPAID -> OVERPAID)', () => {
  it('should return OVERPAID and transition invoice to OVERPAID when payment exceeds remaining balance', () => {
    const result = evaluatePayment(baseInvoice, {
      ...basePayment,
      amount: '125.0000000',
    });

    expect(result.matchResult).toBe('OVERPAID');
    expect(result.invoiceId).toBe(baseInvoice.id);
    expect(result.newInvoiceStatus).toBe('OVERPAID');
    expect(result.newTotalPaid).toBe('125.0000000');
    expect(result.remainingBalance).toBe('0.0000000');
    expect(result.paidDate).toEqual(basePayment.timestamp);
    expect(result.isTerminalMatch).toBe(true);
    expect(result.requiresManualReview).toBe(true);
    expect(result.notes).toContain('25.0000000 XLM');
  });
});

describe('Step 72: Rule 9 — Late Payment on EXPIRED Invoice', () => {
  it('should mark EXPIRED invoice as PAID on exact match while flagging requiresManualReview', () => {
    const expiredInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      status: 'EXPIRED',
    };

    const result = evaluatePayment(expiredInvoice, basePayment);

    expect(result.matchResult).toBe('MATCHED');
    expect(result.newInvoiceStatus).toBe('PAID');
    expect(result.newTotalPaid).toBe('100.0000000');
    expect(result.remainingBalance).toBe('0.0000000');
    expect(result.isTerminalMatch).toBe(true);
    expect(result.requiresManualReview).toBe(true);
    expect(result.notes).toContain('EXPIRED');
  });
});

describe('Stage 7: Remaining Pending Rules', () => {
  it('flags a payment for a CANCELLED invoice for review without changing its paid total', () => {
    const cancelledInvoice: MatcherInvoiceCandidate = {
      ...baseInvoice,
      status: 'CANCELLED',
    };
    const result = evaluatePayment(cancelledInvoice, basePayment);

    expect(result.matchResult).toBe('MATCHED');
    expect(result.invoiceId).toBe(cancelledInvoice.id);
    expect(result.newInvoiceStatus).toBe('CANCELLED');
    expect(result.newTotalPaid).toBeUndefined();
    expect(result.isTerminalMatch).toBe(true);
    expect(result.requiresManualReview).toBe(true);
    expect(result.notes).toContain('refund');
  });
});

describe('Issue #14: Stellar Path Payment Matching & Audit Visibility', () => {
  const officialUsdcIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const eurcIssuer = 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2';
  const spoofedIssuer = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

  const usdcInvoice: MatcherInvoiceCandidate = {
    ...baseInvoice,
    id: 'inv-usdc-path-1',
    reference: 'INV-USDC01',
    amount: '100.0000000',
    amountPaid: '0.0000000',
    assetCode: 'USDC',
    assetIssuer: officialUsdcIssuer,
    status: 'PENDING',
  };

  it('matches an exact path_payment_strict_receive (XLM -> USDC) and records source asset audit note', () => {
    const normalized = normalizeHorizonPayment(
      {
        type: 'path_payment_strict_receive',
        paging_token: '1000',
        transaction_hash: 'e'.repeat(64),
        transaction_successful: true,
        created_at: '2026-12-28T01:20:00Z',
        from: basePayment.senderAddress,
        to: officialUsdcIssuer,
        dest_asset_type: 'credit_alphanum4',
        dest_asset_code: 'USDC',
        dest_asset_issuer: officialUsdcIssuer,
        dest_amount: '100.0000000',
        source_asset_type: 'native',
        source_amount: '820.1234567',
      },
      { memo: 'INV-USDC01', memoType: 'text', ledger: '610100' },
    );

    const result = evaluatePayment(usdcInvoice, {
      txHash: normalized.txHash,
      operationIndex: normalized.operationIndex,
      senderAddress: normalized.senderAddress,
      amount: normalized.amount,
      assetCode: normalized.assetCode,
      assetIssuer: normalized.assetIssuer,
      memoReceived: normalized.memo,
      timestamp: normalized.timestamp,
      sourceAssetCode: normalized.sourceAssetCode,
      sourceAssetIssuer: normalized.sourceAssetIssuer,
      sourceAmount: normalized.sourceAmount,
      pathPayment: normalized.pathPayment,
    });

    expect(result.matchResult).toBe('MATCHED');
    expect(result.newInvoiceStatus).toBe('PAID');
    expect(result.newTotalPaid).toBe('100.0000000');
    expect(result.remainingBalance).toBe('0.0000000');
    expect(result.requiresManualReview).toBe(false);
    expect(result.notes).toContain('path_payment_strict_receive');
    expect(result.notes).toContain('820.1234567 XLM -> 100.0000000 USDC');
  });

  it('handles partial and overpayment path_payment_strict_send (EURC -> USDC) accurately', () => {
    const partialPayment: MatcherPaymentInput = {
      ...basePayment,
      amount: '45.5000000',
      assetCode: 'USDC',
      assetIssuer: officialUsdcIssuer,
      memoReceived: 'INV-USDC01',
      sourceAssetCode: 'EURC',
      sourceAssetIssuer: eurcIssuer,
      sourceAmount: '42.0000000',
      pathPayment: {
        operationType: 'path_payment_strict_send',
        sourceAssetCode: 'EURC',
        sourceAssetIssuer: eurcIssuer,
        sourceAmount: '42.0000000',
        destinationMin: '44.0000000',
      },
    };

    const underpaid = evaluatePayment(usdcInvoice, partialPayment);
    expect(underpaid.matchResult).toBe('UNDERPAID');
    expect(underpaid.newInvoiceStatus).toBe('PARTIALLY_PAID');
    expect(underpaid.remainingBalance).toBe('54.5000000');
    expect(underpaid.notes).toContain('path_payment_strict_send');
    expect(underpaid.notes).toContain('42.0000000 EURC -> 45.5000000 USDC');

    const overpaid = evaluatePayment(usdcInvoice, {
      ...partialPayment,
      amount: '105.0000000',
      sourceAmount: '97.0000000',
      pathPayment: {
        operationType: 'path_payment_strict_send',
        sourceAssetCode: 'EURC',
        sourceAssetIssuer: eurcIssuer,
        sourceAmount: '97.0000000',
      },
    });
    expect(overpaid.matchResult).toBe('OVERPAID');
    expect(overpaid.newInvoiceStatus).toBe('OVERPAID');
    expect(overpaid.requiresManualReview).toBe(true);
    expect(overpaid.notes).toContain('97.0000000 EURC -> 105.0000000 USDC');
  });

  it('rejects a path payment with a spoofed destination asset issuer', () => {
    const normalized = normalizeHorizonPayment(
      {
        type: 'path_payment_strict_receive',
        paging_token: '1001',
        transaction_hash: 'f'.repeat(64),
        transaction_successful: true,
        created_at: '2026-12-28T01:25:00Z',
        from: basePayment.senderAddress,
        to: officialUsdcIssuer,
        dest_asset_type: 'credit_alphanum4',
        dest_asset_code: 'USDC',
        dest_asset_issuer: spoofedIssuer,
        dest_amount: '100.0000000',
        source_asset_type: 'native',
        source_amount: '10.0000000',
      },
      { memo: 'INV-USDC01', memoType: 'text' },
    );

    const result = evaluatePayment(usdcInvoice, {
      txHash: normalized.txHash,
      operationIndex: normalized.operationIndex,
      senderAddress: normalized.senderAddress,
      amount: normalized.amount,
      assetCode: normalized.assetCode,
      assetIssuer: normalized.assetIssuer,
      memoReceived: normalized.memo,
      timestamp: normalized.timestamp,
      pathPayment: normalized.pathPayment,
    });

    expect(result.matchResult).toBe('WRONG_ASSET');
    expect(result.requiresManualReview).toBe(true);
    expect(result.notes).toContain('Asset issuer mismatch');
  });
});
