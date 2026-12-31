/**
 * @file src/modules/invoices/receipt.service.ts
 * @summary Server-side PDF receipt generator for settled (PAID / OVERPAID) invoices.
 *
 * Purpose:
 *   Generates downloadable application/pdf payment receipts using PDFKit, including
 *   merchant business details, customer details, invoice reference, line items,
 *   total paid, asset code, payment timestamp, and clickable Stellar.expert TX links.
 *   Enforces strict status guards rejecting non-settled invoices with HTTP 400.
 *
 * Inputs:
 *   - merchantId, invoiceId (and optional Prisma client / Stellar network override).
 *
 * Outputs:
 *   - InvoiceReceiptResult containing PDF Buffer, filename, contentType, and reference.
 *
 * Interacting Modules:
 *   - config/prisma.ts, config/env.ts, middleware/errorHandler.middleware.ts,
 *     utils/amount.util.ts, modules/invoices/invoices.controller.ts.
 */

import PDFDocument from 'pdfkit';
import { envConfig } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import {
  BadRequestError,
  NotFoundError,
} from '../../middleware/errorHandler.middleware.js';
import { InvoiceItemDTO, InvoiceStatus } from '../../types/index.js';
import { formatStellarAmount, toDecimal } from '../../utils/amount.util.js';

export type StellarNetworkMode = 'TESTNET' | 'PUBLIC';

export const SETTLED_RECEIPT_STATUSES: ReadonlySet<InvoiceStatus> = new Set<InvoiceStatus>([
  'PAID',
  'OVERPAID',
]);

export interface InvoiceReceiptPayment {
  txHash: string;
  senderAddress: string;
  amount: string;
  assetCode: string;
  timestamp: Date;
  ledger?: string;
}

export interface InvoiceReceiptData {
  invoiceId: string;
  reference: string;
  status: InvoiceStatus;
  description: string;
  amount: string;
  amountPaid: string;
  assetCode: string;
  assetIssuer: string | null;
  createdAt: Date;
  dueDate: Date;
  paidDate: Date | null;
  merchant: {
    businessName: string;
    name?: string;
    email?: string;
    walletAddress: string;
  };
  customer: {
    name: string;
    email: string;
    phone?: string | null;
  } | null;
  items: InvoiceItemDTO[];
  payments: InvoiceReceiptPayment[];
  network?: StellarNetworkMode;
}

export interface InvoiceReceiptResult {
  buffer: Buffer;
  filename: string;
  contentType: 'application/pdf';
  reference: string;
}

interface ReceiptInvoiceRecord {
  id: string;
  merchantId: string;
  reference: string;
  amount: { toString(): string } | string | number;
  amountPaid: { toString(): string } | string | number;
  assetCode: string;
  assetIssuer: string | null;
  description: string;
  dueDate: Date;
  status: InvoiceStatus;
  createdAt: Date;
  paidDate: Date | null;
  merchant: {
    businessName: string;
    name?: string;
    email?: string;
    walletAddress: string;
  } | null;
  customer: {
    name: string;
    email: string;
    phone?: string | null;
  } | null;
  items: Array<{
    description: string;
    quantity: number;
    unitPrice: { toString(): string } | string | number;
  }>;
  payments: Array<{
    txHash: string;
    senderAddress: string;
    amount: { toString(): string } | string | number;
    assetCode: string;
    timestamp: Date;
    ledger?: bigint | string | number;
  }>;
}

/**
 * Ensures only settled (PAID or OVERPAID) invoices can generate a receipt.
 * Rejects PENDING, PARTIALLY_PAID, CANCELLED, and EXPIRED with HTTP 400.
 */
export function assertSettledInvoiceStatus(status: InvoiceStatus): void {
  if (!SETTLED_RECEIPT_STATUSES.has(status)) {
    throw new BadRequestError(
      `Cannot generate receipt for invoice with status "${status}". Only PAID or OVERPAID invoices are eligible for a receipt.`,
    );
  }
}

/**
 * Builds the Stellar.expert transaction explorer URL for a given transaction hash and network.
 */
