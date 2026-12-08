/**
 * @file src/stellar/matcher/matcher.service.ts
 * @summary Pure payment evaluation and state transition matching engine.
 * 
 * Purpose:
 *   Evaluates incoming Stellar payments against candidate invoices as a deterministic,
 *   side-effect-free pure function using Decimal.js precision.
 * 
 * Inputs:
 *   - Candidate invoice (or null) and incoming MatcherPaymentInput.
 * 
 * Outputs:
 *   - MatcherEvaluationResult (matchResult, newInvoiceStatus, newTotalPaid, review flags, notes).
 * 
 * Interacting Modules:
 *   - Consumes amount.util.ts for zero-drift Decimal math.
 *   - Consumed by stellar/listener/listener.service.ts and stellar/reconciler/reconciler.service.ts.
 *   - Tested by test/matcher.test.ts.
 */

import {
  MatcherEvaluationResult,
  MatcherInvoiceCandidate,
  MatcherPaymentInput,
} from './matcher.types.js';
import {
  addAmounts,
  calculateRemainingBalance,
  formatStellarAmount,
  isEqualAmount,
  isLessThan,
  toDecimal,
} from '../../utils/amount.util.js';

/**
 * Rule 5 (Step 68): Computes exact remaining balance and cumulative total paid
 * using 7-decimal Decimal.js precision (zero IEEE 754 float drift).
 */
export function computePaymentBalances(
  invoice: Pick<MatcherInvoiceCandidate, 'amount' | 'amountPaid'>,
  paymentAmount: string,
) {
  const remaining = calculateRemainingBalance(invoice.amount, invoice.amountPaid);
  const newTotalPaid = addAmounts(invoice.amountPaid, paymentAmount);
  const paymentDec = toDecimal(paymentAmount);

  return {
    remaining,
    newTotalPaid,
    paymentDec,
    formattedRemaining: formatStellarAmount(remaining.gt(0) ? remaining : '0'),
    formattedNewTotalPaid: formatStellarAmount(newTotalPaid),
  };
}

/**
 * Pure payment evaluation engine.
 * Evaluates incoming payment against a candidate invoice without side effects.
 */
export function evaluatePayment(
  invoice: MatcherInvoiceCandidate | null,
  payment: MatcherPaymentInput,
): MatcherEvaluationResult {
  // Rule 1 (Step 64): Missing or empty memo yields NO_MEMO
  const normalizedMemo = payment.memoReceived?.trim() ?? '';
  if (normalizedMemo === '') {
    return {
      matchResult: 'NO_MEMO',
      isTerminalMatch: false,
      requiresManualReview: true,
      notes: 'Payment received without a transaction memo; cannot auto-match to an invoice.',
    };
  }

  // Rule 2 (Step 65): No matching invoice or memo mismatch yields UNKNOWN
  if (!invoice || normalizedMemo.toUpperCase() !== invoice.reference.trim().toUpperCase()) {
    return {
      matchResult: 'UNKNOWN',
      isTerminalMatch: false,
      requiresManualReview: true,
      notes: `Memo "${normalizedMemo}" does not match any known invoice reference.`,
    };
  }

  // Rule 3 (Step 66): Asset code mismatch yields WRONG_ASSET
  const paymentAssetCode = payment.assetCode.trim().toUpperCase();
  const invoiceAssetCode = invoice.assetCode.trim().toUpperCase();
  if (paymentAssetCode !== invoiceAssetCode) {
    return {
      matchResult: 'WRONG_ASSET',
      invoiceId: invoice.id,
      isTerminalMatch: false,
      requiresManualReview: true,
      notes: `Asset code mismatch: expected "${invoiceAssetCode}", received "${paymentAssetCode}".`,
    };
  }

  // Rule 4 (Step 67): Non-native asset issuer must match strictly to reject spoofed tokens
  const isNativeAsset = invoiceAssetCode === 'XLM' || invoiceAssetCode === 'NATIVE';
  if (!isNativeAsset) {
    const expectedIssuer = invoice.assetIssuer?.trim() ?? '';
    const receivedIssuer = payment.assetIssuer?.trim() ?? '';
    if (!expectedIssuer || receivedIssuer !== expectedIssuer) {
      return {
        matchResult: 'WRONG_ASSET',
        invoiceId: invoice.id,
        isTerminalMatch: false,
        requiresManualReview: true,
        notes: `Asset issuer mismatch for ${invoiceAssetCode}: expected "${expectedIssuer}", received "${receivedIssuer || 'none'}".`,
      };
    }
  }

  // Rule 5 (Step 68): Compute exact Decimal remaining balance and cumulative paid amount
  const balances = computePaymentBalances(invoice, payment.amount);
  const { remaining, paymentDec, formattedNewTotalPaid } = balances;
  // Rule 10 (Step 73): Payments for cancelled invoices are linked for review,
  // but never settle or mutate the cancelled invoice automatically.
  if (invoice.status === 'CANCELLED') {
    return {
      matchResult: 'MATCHED',
      invoiceId: invoice.id,
      newInvoiceStatus: 'CANCELLED',
      isTerminalMatch: true,
      requiresManualReview: true,
      notes: `Payment received for CANCELLED invoice ${invoice.reference}; merchant review is required to decide whether to refund it.`,
    };
  }

  const isExpiredInvoice = invoice.status === 'EXPIRED';
  const expiredNotePrefix = isExpiredInvoice
    ? 'Late payment received on EXPIRED invoice (flagged for merchant review): '
    : '';

  // Rule 6 (Step 69) & Rule 9 (Step 72): Exact remaining balance match -> MATCHED & PAID
  if (isEqualAmount(paymentDec, remaining)) {
    return {
      matchResult: 'MATCHED',
      invoiceId: invoice.id,
      newInvoiceStatus: 'PAID',
      newTotalPaid: formattedNewTotalPaid,
      remainingBalance: '0.0000000',
      paidDate: payment.timestamp,
      isTerminalMatch: true,
      requiresManualReview: isExpiredInvoice,
      notes: `${expiredNotePrefix}Exact payment matched invoice ${invoice.reference}; marked PAID.`,
    };
  }

  // Rule 7 (Step 70) & Rule 9 (Step 72): Partial payment < remaining -> UNDERPAID & PARTIALLY_PAID
  if (isLessThan(paymentDec, remaining)) {
    const newRemaining = formatStellarAmount(remaining.minus(paymentDec));
    return {
      matchResult: 'UNDERPAID',
      invoiceId: invoice.id,
      newInvoiceStatus: 'PARTIALLY_PAID',
      newTotalPaid: formattedNewTotalPaid,
      remainingBalance: newRemaining,
      paidDate: null,
      isTerminalMatch: false,
      requiresManualReview: isExpiredInvoice,
      notes: `${expiredNotePrefix}Partial payment credited to ${invoice.reference}; ${newRemaining} ${invoiceAssetCode} remaining.`,
    };
  }

  // Rule 8 (Step 71) & Rule 9 (Step 72): Overpayment > remaining -> OVERPAID & OVERPAID
  const excessAmount = formatStellarAmount(paymentDec.minus(remaining));
  return {
    matchResult: 'OVERPAID',
    invoiceId: invoice.id,
    newInvoiceStatus: 'OVERPAID',
    newTotalPaid: formattedNewTotalPaid,
    remainingBalance: '0.0000000',
    paidDate: payment.timestamp,
    isTerminalMatch: true,
    requiresManualReview: true,
    notes: `${expiredNotePrefix}Overpayment on ${invoice.reference}: exceeded remaining balance by ${excessAmount} ${invoiceAssetCode}.`,
  };
}
