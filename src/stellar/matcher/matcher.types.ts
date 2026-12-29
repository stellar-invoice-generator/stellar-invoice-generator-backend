/**
 * @file src/stellar/matcher/matcher.types.ts
 * @summary Types and evaluation context for the pure payment matching engine.
 * 
 * Purpose:
 *   [Step 63] Defines the immutable input contract and deterministic output structure
 *   for pure payment evaluation against candidate invoices, including SEP-0023 muxed
 *   account routing with memo fallback.
 * 
 * Inputs:
 *   - Invoice candidate and incoming normalized payment details.
 * 
 * Outputs:
 *   - MatcherEvaluationResult describing match outcome, routing strategy, new invoice
 *     status, totals, manual review flags, and audit notes.
 * 
 * Interacting Modules:
 *   - Consumed by matcher.service.ts, listener.service.ts, and test/matcher.test.ts.
 */

import { InvoiceStatus, PaymentMatchResult } from '../../types/index.js';
import { PathPaymentSourceMetadata } from '../chainReader/chainReader.interface.js';

export type PaymentMatchStrategy = 'muxed_id' | 'memo';

export interface MatcherInvoiceCandidate {
  id: string;
  reference: string;
  muxedId?: string | null;
  amount: string; // 7-decimal string
  amountPaid: string; // 7-decimal string
  assetCode: string;
  assetIssuer?: string | null;
  status: InvoiceStatus;
  dueDate: Date;
}

export interface MatcherPaymentInput {
  txHash: string;
  operationIndex: number;
  senderAddress: string;
  amount: string; // 7-decimal string
  assetCode: string;
  assetIssuer?: string | null;
  memoReceived?: string | null;
  muxedIdReceived?: string | null;
  timestamp: Date;
  /** Optional source asset audit metadata when settled via a Stellar path payment. */
  sourceAssetCode?: string | null;
  sourceAssetIssuer?: string | null;
  sourceAmount?: string | null;
  pathPayment?: PathPaymentSourceMetadata;
}

export interface MatcherEvaluationResult {
  matchResult: PaymentMatchResult;
  matchedBy?: PaymentMatchStrategy;
  invoiceId?: string;
  newInvoiceStatus?: InvoiceStatus;
  newTotalPaid?: string;
  remainingBalance?: string;
  paidDate?: Date | null;
  isTerminalMatch: boolean;
  requiresManualReview: boolean;
  notes: string;
}