export function buildStellarExpertTxUrl(
  txHash: string,
  network: StellarNetworkMode = 'TESTNET',
): string {
  const segment = network === 'PUBLIC' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${segment}/tx/${encodeURIComponent(txHash.trim())}`;
}

function resolveDefaultStellarNetwork(): StellarNetworkMode {
  try {
    return envConfig.STELLAR_NETWORK === 'PUBLIC' ? 'PUBLIC' : 'TESTNET';
  } catch {
    return 'TESTNET';
  }
}

function formatUtcTimestamp(date: Date | null | undefined): string {
  if (!date) return 'N/A';
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) return 'N/A';
  return parsed.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function sanitizeFilenameSegment(reference: string): string {
  const cleaned = reference.replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned : 'invoice';
}

/**
 * Renders a complete, print-ready A4 PDF receipt into a Buffer using PDFKit.
 */
export async function renderReceiptPdfBuffer(data: InvoiceReceiptData): Promise<Buffer> {
  assertSettledInvoiceStatus(data.status);

  const network: StellarNetworkMode = data.network ?? resolveDefaultStellarNetwork();
  const paymentTimestamp = data.paidDate ?? data.payments[0]?.timestamp ?? null;

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      compress: false,
      info: {
        Title: `Payment Receipt ${data.reference}`,
        Author: data.merchant.businessName,
        Subject: `Stellar Payment Receipt for Invoice ${data.reference}`,
        Creator: 'StellarInvoice Backend',
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer | Uint8Array) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err: Error) => reject(err));

    const leftX = 50;
    const contentWidth = doc.page.width - 100;

    // Header
    doc.font('Helvetica-Bold').fontSize(20).fillColor('#0f172a').text('PAYMENT RECEIPT', leftX, 50);
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor(data.status === 'OVERPAID' ? '#b45309' : '#047857')
      .text(`STATUS: ${data.status}`, leftX, 56, {
        width: contentWidth,
        align: 'right',
      });

    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#475569')
      .text(`Invoice Reference: ${data.reference}`, leftX, 78)
      .text(`Payment Timestamp: ${formatUtcTimestamp(paymentTimestamp)}`)
      .text(`Issued: ${formatUtcTimestamp(data.createdAt)}  |  Due: ${formatUtcTimestamp(data.dueDate)}`);

    doc.moveDown(0.8);
    doc
      .moveTo(leftX, doc.y)
      .lineTo(leftX + contentWidth, doc.y)
      .strokeColor('#cbd5e1')
      .lineWidth(1)
      .stroke();
    doc.moveDown(0.8);

    // Merchant & Customer Columns
    const partiesTopY = doc.y;
    const colWidth = contentWidth / 2 - 10;

    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('MERCHANT', leftX, partiesTopY, { width: colWidth });
    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(data.merchant.businessName, leftX, doc.y + 2, { width: colWidth });
    doc.font('Helvetica').fontSize(9).fillColor('#334155');
    if (data.merchant.email) {
      doc.text(data.merchant.email, leftX, doc.y + 2, { width: colWidth });
    }
    doc.text(`Wallet: ${data.merchant.walletAddress}`, leftX, doc.y + 2, { width: colWidth });
    const merchantBottomY = doc.y;

    const rightColX = leftX + colWidth + 20;
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('CUSTOMER', rightColX, partiesTopY, { width: colWidth });
    doc.font('Helvetica').fontSize(9).fillColor('#334155');
    if (data.customer) {
      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor('#0f172a')
        .text(data.customer.name, rightColX, doc.y + 2, { width: colWidth });
      doc
        .font('Helvetica')
        .fontSize(9)
        .fillColor('#334155')
        .text(data.customer.email, rightColX, doc.y + 2, { width: colWidth });
      if (data.customer.phone) {
        doc.text(data.customer.phone, rightColX, doc.y + 2, { width: colWidth });
      }
    } else {
      doc.text('Unspecified Customer', rightColX, doc.y + 2, { width: colWidth });
    }
    const customerBottomY = doc.y;

    doc.y = Math.max(merchantBottomY, customerBottomY) + 18;

    // Description
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('DESCRIPTION', leftX);
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#334155')
      .text(data.description, leftX, doc.y + 2, { width: contentWidth });

    doc.moveDown(1);

    // Line Items Table
    const tableTopY = doc.y;
    const descW = 240;
    const qtyW = 55;
    const unitW = 100;
    const totalW = contentWidth - descW - qtyW - unitW;

    doc
      .rect(leftX, tableTopY, contentWidth, 20)
      .fill('#f1f5f9');

    doc.font('Helvetica-Bold').fontSize(9).fillColor('#0f172a');
    doc.text('Item Description', leftX + 6, tableTopY + 5, { width: descW - 8 });
    doc.text('Qty', leftX + descW, tableTopY + 5, { width: qtyW, align: 'right' });
    doc.text('Unit Price', leftX + descW + qtyW, tableTopY + 5, { width: unitW, align: 'right' });
    doc.text(`Line Total (${data.assetCode})`, leftX + descW + qtyW + unitW, tableTopY + 5, {
      width: totalW - 6,
      align: 'right',
    });

    let rowY = tableTopY + 26;
    const rows: InvoiceItemDTO[] =
      data.items.length > 0
        ? data.items
        : [{ description: data.description, quantity: 1, unitPrice: data.amount }];

    doc.font('Helvetica').fontSize(9).fillColor('#1e293b');
    for (const item of rows) {
      const unitDecimal = toDecimal(item.unitPrice);
      const lineTotal = formatStellarAmount(unitDecimal.mul(item.quantity));
      const unitFormatted = formatStellarAmount(unitDecimal);

      doc.text(item.description, leftX + 6, rowY, { width: descW - 8 });
      doc.text(String(item.quantity), leftX + descW, rowY, { width: qtyW, align: 'right' });
      doc.text(unitFormatted, leftX + descW + qtyW, rowY, { width: unitW, align: 'right' });
      doc.text(lineTotal, leftX + descW + qtyW + unitW, rowY, {
        width: totalW - 6,
        align: 'right',
      });

      rowY = Math.max(rowY + 18, doc.y + 4);
      doc
        .moveTo(leftX, rowY - 3)
        .lineTo(leftX + contentWidth, rowY - 3)
        .strokeColor('#e2e8f0')
        .lineWidth(0.5)
        .stroke();
    }

    doc.y = rowY + 10;

    // Totals Summary
    const summaryLabelX = leftX + contentWidth - 220;
    const summaryValX = leftX + contentWidth - 110;

    doc.font('Helvetica').fontSize(10).fillColor('#334155');
    doc.text('Invoice Amount:', summaryLabelX, doc.y, { width: 105, align: 'right' });
    doc.text(`${data.amount} ${data.assetCode}`, summaryValX, doc.y - 12, {
      width: 110,
      align: 'right',
    });

    doc.moveDown(0.4);
    const paidRowY = doc.y;
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a');
    doc.text('Total Paid:', summaryLabelX, paidRowY, { width: 105, align: 'right' });
    doc.text(`${data.amountPaid} ${data.assetCode}`, summaryValX, paidRowY, {
      width: 110,
      align: 'right',
    });

    if (data.assetIssuer) {
      doc.moveDown(0.6);
      doc
        .font('Helvetica')
        .fontSize(8)
        .fillColor('#64748b')
        .text(`Asset Issuer: ${data.assetIssuer}`, leftX, doc.y, {
          width: contentWidth,
          align: 'right',
        });
    }

    doc.moveDown(1.2);

    // On-chain Settlement & Stellar.expert Verification Section
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('STELLAR ON-CHAIN SETTLEMENT', leftX);
    doc.moveDown(0.3);

    if (data.payments.length > 0) {
      for (const payment of data.payments) {
        const explorerUrl = buildStellarExpertTxUrl(payment.txHash, network);
        doc
          .font('Helvetica-Bold')
          .fontSize(9)
          .fillColor('#1e293b')
          .text(`Transaction Hash: ${payment.txHash}`, leftX, doc.y, { width: contentWidth });
        doc
          .font('Helvetica')
          .fontSize(8.5)
          .fillColor('#334155')
          .text(
            `Amount: ${payment.amount} ${payment.assetCode}  |  Timestamp: ${formatUtcTimestamp(payment.timestamp)}`,
            leftX,
            doc.y + 1,
            { width: contentWidth },
          )
          .text(`Sender: ${payment.senderAddress}`, leftX, doc.y + 1, { width: contentWidth });
        doc
          .font('Helvetica')
          .fontSize(8.5)
          .fillColor('#0369a1')
          .text(explorerUrl, leftX, doc.y + 1, {
            width: contentWidth,
            link: explorerUrl,
            underline: true,
          });
        doc.moveDown(0.6);
      }
    } else {
      doc
        .font('Helvetica')
        .fontSize(9)
        .fillColor('#64748b')
        .text(
          'Invoice marked settled. On-chain transaction details are not attached to this record.',
          leftX,
        );
    }

    // Footer
    doc.moveDown(1.5);
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#94a3b8')
      .text(
        `Generated by StellarInvoice (${network}) — Non-Custodial Payment Receipt`,
        leftX,
        doc.y,
        { width: contentWidth, align: 'center' },
      );

    doc.end();
  });
}

/**
 * Loads a merchant-scoped invoice, enforces settled status (PAID or OVERPAID),
 * and returns a downloadable PDF receipt buffer.
 */
export async function generateInvoiceReceipt(
  merchantId: string,
  invoiceId: string,
  client: typeof prisma = prisma,
  options?: { network?: StellarNetworkMode },
): Promise<InvoiceReceiptResult> {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required for receipt generation.');
  }
  if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.trim() === '') {
    throw new BadRequestError('Invoice ID is required for receipt generation.');
  }

  const record = (await client.invoice.findFirst({
    where: {
      id: invoiceId.trim(),
      merchantId: merchantId.trim(),
    },
    include: {
      merchant: {
        select: {
          businessName: true,
          name: true,
          email: true,
          walletAddress: true,
        },
      },
      customer: {
        select: {
          name: true,
          email: true,
          phone: true,
        },
      },
      items: true,
      payments: {
        orderBy: { timestamp: 'desc' },
      },
    },
  })) as unknown as ReceiptInvoiceRecord | null;

  if (!record || !record.merchant) {
    throw new NotFoundError('Invoice not found.');
  }

  assertSettledInvoiceStatus(record.status);

  const receiptData: InvoiceReceiptData = {
    invoiceId: record.id,
    reference: record.reference,
    status: record.status,
    description: record.description,
    amount: formatStellarAmount(record.amount.toString()),
    amountPaid: formatStellarAmount(record.amountPaid.toString()),
    assetCode: record.assetCode,
    assetIssuer: record.assetIssuer,
    createdAt: record.createdAt,
    dueDate: record.dueDate,
    paidDate: record.paidDate,
    merchant: {
      businessName: record.merchant.businessName,
      name: record.merchant.name,
      email: record.merchant.email,
      walletAddress: record.merchant.walletAddress,
    },
    customer: record.customer
      ? {
          name: record.customer.name,
          email: record.customer.email,
          phone: record.customer.phone ?? null,
        }
      : null,
    items: (record.items ?? []).map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitPrice: formatStellarAmount(item.unitPrice.toString()),
    })),
    payments: (record.payments ?? []).map((p) => ({
      txHash: p.txHash,
      senderAddress: p.senderAddress,
      amount: formatStellarAmount(p.amount.toString()),
      assetCode: p.assetCode,
      timestamp: p.timestamp,
      ...(p.ledger !== undefined ? { ledger: p.ledger.toString() } : {}),
    })),
    network: options?.network,
  };

  const buffer = await renderReceiptPdfBuffer(receiptData);
  const filename = `receipt-${sanitizeFilenameSegment(record.reference)}.pdf`;

  return {
    buffer,
    filename,
    contentType: 'application/pdf',
    reference: record.reference,
  };
}
