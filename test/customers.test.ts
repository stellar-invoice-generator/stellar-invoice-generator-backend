/**
 * @file test/customers.test.ts
 * @summary Unit and validation tests for Customer schemas, services, and tenant isolation.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CreateCustomerSchema,
  UpdateCustomerSchema,
  PaginationQuerySchema,
} from '../src/schemas/index.js';
import {
  createCustomer,
  listCustomers,
  getCustomerById,
  updateCustomer,
} from '../src/modules/customers/customers.service.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { createApp } from '../src/server.js';
import { CustomerDTO } from '../src/types/index.js';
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

describe('Step 49 & 50: Customers Controller, Routes & Cross-Tenant Isolation', () => {
  const merchantAId = '11111111-1111-4111-8111-111111111111';
  const merchantBId = '22222222-2222-4222-8222-222222222222';
  const store = new Map<string, CustomerDTO>();

  let server: http.Server;
  let baseUrl: string;
  let seq = 1;

  beforeAll(async () => {
    const authProvider: IAuthProvider = {
      mode: 'api_key',
      authenticate: vi.fn(async ({ apiKey }) => {
        if (apiKey === 'merchant-a-key') {
          return { authUserId: 'auth-a', email: 'a@test.io', merchantId: merchantAId, role: 'merchant' };
        }
        if (apiKey === 'merchant-b-key') {
          return { authUserId: 'auth-b', email: 'b@test.io', merchantId: merchantBId, role: 'merchant' };
        }
        return null;
      }),
      verifyApiKey: vi.fn().mockResolvedValue(null),
      verifyToken: vi.fn().mockResolvedValue(null),
    };

    const app = createApp({
      authProvider,
      customersService: {
        createCustomer: async (merchantId, data) => {
          const id = `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;
          const now = new Date();
          const record: CustomerDTO = {
            id,
            merchantId,
            name: data.name,
            email: data.email,
            phone: data.phone ?? null,
            createdAt: now,
            updatedAt: now,
          };
          store.set(id, record);
          return record;
        },
        listCustomers: async (merchantId, options = {}) => {
          const page = options.page ?? 1;
          const limit = options.limit ?? 20;
          const all = Array.from(store.values()).filter((c) => c.merchantId === merchantId);
          return {
            items: all.slice((page - 1) * limit, page * limit),
            pagination: {
              page,
              limit,
              total: all.length,
              totalPages: all.length === 0 ? 0 : Math.ceil(all.length / limit),
            },
          };
        },
        getCustomerById: async (merchantId, customerId) => {
          const found = store.get(customerId);
          if (!found || found.merchantId !== merchantId) {
            throw new NotFoundError('Customer not found.');
          }
          return found;
        },
        updateCustomer: async (merchantId, customerId, data) => {
          const found = store.get(customerId);
          if (!found || found.merchantId !== merchantId) {
            throw new NotFoundError('Customer not found.');
          }
          const updated: CustomerDTO = {
            ...found,
            ...data,
            updatedAt: new Date(),
          };
          store.set(customerId, updated);
          return updated;
        },
      },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('should enforce strict tenant scoping in getCustomerById and updateCustomer service methods', async () => {
    const mockPrisma = {
      customer: {
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn(),
      },
    } as unknown as typeof prisma;

    await expect(
      getCustomerById(merchantAId, '99999999-9999-4999-8999-999999999999', mockPrisma),
    ).rejects.toThrow(NotFoundError);

    await expect(
      updateCustomer(
        merchantAId,
        '99999999-9999-4999-8999-999999999999',
        { name: 'Hijack' },
        mockPrisma,
      ),
    ).rejects.toThrow(NotFoundError);
    expect(mockPrisma.customer.update).not.toHaveBeenCalled();
  });

  it('Step 50: should prevent Merchant A from viewing, listing, or editing Merchant B customer records', async () => {
    // Merchant B creates a customer
    const createBRes = await fetch(`${baseUrl}/api/v1/customers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'merchant-b-key' },
      body: JSON.stringify({
        name: 'Merchant B Client',
        email: 'client@merchantb.io',
      }),
    });
    expect(createBRes.status).toBe(201);
    const createdB = (await createBRes.json()) as { data: CustomerDTO };
    const merchantBCustomerId = createdB.data.id;

    // Merchant A lists customers -> must NOT see Merchant B's customer
    const listARes = await fetch(`${baseUrl}/api/v1/customers`, {
      headers: { 'X-API-Key': 'merchant-a-key' },
    });
    expect(listARes.status).toBe(200);
    const listAJson = (await listARes.json()) as { data: { items: CustomerDTO[] } };
    expect(listAJson.data.items.some((c) => c.id === merchantBCustomerId)).toBe(false);

    // Merchant A tries to GET Merchant B's customer -> 404 Not Found
    const getAOnBRes = await fetch(`${baseUrl}/api/v1/customers/${merchantBCustomerId}`, {
      headers: { 'X-API-Key': 'merchant-a-key' },
    });
    expect(getAOnBRes.status).toBe(404);

    // Merchant A tries to PUT/edit Merchant B's customer -> 404 Not Found
    const putAOnBRes = await fetch(`${baseUrl}/api/v1/customers/${merchantBCustomerId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'merchant-a-key' },
      body: JSON.stringify({ name: 'Tampered By Merchant A' }),
    });
    expect(putAOnBRes.status).toBe(404);

    // Merchant B can still view and edit their own customer cleanly
    const getBRes = await fetch(`${baseUrl}/api/v1/customers/${merchantBCustomerId}`, {
      headers: { 'X-API-Key': 'merchant-b-key' },
    });
    expect(getBRes.status).toBe(200);
    const getBJson = (await getBRes.json()) as { data: CustomerDTO };
    expect(getBJson.data.name).toBe('Merchant B Client');
  });
});
