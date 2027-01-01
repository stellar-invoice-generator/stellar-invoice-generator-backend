/**
 * @file src/modules/invoices/invoices.service.ts
 * @summary Business logic for invoice generation, lifecycle transitions, and SEP-7 payment URI creation.
 * 
 * Purpose:
 *   - [Step 52] Generates collision-resistant short references (<= 28 bytes) with retry loop.
 *   - [Step 53] Creates invoices in PENDING status with exact Decimal(20, 7) amounts and line items.
 *   - [Step 54] Automatically builds and attaches SEP-7 paymentLink on creation.
 *   - [Step 55] Implements getInvoiceById(merchantId, invoiceId) with strict tenant scoping.
 *   - [Step 56] Implements listInvoices(merchantId, filter) with status filtering and pagination.
 *   - [Step 57] Implements cancelInvoice(merchantId, invoiceId) restricted to PENDING invoices.
 *   - [Step 58] Implements getPublicInvoiceByReference(reference) returning sanitized public checkout DTOs.
 * 
 * Inputs:
 *   - CreateInvoiceDTO, merchantId, invoiceId, status filters, reference string.
 * 
 * Outputs:
 *   - InvoiceDTO, PaginatedResult<InvoiceDTO>, PublicInvoiceDTO.
 * 
 * Interacting Modules:
 *   - utils/reference.util.ts, utils/amount.util.ts, stellar/paymentUri/paymentUri.service.ts.
 *   - config/prisma.ts, src/schemas/index.ts, middleware/errorHandler.middleware.ts.
 */

import { prisma } from '../../config/prisma.js';
import { formatZodValidationErrors } from '../../middleware/validate.middleware.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../middleware/errorHandler.middleware.js';
import {
  CreateInvoiceSchema,
  ListInvoicesQuerySchema,
  resolveDateQueryBoundary,
} from '../../schemas/index.js';
import { buildPaymentUri } from '../../stellar/paymentUri/paymentUri.service.js';
import {
  CreateInvoiceDTO,
  InvoiceDTO,
  InvoiceItemDTO,
  InvoiceListResult,
  InvoiceStatus,
  PublicInvoiceDTO,
} from '../../types/index.js';
import {
  calculateRemainingBalance,
  formatStellarAmount,
  toDecimal,
} from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';
import {
  generateInvoiceReference,
  ReferenceOptions,
} from '../../utils/reference.util.js';

export const MAX_REFERENCE_ATTEMPTS = 5;

export interface ListInvoicesFilter {
  status?: InvoiceStatus;
  assetCode?: string;
  search?: string;
  from?: string | Date;
  to?: string | Date;
  page?: number;
  limit?: number;
}

interface InvoiceRecord {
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
  items?: Array<{
    description: string;
    quantity: number;
    unitPrice: { toString(): string } | string | number;
  }>;
  merchant?: {
    businessName: string;
    walletAddress: string;
  };
}

function assertMerchantId(merchantId: string): string {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required for invoice operations.');
  }
  return merchantId.trim();
}

function toInvoiceItemsDTO(
  items?: InvoiceRecord['items'],
): InvoiceItemDTO[] | undefined {
  if (!items) return undefined;
  return items.map((item) => ({
    description: item.description,
    quantity: item.quantity,
    unitPrice: formatStellarAmount(item.unitPrice.toString()),
  }));
}

function toInvoiceDTO(record: InvoiceRecord): InvoiceDTO {
  return {
    id: record.id,
    merchantId: record.merchantId,
    customerId: record.customerId,
    reference: record.reference,
    amount: formatStellarAmount(record.amount.toString()),
    amountPaid: formatStellarAmount(record.amountPaid.toString()),
    assetCode: record.assetCode,
    assetIssuer: record.assetIssuer,
    description: record.description,
    dueDate: record.dueDate,
    status: record.status,
    paymentLink: record.paymentLink,
    createdAt: record.createdAt,
    paidDate: record.paidDate,
    updatedAt: record.updatedAt,
    ...(record.items ? { items: toInvoiceItemsDTO(record.items) } : {}),
  };
}

/**
 * Step 52: Generates a unique invoice reference with collision detection and retry loop.
 */
