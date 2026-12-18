/**
 * @file src/modules/payments/payments.service.ts
 * @summary Business logic for payment auditing and manual payment-to-invoice assignment.
 * 
 * Purpose:
 *   [Step 99] Allows merchants to manually assign an unmatched payment (NO_MEMO or UNKNOWN)
 *   to one of their unpaid invoices inside an atomic Prisma transaction, validating asset code
 *   and issuer compatibility through the pure matcher engine.
 * 
 * Inputs:
 *   - Authenticated merchantId, paymentId, target invoiceId, and PrismaClient.
 * 
 * Outputs:
 *   - AssignPaymentResultDTO containing updated PaymentDTO and settled InvoiceDTO.
 * 
 * Interacting Modules:
 *   - config/prisma.ts, stellar/matcher/matcher.service.ts, utils/amount.util.ts,
 *     and middleware/errorHandler.middleware.ts.
 */

import { prisma } from '../../config/prisma.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../middleware/errorHandler.middleware.js';
import { evaluatePayment } from '../../stellar/matcher/matcher.service.js';
import {
  InvoiceDTO,
  InvoiceStatus,
  PaymentDTO,
  PaymentMatchResult,
} from '../../types/index.js';
import { formatStellarAmount } from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';

export interface AssignPaymentResultDTO {
  payment: PaymentDTO;
  invoice: InvoiceDTO;
}

interface RawPaymentRow {
  id: string;
  invoiceId: string | null;
  txHash: string;
  operationIndex: number;
  senderAddress: string;
  amount: { toString(): string } | string | number;
  assetCode: string;
  assetIssuer: string | null;
  memoReceived: string | null;
  matchResult: PaymentMatchResult;
  ledger: bigint | string | number;
  timestamp: Date;
  createdAt: Date;
}

interface RawInvoiceRow {
  id: string;
  merchantId: string;
  customerId: string | null;
  reference: string;
  amount: { toString(): string } | string | number;
  amountPaid: { toString(): string } | string | number;
  assetCode: string;
  assetIssuer: string | null;
  description: string;
  dueDate: Date;
  status: InvoiceStatus;
  paymentLink: string | null;
  createdAt: Date;
  paidDate: Date | null;
  updatedAt: Date;
}

function toPaymentDTO(row: RawPaymentRow): PaymentDTO {
  return {
    id: row.id,
    invoiceId: row.invoiceId,
    txHash: row.txHash,
    operationIndex: row.operationIndex,
    senderAddress: row.senderAddress,
    amount: formatStellarAmount(row.amount.toString()),
    assetCode: row.assetCode,
    assetIssuer: row.assetIssuer,
    memoReceived: row.memoReceived,
    matchResult: row.matchResult,
    ledger: row.ledger.toString(),
    timestamp: row.timestamp,
    createdAt: row.createdAt,
  };
}

function toInvoiceDTO(row: RawInvoiceRow): InvoiceDTO {
  return {
    id: row.id,
    merchantId: row.merchantId,
    customerId: row.customerId,
    reference: row.reference,
    amount: formatStellarAmount(row.amount.toString()),
    amountPaid: formatStellarAmount(row.amountPaid.toString()),
    assetCode: row.assetCode,
    assetIssuer: row.assetIssuer,
    description: row.description,
    dueDate: row.dueDate,
    status: row.status,
    paymentLink: row.paymentLink,
    createdAt: row.createdAt,
    paidDate: row.paidDate,
    updatedAt: row.updatedAt,
  };
}

/**
 * Step 99: Manually assigns an unmatched payment (NO_MEMO or UNKNOWN) to a target
 * merchant invoice inside an atomic transaction.
 */
export async function assignPaymentToInvoice(
  merchantId: string,
  paymentId: string,
  targetInvoiceId: string,
  client: typeof prisma = prisma,
): Promise<AssignPaymentResultDTO> {
  if (!merchantId || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required.');
  }
  if (!paymentId || paymentId.trim() === '') {
    throw new BadRequestError('Payment ID is required.');
  }
  if (!targetInvoiceId || targetInvoiceId.trim() === '') {
    throw new BadRequestError('Target invoice ID is required.');
  }

  const scopedMerchantId = merchantId.trim();
  const scopedPaymentId = paymentId.trim();
  const scopedInvoiceId = targetInvoiceId.trim();

  return client.$transaction(async (tx) => {
    const payment = (await tx.payment.findUnique({
      where: { id: scopedPaymentId },
    })) as unknown as RawPaymentRow | null;

    if (!payment) {
      throw new NotFoundError('Payment record not found.');
    }

    if (payment.invoiceId !== null) {
      throw new ConflictError('Payment is already assigned to an invoice.');
    }

    const invoice = (await tx.invoice.findFirst({
      where: {
        id: scopedInvoiceId,
        merchantId: scopedMerchantId,
      },
    })) as unknown as RawInvoiceRow | null;

    if (!invoice) {
      throw new NotFoundError('Target invoice not found for this merchant.');
    }

    if (
      invoice.status === 'PAID' ||
      invoice.status === 'OVERPAID' ||
      invoice.status === 'CANCELLED'
    ) {
      throw new ConflictError(
        `Cannot assign payment to invoice in "${invoice.status}" status.`,
      );
    }

    // Evaluate using pure matcher by supplying invoice.reference as effective memo
    const evaluation = evaluatePayment(
      {
        id: invoice.id,
        reference: invoice.reference,
        amount: formatStellarAmount(invoice.amount.toString()),
        amountPaid: formatStellarAmount(invoice.amountPaid.toString()),
        assetCode: invoice.assetCode,
        assetIssuer: invoice.assetIssuer,
        status: invoice.status,
        dueDate: invoice.dueDate,
      },
      {
        txHash: payment.txHash,
        operationIndex: payment.operationIndex,
        senderAddress: payment.senderAddress,
        amount: formatStellarAmount(payment.amount.toString()),
        assetCode: payment.assetCode,
        assetIssuer: payment.assetIssuer,
        memoReceived: invoice.reference,
        timestamp: payment.timestamp,
      },
    );

    if (evaluation.matchResult === 'WRONG_ASSET') {
      throw new BadRequestError(evaluation.notes);
    }

    const updatedPayment = (await tx.payment.update({
      where: { id: scopedPaymentId },
      data: {
        invoiceId: invoice.id,
        matchResult: evaluation.matchResult,
      },
    })) as unknown as RawPaymentRow;

    const updatedInvoice = (await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        amountPaid: evaluation.newTotalPaid ?? formatStellarAmount(invoice.amountPaid.toString()),
        status: evaluation.newInvoiceStatus ?? invoice.status,
        ...(evaluation.paidDate ? { paidDate: evaluation.paidDate } : {}),
      },
    })) as unknown as RawInvoiceRow;

    logger.info(
      {
        merchantId: scopedMerchantId,
        paymentId: scopedPaymentId,
        invoiceId: invoice.id,
        matchResult: evaluation.matchResult,
        newInvoiceStatus: updatedInvoice.status,
      },
      'Unmatched payment manually assigned to invoice',
    );

    return {
      payment: toPaymentDTO(updatedPayment),
      invoice: toInvoiceDTO(updatedInvoice),
    };
  });
}
