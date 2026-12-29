/**
 * @file src/stellar/matcher/matcher.service.ts
 * @summary Pure payment evaluation and state transition matching engine.
 * 
 * Purpose:
 *   Evaluates incoming Stellar payments against candidate invoices as a deterministic,
 *   side-effect-free pure function using Decimal.js precision.
 *   Supports SEP-0023 muxed account routing (matching by muxed ID first) with automatic
 *   fallback to transaction memo reference matching.
 * 
 * Inputs:
 *   - Candidate invoice (or null) and incoming MatcherPaymentInput.
 * 
 * Outputs:
 *   - MatcherEvaluationResult (matchResult, matchedBy, newInvoiceStatus, newTotalPaid, review flags, notes).
 * 
 * Interacting Modules:
 *   - Consumes amount.util.ts for zero-drift Decimal math.
 *   - Consumes muxedAccount.util.ts for deterministic muxed ID normalization/derivation.
 *   - Consumed by stellar/listener/listener.service.ts and stellar/reconciler/reconciler.service.ts.
 *   - Tested by test/matcher.test.ts and test/muxedAccount.test.ts.
 */

import {
  MatcherEvaluationResult,
  MatcherInvoiceCandidate,
  MatcherPaymentInput,
  PaymentMatchStrategy,
} from './matcher.types.js';
import {
  addAmounts,
  calculateRemainingBalance,
  formatStellarAmount,
  isEqualAmount,
  isLessThan,
  toDecimal,
} from '../../utils/amount.util.js';
import {
  deriveMuxedIdFromReference,
  isValidMuxedId,
  normalizeMuxedId,
} from '../../utils/muxedAccount.util.js';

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
 * Builds a concise audit suffix when the payment originated from a Stellar path payment
 * (e.g. customer paid XLM and merchant settled in USDC). Returns empty string for regular payments.
 */
function formatPathPaymentAuditSuffix(payment: MatcherPaymentInput): string {
  const sourceCode = (
    payment.pathPayment?.sourceAssetCode ??
    payment.sourceAssetCode ??
    ''
  )
    .trim()
    .toUpperCase();
  const sourceAmount = payment.pathPayment?.sourceAmount ?? payment.sourceAmount ?? null;
  const opType = payment.pathPayment?.operationType;

  if (!sourceCode && !opType) {
    return '';
  }

  const destCode = payment.assetCode.trim().toUpperCase();
  const sourceSummary = sourceCode
    ? sourceAmount
      ? `${sourceAmount} ${sourceCode}`
      : sourceCode
    : 'source asset';
  const opLabel = opType ?? 'path_payment';

  return ` [via ${opLabel}: ${sourceSummary} -> ${payment.amount} ${destCode}]`;
}

/**
 * Resolves the expected 64-bit muxed ID for a candidate invoice:
 * prefers an explicit `invoice.muxedId`, falling back to deterministic derivation from `invoice.reference`.
 */
function resolveExpectedInvoiceMuxedId(invoice: MatcherInvoiceCandidate): string | null {
  if (invoice.muxedId !== undefined && invoice.muxedId !== null && invoice.muxedId.trim() !== '') {
    return isValidMuxedId(invoice.muxedId) ? normalizeMuxedId(invoice.muxedId) : null;
  }
  const ref = invoice.reference?.trim() ?? '';
  return ref !== '' ? deriveMuxedIdFromReference(ref) : null;
}

/**
 * Pure payment evaluation engine.
 * Evaluates incoming payment against a candidate invoice without side effects.
 *
 * Routing priority:
 * 1. SEP-0023 muxed ID (`payment.muxedIdReceived`) matched against the invoice's muxed ID.
 *    Allows omitted memos or arbitrary customer notes in the transaction memo.
 * 2. Fallback to transaction memo (`payment.memoReceived`) matched case-insensitively
 *    against `invoice.reference`.
 */
