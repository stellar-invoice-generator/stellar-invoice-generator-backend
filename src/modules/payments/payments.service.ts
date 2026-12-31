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

export interface PaymentCsvExportFilter {
  from?: string | Date;
  to?: string | Date;
  assetCode?: string;
  matchResult?: PaymentMatchResult;
}

export const PAYMENTS_CSV_HEADERS = [
  'id',
  'invoice_reference',
  'tx_hash',
  'operation_index',
  'sender_address',
  'amount',
  'asset_code',
  'match_result',
  'created_at',
] as const;

interface RawExportablePaymentRow extends RawPaymentRow {
  invoice: {
    reference: string;
    merchantId?: string;
  } | null;
}

const FORMULA_TRIGGER_PATTERN = /^[\t\r\n ]*[=+\-@]|^[\t\r]/;

/**
 * Escapes a single CSV field according to RFC-4180 and neutralizes spreadsheet
 * formula injection (=, +, -, @, leading tab/CR) by prefixing a single quote.
 */
export function escapeCsvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }

  let text = String(value);

  if (FORMULA_TRIGGER_PATTERN.test(text)) {
    text = `'${text}`;
  }

  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }

  return text;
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

/**
 * Exports a merchant's payment history as RFC-4180 CSV for accounting and tax reconciliation.
 * Enforces strict tenant isolation so Merchant A can never export Merchant B's payments.
 */
export async function exportPaymentsCsv(
  merchantId: string,
  filter: PaymentCsvExportFilter = {},
  client: typeof prisma = prisma,
): Promise<string> {
  if (!merchantId || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required.');
  }

  const scopedMerchantId = merchantId.trim();

  const fromDate = filter.from ? new Date(filter.from) : undefined;
  const toDate = filter.to ? new Date(filter.to) : undefined;

  if (fromDate && Number.isNaN(fromDate.getTime())) {
    throw new BadRequestError('Invalid "from" date filter.');
  }
  if (toDate && Number.isNaN(toDate.getTime())) {
    throw new BadRequestError('Invalid "to" date filter.');
  }
  if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
    throw new BadRequestError('"from" date must be earlier than or equal to "to" date.');
  }

  const createdAtFilter: { gte?: Date; lte?: Date } = {};
  if (fromDate) {
    createdAtFilter.gte = fromDate;
  }
  if (toDate) {
    createdAtFilter.lte = toDate;
  }

  const where: Record<string, unknown> = {
    invoice: {
      merchantId: scopedMerchantId,
    },
  };

  if (filter.assetCode && filter.assetCode.trim() !== '') {
    where.assetCode = filter.assetCode.trim().toUpperCase();
  }
  if (filter.matchResult) {
    where.matchResult = filter.matchResult;
  }
  if (Object.keys(createdAtFilter).length > 0) {
    where.createdAt = createdAtFilter;
  }

  const rows = (await client.payment.findMany({
    where,
    include: {
      invoice: {
        select: {
          reference: true,
          merchantId: true,
        },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  })) as unknown as RawExportablePaymentRow[];

  const headerLine = PAYMENTS_CSV_HEADERS.join(',');
  const dataLines: string[] = [];

  for (const row of rows) {
    // Defense-in-depth tenant isolation check
    if (
      !row.invoice ||
      (row.invoice.merchantId !== undefined && row.invoice.merchantId !== scopedMerchantId)
    ) {
      continue;
    }

    const createdAtIso =
      row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);

    const fields = [
      row.id,
      row.invoice.reference,
      row.txHash,
      row.operationIndex,
      row.senderAddress,
      formatStellarAmount(row.amount.toString()),
      row.assetCode,
      row.matchResult,
      createdAtIso,
    ];

    dataLines.push(fields.map((field) => escapeCsvField(field)).join(','));
  }

  logger.info(
    {
      merchantId: scopedMerchantId,
      rowCount: dataLines.length,
    },
    'Exported merchant payment history to CSV',
  );

  return [headerLine, ...dataLines].join('\r\n') + '\r\n';
}