export async function generateUniqueReference(
  client: typeof prisma = prisma,
  options?: ReferenceOptions & { maxAttempts?: number },
): Promise<string> {
  const maxAttempts = options?.maxAttempts ?? MAX_REFERENCE_ATTEMPTS;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const candidate = generateInvoiceReference(options);
    const existing = await client.invoice.findUnique({
      where: { reference: candidate },
      select: { id: true },
    });

    if (!existing) {
      return candidate;
    }

    logger.warn(
      { candidate, attempt, maxAttempts },
      'Invoice reference collision detected; retrying',
    );
  }

  throw new Error(
    `Failed to generate a unique invoice reference after ${maxAttempts} attempts.`,
  );
}

/**
 * Step 53 & 54: Creates an invoice in PENDING status with line items and SEP-7 paymentLink.
 */
export async function createInvoice(
  merchantId: string,
  dto: CreateInvoiceDTO,
  client: typeof prisma = prisma,
): Promise<InvoiceDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);

  const parsed = CreateInvoiceSchema.safeParse(dto);
  if (!parsed.success) {
    throw new BadRequestError(
      'Invalid invoice payload',
      formatZodValidationErrors(parsed.error),
    );
  }

  const merchant = await client.merchant.findUnique({
    where: { id: scopedMerchantId },
  });
  if (!merchant) {
    throw new NotFoundError('Owning merchant profile not found.');
  }

  if (parsed.data.customerId) {
    const customer = await client.customer.findFirst({
      where: {
        id: parsed.data.customerId,
        merchantId: scopedMerchantId,
      },
    });
    if (!customer) {
      throw new NotFoundError('Customer not found for this merchant.');
    }
  }

  const isNative =
    parsed.data.assetCode === 'XLM' || parsed.data.assetCode === 'NATIVE';
  const normalizedAssetIssuer = isNative
    ? null
    : (parsed.data.assetIssuer ?? null);
  const formattedAmount = formatStellarAmount(toDecimal(parsed.data.amount));
  const reference = await generateUniqueReference(client);

  // Step 54: Generate SEP-7 paymentLink automatically using merchant's receiving wallet
  const paymentLink = buildPaymentUri({
    destination: merchant.walletAddress,
    amount: formattedAmount,
    memo: reference,
    assetCode: parsed.data.assetCode,
    assetIssuer: normalizedAssetIssuer,
    msg: parsed.data.description,
  });

  const formattedItems = parsed.data.items?.map((item) => ({
    description: item.description,
    quantity: item.quantity,
    unitPrice: formatStellarAmount(toDecimal(item.unitPrice)),
  }));

  const created = await client.invoice.create({
    data: {
      merchantId: scopedMerchantId,
      customerId: parsed.data.customerId ?? null,
      reference,
      amount: formattedAmount,
      amountPaid: '0.0000000',
      assetCode: parsed.data.assetCode,
      assetIssuer: normalizedAssetIssuer,
      description: parsed.data.description,
      dueDate: new Date(parsed.data.dueDate),
      status: 'PENDING',
      paymentLink,
      ...(formattedItems && formattedItems.length > 0
        ? { items: { create: formattedItems } }
        : {}),
    },
    include: { items: true },
  });

  logger.info(
    {
      merchantId: scopedMerchantId,
      invoiceId: created.id,
      reference: created.reference,
      assetCode: created.assetCode,
    },
    'Invoice created in PENDING status',
  );

  return toInvoiceDTO(created as unknown as InvoiceRecord);
}

/**
 * Step 55: Retrieves an invoice by ID strictly scoped to the owning merchantId.
 */
export async function getInvoiceById(
  merchantId: string,
  invoiceId: string,
  client: typeof prisma = prisma,
): Promise<InvoiceDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);

  if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.trim() === '') {
    throw new BadRequestError('Invoice ID is required.');
  }

  const invoice = await client.invoice.findFirst({
    where: {
      id: invoiceId.trim(),
      merchantId: scopedMerchantId,
    },
    include: { items: true },
  });

  if (!invoice) {
    throw new NotFoundError('Invoice not found.');
  }

  return toInvoiceDTO(invoice as unknown as InvoiceRecord);
}

/**
 * Step 56: Lists invoices for a merchant with optional status, assetCode, search,
 * date-range (`from`/`to`), and pagination filters.
 */