export function evaluatePayment(
  invoice: MatcherInvoiceCandidate | null,
  payment: MatcherPaymentInput,
): MatcherEvaluationResult {
  const pathAuditSuffix = formatPathPaymentAuditSuffix(payment);
  const rawMuxedId = payment.muxedIdReceived?.trim() ?? '';
  const normalizedMuxedId = rawMuxedId !== '' && isValidMuxedId(rawMuxedId)
    ? normalizeMuxedId(rawMuxedId)
    : '';
  const normalizedMemo = payment.memoReceived?.trim() ?? '';

  // Rule 1 (Step 64): Missing both muxed routing ID and memo yields NO_MEMO
  if (normalizedMuxedId === '' && normalizedMemo === '') {
    return {
      matchResult: 'NO_MEMO',
      isTerminalMatch: false,
      requiresManualReview: true,
      notes: 'Payment received without a transaction memo; cannot auto-match to an invoice.',
    };
  }

  // Rule 2 (Step 65): Route by muxed ID first, falling back to memo reference
  let matchedBy: PaymentMatchStrategy | undefined;

  if (invoice && normalizedMuxedId !== '') {
    const expectedMuxedId = resolveExpectedInvoiceMuxedId(invoice);
    if (expectedMuxedId !== null && expectedMuxedId === normalizedMuxedId) {
      matchedBy = 'muxed_id';
    }
  }

  if (!matchedBy && invoice && normalizedMemo !== '') {
    if (normalizedMemo.toUpperCase() === invoice.reference.trim().toUpperCase()) {
      matchedBy = 'memo';
    }
  }

  if (!invoice || !matchedBy) {
    const note =
      normalizedMuxedId !== '' && normalizedMemo === ''
        ? `Muxed ID "${normalizedMuxedId}" does not match any known invoice.`
        : normalizedMuxedId !== ''
          ? `Muxed ID "${normalizedMuxedId}" and memo "${normalizedMemo}" do not match any known invoice reference.`
          : `Memo "${normalizedMemo}" does not match any known invoice reference.`;

    return {
      matchResult: 'UNKNOWN',
      isTerminalMatch: false,
      requiresManualReview: true,
      notes: note,
    };
  }

  // Rule 3 (Step 66): Asset code mismatch yields WRONG_ASSET
  const paymentAssetCode = payment.assetCode.trim().toUpperCase();
  const invoiceAssetCode = invoice.assetCode.trim().toUpperCase();
  if (paymentAssetCode !== invoiceAssetCode) {
    return {
      matchResult: 'WRONG_ASSET',
      matchedBy,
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
        matchedBy,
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
      matchedBy,
      invoiceId: invoice.id,
      newInvoiceStatus: 'CANCELLED',
      isTerminalMatch: true,
      requiresManualReview: true,
      notes: `Payment received for CANCELLED invoice ${invoice.reference}; merchant review is required to decide whether to refund it.${pathAuditSuffix}`,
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
      matchedBy,
      invoiceId: invoice.id,
      newInvoiceStatus: 'PAID',
      newTotalPaid: formattedNewTotalPaid,
      remainingBalance: '0.0000000',
      paidDate: payment.timestamp,
      isTerminalMatch: true,
      requiresManualReview: isExpiredInvoice,
      notes: `${expiredNotePrefix}Exact payment matched invoice ${invoice.reference}; marked PAID.${pathAuditSuffix}`,
    };
  }

  // Rule 7 (Step 70) & Rule 9 (Step 72): Partial payment < remaining -> UNDERPAID & PARTIALLY_PAID
  if (isLessThan(paymentDec, remaining)) {
    const newRemaining = formatStellarAmount(remaining.minus(paymentDec));
    return {
      matchResult: 'UNDERPAID',
      matchedBy,
      invoiceId: invoice.id,
      newInvoiceStatus: 'PARTIALLY_PAID',
      newTotalPaid: formattedNewTotalPaid,
      remainingBalance: newRemaining,
      paidDate: null,
      isTerminalMatch: false,
      requiresManualReview: isExpiredInvoice,
      notes: `${expiredNotePrefix}Partial payment credited to ${invoice.reference}; ${newRemaining} ${invoiceAssetCode} remaining.${pathAuditSuffix}`,
    };
  }

  // Rule 8 (Step 71) & Rule 9 (Step 72): Overpayment > remaining -> OVERPAID & OVERPAID
  const excessAmount = formatStellarAmount(paymentDec.minus(remaining));
  return {
    matchResult: 'OVERPAID',
    matchedBy,
    invoiceId: invoice.id,
    newInvoiceStatus: 'OVERPAID',
    newTotalPaid: formattedNewTotalPaid,
    remainingBalance: '0.0000000',
    paidDate: payment.timestamp,
    isTerminalMatch: true,
    requiresManualReview: true,
    notes: `${expiredNotePrefix}Overpayment on ${invoice.reference}: exceeded remaining balance by ${excessAmount} ${invoiceAssetCode}.${pathAuditSuffix}`,
  };
}
