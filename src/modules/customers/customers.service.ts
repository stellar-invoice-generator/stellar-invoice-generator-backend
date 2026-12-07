/**
 * @file src/modules/customers/customers.service.ts
 * @summary Business logic for customer directory creation and paginated multi-tenant listing.
 * 
 * Purpose:
 *   [Step 47] Implements createCustomer(merchantId, data) validating inputs and enforcing
 *   strict merchant tenant scoping.
 *   [Step 48] Implements listCustomers(merchantId, options) returning paginated customer lists
 *   strictly scoped to the owning merchantId.
 * 
 * Inputs:
 *   - Authenticated merchantId (UUID), CreateCustomerDTO, and pagination options (page, limit).
 * 
 * Outputs:
 *   - Sanitized CustomerDTO records and PaginatedResult<CustomerDTO>.
 * 
 * Interacting Modules:
 *   - Prisma client from config/prisma.ts.
 *   - Schemas from src/schemas/index.ts.
 *   - Typed HTTP errors from middleware/errorHandler.middleware.ts.
 *   - Called by customers.controller.ts.
 */

import { prisma } from '../../config/prisma.js';
import { formatZodValidationErrors } from '../../middleware/validate.middleware.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../middleware/errorHandler.middleware.js';
import {
  CreateCustomerSchema,
  PaginationQuerySchema,
} from '../../schemas/index.js';
import {
  CreateCustomerDTO,
  CustomerDTO,
  PaginatedResult,
} from '../../types/index.js';
import { logger } from '../../utils/logger.util.js';

export interface ListCustomersOptions {
  page?: number;
  limit?: number;
}

/**
 * Normalizes and validates non-empty merchantId for tenant-scoped queries.
 */
function assertMerchantId(merchantId: string): string {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required for customer operations.');
  }
  return merchantId.trim();
}

/**
 * Formats a Prisma Customer record into a strict CustomerDTO.
 */
function toCustomerDTO(record: {
  id: string;
  merchantId: string;
  name: string;
  email: string;
  phone: string | null;
  createdAt: Date;
  updatedAt: Date;
}): CustomerDTO {
  return {
    id: record.id,
    merchantId: record.merchantId,
    name: record.name,
    email: record.email,
    phone: record.phone,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Step 47: Creates a new customer record scoped to the authenticated merchantId.
 * Rejects invalid payloads, missing owning merchant, or duplicate customer emails
 * within the same merchant tenant (different merchants may share customer emails).
 *
 * @param merchantId Authenticated merchant UUID
 * @param data Customer creation payload
 * @param client Optional PrismaClient instance (defaults to singleton)
 * @returns Created CustomerDTO
 */
export async function createCustomer(
  merchantId: string,
  data: CreateCustomerDTO,
  client: typeof prisma = prisma,
): Promise<CustomerDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);

  const parsed = CreateCustomerSchema.safeParse(data);
  if (!parsed.success) {
    throw new BadRequestError(
      'Invalid customer payload',
      formatZodValidationErrors(parsed.error),
    );
  }

  const merchant = await client.merchant.findUnique({
    where: { id: scopedMerchantId },
  });
  if (!merchant) {
    throw new NotFoundError('Owning merchant profile not found.');
  }

  const existing = await client.customer.findFirst({
    where: {
      merchantId: scopedMerchantId,
      email: parsed.data.email,
    },
  });
  if (existing) {
    throw new ConflictError('A customer with this email already exists for this merchant.');
  }

  const created = await client.customer.create({
    data: {
      merchantId: scopedMerchantId,
      name: parsed.data.name,
      email: parsed.data.email,
      phone: parsed.data.phone ?? null,
    },
  });

  logger.info(
    { merchantId: scopedMerchantId, customerId: created.id },
    'Customer record created',
  );

  return toCustomerDTO(created);
}

/**
 * Step 48: Lists customers belonging strictly to the authenticated merchantId with pagination.
 *
 * @param merchantId Authenticated merchant UUID
 * @param options Pagination options ({ page, limit })
 * @param client Optional PrismaClient instance (defaults to singleton)
 * @returns PaginatedResult<CustomerDTO>
 */
export async function listCustomers(
  merchantId: string,
  options: ListCustomersOptions = {},
  client: typeof prisma = prisma,
): Promise<PaginatedResult<CustomerDTO>> {
  const scopedMerchantId = assertMerchantId(merchantId);

  const parsedPagination = PaginationQuerySchema.safeParse(options);
  if (!parsedPagination.success) {
    throw new BadRequestError(
      'Invalid pagination parameters',
      formatZodValidationErrors(parsedPagination.error),
    );
  }

  const { page, limit } = parsedPagination.data;
  const skip = (page - 1) * limit;
  const where = { merchantId: scopedMerchantId };

  const [records, total] = await Promise.all([
    client.customer.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    client.customer.count({ where }),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  return {
    items: records.map(toCustomerDTO),
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}
