/**
 * @file test/customers.test.ts
 * @summary Unit and validation tests for Customer schemas, services, and tenant isolation.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  CreateCustomerSchema,
  UpdateCustomerSchema,
  PaginationQuerySchema,
} from '../src/schemas/index.js';
import {
  createCustomer,
  listCustomers,
} from '../src/modules/customers/customers.service.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../src/middleware/errorHandler.middleware.js';
import { prisma } from '../src/config/prisma.js';

describe('Step 46: CreateCustomerSchema, UpdateCustomerSchema & Pagination Validation', () => {
  it('should parse valid customer creation payloads and normalize whitespace/email', () => {
    const parsed = CreateCustomerSchema.parse({
      name: '  Acme Corp  ',
      email: '  Billing@AcmeCorp.COM ',
      phone: ' +1-555-0199 ',
    });

    expect(parsed).toEqual({
      name: 'Acme Corp',
      email: 'billing@acmecorp.com',
      phone: '+1-555-0199',
    });
  });

  it('should allow omitting optional phone field', () => {
    const parsed = CreateCustomerSchema.parse({
      name: 'Jane Doe',
      email: 'jane@example.com',
    });

    expect(parsed).toEqual({
      name: 'Jane Doe',
      email: 'jane@example.com',
    });
  });

  it('should reject empty name, overly long fields, and invalid email addresses', () => {
    expect(() =>
      CreateCustomerSchema.parse({
        name: '   ',
        email: 'valid@example.com',
      }),
    ).toThrow(/Customer name is required/);

    expect(() =>
      CreateCustomerSchema.parse({
        name: 'Jane Doe',
        email: 'not-an-email',
      }),
    ).toThrow(/Invalid customer email address/);

    expect(() =>
      CreateCustomerSchema.parse({
        name: 'A'.repeat(101),
        email: 'valid@example.com',
      }),
    ).toThrow();

    expect(() =>
      CreateCustomerSchema.parse({
        name: 'Jane Doe',
        email: 'valid@example.com',
        phone: '1'.repeat(31),
      }),
    ).toThrow();
  });

  it('should support partial updates via UpdateCustomerSchema', () => {
    const partial = UpdateCustomerSchema.parse({ email: 'NEW@EXAMPLE.COM' });
    expect(partial).toEqual({ email: 'new@example.com' });

    const emptyPatch = UpdateCustomerSchema.parse({});
    expect(emptyPatch).toEqual({});
  });

  it('should validate and coerce pagination query parameters', () => {
    expect(PaginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(PaginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });

    expect(() => PaginationQuerySchema.parse({ page: '0' })).toThrow();
    expect(() => PaginationQuerySchema.parse({ limit: '101' })).toThrow();
  });
});

describe('Step 47: Customers Service - createCustomer(merchantId, data)', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const mockMerchant = { id: merchantId };

  it('should create a sanitized customer scoped to merchantId', async () => {
    const now = new Date('2026-12-07T10:00:00Z');
    const createdRecord = {
      id: 'cust-uuid-001',
      merchantId,
      name: 'Acme Corp',
      email: 'billing@acmecorp.com',
      phone: '+1-555-0199',
      createdAt: now,
      updatedAt: now,
    };

    const mockPrisma = {
      merchant: { findUnique: vi.fn().mockResolvedValue(mockMerchant) },
      customer: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(createdRecord),
      },
    } as unknown as typeof prisma;

    const result = await createCustomer(
      merchantId,
      {
        name: '  Acme Corp  ',
        email: '  Billing@AcmeCorp.com  ',
        phone: '+1-555-0199',
      },
      mockPrisma,
    );

    expect(mockPrisma.merchant.findUnique).toHaveBeenCalledWith({ where: { id: merchantId } });
    expect(mockPrisma.customer.findFirst).toHaveBeenCalledWith({
      where: { merchantId, email: 'billing@acmecorp.com' },
    });
    expect(mockPrisma.customer.create).toHaveBeenCalledWith({
      data: {
        merchantId,
        name: 'Acme Corp',
        email: 'billing@acmecorp.com',
        phone: '+1-555-0199',
      },
    });
    expect(result).toEqual(createdRecord);
  });

  it('should throw BadRequestError when merchantId is missing or customer data is invalid', async () => {
    const mockPrisma = {
      merchant: { findUnique: vi.fn() },
      customer: { findFirst: vi.fn(), create: vi.fn() },
    } as unknown as typeof prisma;

    await expect(
      createCustomer('', { name: 'Bob', email: 'bob@example.com' }, mockPrisma),
    ).rejects.toThrow(BadRequestError);

    await expect(
      createCustomer(merchantId, { name: 'Bob', email: 'bad-email' }, mockPrisma),
    ).rejects.toThrow(BadRequestError);

    expect(mockPrisma.customer.create).not.toHaveBeenCalled();
  });

  it('should throw NotFoundError when owning merchant does not exist', async () => {
    const mockPrisma = {
      merchant: { findUnique: vi.fn().mockResolvedValue(null) },
      customer: { findFirst: vi.fn(), create: vi.fn() },
    } as unknown as typeof prisma;

    await expect(
      createCustomer(merchantId, { name: 'Bob', email: 'bob@example.com' }, mockPrisma),
    ).rejects.toThrow(NotFoundError);
    expect(mockPrisma.customer.create).not.toHaveBeenCalled();
  });

  it('should throw ConflictError if duplicate email exists within the same merchant tenant', async () => {
    const mockPrisma = {
      merchant: { findUnique: vi.fn().mockResolvedValue(mockMerchant) },
      customer: {
        findFirst: vi.fn().mockResolvedValue({ id: 'existing-cust' }),
        create: vi.fn(),
      },
    } as unknown as typeof prisma;

    await expect(
      createCustomer(merchantId, { name: 'Bob', email: 'bob@example.com' }, mockPrisma),
    ).rejects.toThrow(ConflictError);
    expect(mockPrisma.customer.create).not.toHaveBeenCalled();
  });
});

describe('Step 48: Customers Service - listCustomers(merchantId, options)', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';

  it('should return paginated CustomerDTO records strictly filtered by merchantId', async () => {
    const now = new Date('2026-12-07T10:00:00Z');
    const mockRecords = [
      {
        id: 'cust-3',
        merchantId,
        name: 'Customer Three',
        email: 'c3@example.com',
        phone: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'cust-4',
        merchantId,
        name: 'Customer Four',
        email: 'c4@example.com',
        phone: '+1-555-0104',
        createdAt: now,
        updatedAt: now,
      },
    ];

    const findMany = vi.fn().mockResolvedValue(mockRecords);
    const count = vi.fn().mockResolvedValue(22);
    const mockPrisma = { customer: { findMany, count } } as unknown as typeof prisma;

    const result = await listCustomers(merchantId, { page: 2, limit: 2 }, mockPrisma);

    expect(findMany).toHaveBeenCalledWith({
      where: { merchantId },
      skip: 2,
      take: 2,
      orderBy: { createdAt: 'desc' },
    });
    expect(count).toHaveBeenCalledWith({ where: { merchantId } });

    expect(result.items).toEqual(mockRecords);
    expect(result.pagination).toEqual({
      page: 2,
      limit: 2,
      total: 22,
      totalPages: 11,
    });
  });

  it('should default to page 1, limit 20 and handle empty customer lists cleanly', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const mockPrisma = { customer: { findMany, count } } as unknown as typeof prisma;

    const result = await listCustomers(merchantId, undefined, mockPrisma);

    expect(findMany).toHaveBeenCalledWith({
      where: { merchantId },
      skip: 0,
      take: 20,
      orderBy: { createdAt: 'desc' },
    });
    expect(result).toEqual({
      items: [],
      pagination: {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
      },
    });
  });

  it('should throw BadRequestError on empty merchantId or out-of-range pagination values', async () => {
    const mockPrisma = {
      customer: { findMany: vi.fn(), count: vi.fn() },
    } as unknown as typeof prisma;

    await expect(listCustomers('', {}, mockPrisma)).rejects.toThrow(BadRequestError);
    await expect(listCustomers(merchantId, { page: 0 }, mockPrisma)).rejects.toThrow(BadRequestError);
    await expect(listCustomers(merchantId, { limit: 500 }, mockPrisma)).rejects.toThrow(BadRequestError);
    expect(mockPrisma.customer.findMany).not.toHaveBeenCalled();
  });
});