export async function listInvoices(
  merchantId: string,
  filter: ListInvoicesFilter = {},
  client: typeof prisma = prisma,
): Promise<InvoiceListResult> {
  const scopedMerchantId = assertMerchantId(merchantId);

  const parsedFilter = ListInvoicesQuerySchema.safeParse(filter);
  if (!parsedFilter.success) {
    throw new BadRequestError(
      'Invalid invoice filter parameters',
      formatZodValidationErrors(parsedFilter.error),
    );
  }

  const { page, limit, status, assetCode, search, from, to } = parsedFilter.data;
  const skip = (page - 1) * limit;

  const fromDate = from !== undefined ? resolveDateQueryBoundary(from, 'start') : null;
  const toDate = to !== undefined ? resolveDateQueryBoundary(to, 'end') : null;

  const where = {
    merchantId: scopedMerchantId,
    ...(status ? { status } : {}),
    ...(assetCode ? { assetCode } : {}),
    ...(fromDate || toDate
      ? {
          createdAt: {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          },
        }
      : {}),
    ...(search
      ? {
          OR: [
            { reference: { contains: search, mode: 'insensitive' as const } },
            { description: { contains: search, mode: 'insensitive' as const } },
          ],
        }
      : {}),
  };

  const [records, total] = await Promise.all([
    client.invoice.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    }),
    client.invoice.count({ where }),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  const data = (records as unknown as InvoiceRecord[]).map(toInvoiceDTO);

  return {
    data,
    items: data,
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

/**
 * Step 57: Cancels an invoice strictly scoped to merchantId.
 * Only invoices in PENDING status can be cancelled.
 */
export async function cancelInvoice(
  merchantId: string,
  invoiceId: string,
  client: typeof prisma = prisma,
): Promise<InvoiceDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);

  if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.trim() === '') {
    throw new BadRequestError('Invoice ID is required.');
  }

  const scopedInvoiceId = invoiceId.trim();
  const existing = await client.invoice.findFirst({
    where: {
      id: scopedInvoiceId,
      merchantId: scopedMerchantId,
    },
    include: { items: true },
  });

  if (!existing) {
    throw new NotFoundError('Invoice not found.');
  }

  if (existing.status !== 'PENDING') {
    throw new ConflictError(
      `Cannot cancel invoice with status "${existing.status}". Only PENDING invoices can be cancelled.`,
    );
  }

  const updated = await client.invoice.update({
    where: { id: scopedInvoiceId },
    data: { status: 'CANCELLED' },
    include: { items: true },
  });

  logger.info(
    { merchantId: scopedMerchantId, invoiceId: scopedInvoiceId },
    'Invoice cancelled',
  );

  return toInvoiceDTO(updated as unknown as InvoiceRecord);
}

/**
 * Step 58: Retrieves sanitized public invoice checkout details by reference code.
 * Explicitly strips internal merchant/customer IDs, merchant emails, and PII.
 */
export async function getPublicInvoiceByReference(
  reference: string,
  client: typeof prisma = prisma,
): Promise<PublicInvoiceDTO> {
  if (!reference || typeof reference !== 'string' || reference.trim() === '') {
    throw new BadRequestError('Invoice reference is required.');
  }

  const normalizedRef = reference.trim().toUpperCase();
  const record = (await client.invoice.findUnique({
    where: { reference: normalizedRef },
    include: {
      items: true,
      merchant: {
        select: {
          businessName: true,
          walletAddress: true,
        },
      },
    },
  })) as unknown as InvoiceRecord | null;

  if (!record || !record.merchant) {
    throw new NotFoundError('Invoice not found.');
  }

  const amountStr = formatStellarAmount(record.amount.toString());
  const amountPaidStr = formatStellarAmount(record.amountPaid.toString());
  const remaining = calculateRemainingBalance(amountStr, amountPaidStr);

  return {
    reference: record.reference,
    amount: amountStr,
    amountPaid: amountPaidStr,
    remainingBalance: formatStellarAmount(remaining.gt(0) ? remaining : '0'),
    assetCode: record.assetCode,
    assetIssuer: record.assetIssuer,
    description: record.description,
    dueDate: record.dueDate,
    status: record.status,
    paymentLink: record.paymentLink,
    paidDate: record.paidDate,
    merchant: {
      businessName: record.merchant.businessName,
      walletAddress: record.merchant.walletAddress,
    },
    ...(record.items ? { items: toInvoiceItemsDTO(record.items) } : {}),
  };
}
