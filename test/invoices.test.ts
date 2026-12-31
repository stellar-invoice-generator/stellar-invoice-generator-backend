/**
 * @file test/invoices.test.ts
 * @summary Unit and HTTP integration tests for Invoice lifecycle, SEP-7 payment links, cancellation, and public checkout.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CreateInvoiceSchema,
  InvoiceQrQuerySchema,
  ListInvoicesQuerySchema,
} from '../src/schemas/index.js';
import {
  QR_CACHE_CONTROL,
  renderSep7QrCode,
  resolveInvoiceSep7Uri,
} from '../src/modules/invoices/qrCode.service.js';
import {
  MAX_REFERENCE_ATTEMPTS,
  generateUniqueReference,
  createInvoice,
  getInvoiceById,
  listInvoices,
  cancelInvoice,
  getPublicInvoiceByReference,
} from '../src/modules/invoices/invoices.service.js';
import {
  BadRequestError,
  ConflictError,
  GoneError,
  NotFoundError,
} from '../src/middleware/errorHandler.middleware.js';
import { createRateLimiter } from '../src/middleware/rateLimit.middleware.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { createApp } from '../src/server.js';
import { prisma } from '../src/config/prisma.js';
import { TESTNET_USDC_ISSUER } from '../src/config/stellar.js';
import { parsePaymentUri } from '../src/stellar/paymentUri/paymentUri.service.js';
import { InvoiceDTO, InvoiceStatus } from '../src/types/index.js';

describe('Step 51: CreateInvoiceSchema & ListInvoicesQuerySchema', () => {
  const futureDate = new Date(Date.now() + 86_400_000).toISOString();

  it('should validate native XLM invoice without assetIssuer and normalize assetCode', () => {
    const parsed = CreateInvoiceSchema.parse({
      amount: '42.5',
      assetCode: ' xlm ',
      description: '  Consulting fee  ',
      dueDate: futureDate,
    });

    expect(parsed.assetCode).toBe('XLM');
    expect(parsed.description).toBe('Consulting fee');
  });

  it('should require assetIssuer for non-native assets like USDC', () => {
    expect(() =>
      CreateInvoiceSchema.parse({
        amount: '100.0000000',
        assetCode: 'USDC',
        description: 'USDC Invoice',
        dueDate: futureDate,
      }),
    ).toThrow(/assetIssuer is required/);

    const validUsdc = CreateInvoiceSchema.parse({
      amount: '100.0000000',
      assetCode: 'usdc',
      assetIssuer: TESTNET_USDC_ISSUER,
      description: 'USDC Invoice',
      dueDate: futureDate,
    });
    expect(validUsdc.assetCode).toBe('USDC');
    expect(validUsdc.assetIssuer).toBe(TESTNET_USDC_ISSUER);
  });

  it('should reject zero/negative amounts and invalid status filters', () => {
    expect(() =>
      CreateInvoiceSchema.parse({
        amount: '0',
        assetCode: 'XLM',
        description: 'Zero',
        dueDate: futureDate,
      }),
    ).toThrow(/greater than 0/);

    expect(ListInvoicesQuerySchema.parse({ status: 'PAID', page: '2', limit: '10' })).toEqual({
      status: 'PAID',
      page: 2,
      limit: 10,
    });

    expect(() => ListInvoicesQuerySchema.parse({ status: 'UNKNOWN_STATUS' })).toThrow();
  });
});

describe('Step 52–58: Invoices Service Lifecycle', () => {
  const merchantAId = '11111111-1111-4111-8111-111111111111';
  const merchantWallet = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const customerId = '33333333-3333-4333-8333-333333333333';
  const invoiceId = '44444444-4444-4444-8444-444444444444';
  const futureDate = new Date('2027-01-15T12:00:00Z');

  it('Step 52: should retry reference generation on collision and succeed on free slot', async () => {
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({ id: 'collided-1' })
      .mockResolvedValueOnce({ id: 'collided-2' })
      .mockResolvedValueOnce(null);

    const mockPrisma = { invoice: { findUnique } } as unknown as typeof prisma;
    const reference = await generateUniqueReference(mockPrisma);

    expect(findUnique).toHaveBeenCalledTimes(3);
    expect(reference).toMatch(/^INV-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
  });

  it('Step 52: should throw after MAX_REFERENCE_ATTEMPTS consecutive collisions', async () => {
    const findUnique = vi.fn().mockResolvedValue({ id: 'always-taken' });
    const mockPrisma = { invoice: { findUnique } } as unknown as typeof prisma;

    await expect(generateUniqueReference(mockPrisma)).rejects.toThrow(
      new RegExp(`after ${MAX_REFERENCE_ATTEMPTS} attempts`),
    );
    expect(findUnique).toHaveBeenCalledTimes(MAX_REFERENCE_ATTEMPTS);
  });

  it('Step 53 & 54: should create PENDING invoice with 7-decimal precision, line items, and SEP-7 paymentLink', async () => {
    const now = new Date();
    const createMock = vi.fn().mockImplementation(async ({ data }) => ({
      id: invoiceId,
      ...data,
      items: data.items?.create ?? [],
      createdAt: now,
      paidDate: null,
      updatedAt: now,
    }));

    const mockPrisma = {
      merchant: {
        findUnique: vi.fn().mockResolvedValue({
          id: merchantAId,
          walletAddress: merchantWallet,
          businessName: 'Stellar Studio',
        }),
      },
      customer: {
        findFirst: vi.fn().mockResolvedValue({ id: customerId, merchantId: merchantAId }),
      },
      invoice: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: createMock,
      },
    } as unknown as typeof prisma;

    const invoice = await createInvoice(
      merchantAId,
      {
        customerId,
        amount: '150.25',
        assetCode: 'USDC',
        assetIssuer: TESTNET_USDC_ISSUER,
        description: 'API Integration Milestone',
        dueDate: futureDate.toISOString(),
        items: [
          { description: 'Backend Setup', quantity: 1, unitPrice: '100' },
          { description: 'Testing', quantity: 1, unitPrice: '50.25' },
        ],
      },
      mockPrisma,
    );

    expect(invoice.status).toBe('PENDING');
    expect(invoice.amount).toBe('150.2500000');
    expect(invoice.amountPaid).toBe('0.0000000');
    expect(invoice.items).toHaveLength(2);
    expect(invoice.items?.[0].unitPrice).toBe('100.0000000');

    // Step 54: Verify generated SEP-7 paymentLink
    expect(invoice.paymentLink).toBeTruthy();
    const parsedUri = parsePaymentUri(invoice.paymentLink!);
    expect(parsedUri.destination).toBe(merchantWallet);
    expect(parsedUri.amount).toBe('150.2500000');
    expect(parsedUri.assetCode).toBe('USDC');
    expect(parsedUri.assetIssuer).toBe(TESTNET_USDC_ISSUER);
    expect(parsedUri.memo).toBe(invoice.reference);
    expect(parsedUri.memoType).toBe('MEMO_TEXT');
  });

  it('Step 53: should reject customerId belonging to a different merchant', async () => {
    const mockPrisma = {
      merchant: {
        findUnique: vi.fn().mockResolvedValue({ id: merchantAId, walletAddress: merchantWallet }),
      },
      customer: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      invoice: { findUnique: vi.fn(), create: vi.fn() },
    } as unknown as typeof prisma;

    await expect(
      createInvoice(
        merchantAId,
        {
          customerId,
          amount: '10',
          assetCode: 'XLM',
          description: 'Cross-tenant customer check',
          dueDate: futureDate.toISOString(),
        },
        mockPrisma,
      ),
    ).rejects.toThrow(NotFoundError);
    expect(mockPrisma.invoice.create).not.toHaveBeenCalled();
  });

  it('Step 55 & 56: should fetch invoice by ID and list invoices filtered by status with pagination', async () => {
    const now = new Date();
    const sampleRecord = {
      id: invoiceId,
      merchantId: merchantAId,
      customerId: null,
      reference: 'INV-8F3K2A',
      amount: '75.0000000',
      amountPaid: '0.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      description: 'Logo design',
      dueDate: futureDate,
      status: 'PENDING' as InvoiceStatus,
      paymentLink: `web+stellar:pay?destination=${merchantWallet}&amount=75.0000000&memo=INV-8F3K2A&memo_type=MEMO_TEXT`,
      createdAt: now,
      paidDate: null,
      updatedAt: now,
      items: [],
    };

    const mockPrisma = {
      invoice: {
        findFirst: vi.fn().mockResolvedValueOnce(sampleRecord).mockResolvedValueOnce(null),
        findMany: vi.fn().mockResolvedValue([sampleRecord]),
        count: vi.fn().mockResolvedValue(1),
      },
    } as unknown as typeof prisma;

    const fetched = await getInvoiceById(merchantAId, invoiceId, mockPrisma);
    expect(fetched.id).toBe(invoiceId);

    await expect(getInvoiceById(merchantAId, 'non-existent', mockPrisma)).rejects.toThrow(
      NotFoundError,
    );

    const listed = await listInvoices(merchantAId, { status: 'PENDING', page: 1, limit: 10 }, mockPrisma);
    expect(mockPrisma.invoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { merchantId: merchantAId, status: 'PENDING' },
        skip: 0,
        take: 10,
      }),
    );
    expect(listed.items).toHaveLength(1);
    expect(listed.pagination.total).toBe(1);
  });

  it('Step 57: should cancel PENDING invoices and reject cancellation of non-PENDING invoices', async () => {
    const now = new Date();
    const pendingRecord = {
      id: invoiceId,
      merchantId: merchantAId,
      customerId: null,
      reference: 'INV-8F3K2A',
      amount: '50.0000000',
      amountPaid: '0.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      description: 'Test',
      dueDate: futureDate,
      status: 'PENDING' as InvoiceStatus,
      paymentLink: null,
      createdAt: now,
      paidDate: null,
      updatedAt: now,
      items: [],
    };

    const mockPrisma = {
      invoice: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(pendingRecord)
          .mockResolvedValueOnce({ ...pendingRecord, status: 'PAID' })
          .mockResolvedValueOnce({ ...pendingRecord, status: 'PARTIALLY_PAID' }),
        update: vi.fn().mockResolvedValue({ ...pendingRecord, status: 'CANCELLED' }),
      },
    } as unknown as typeof prisma;

    const cancelled = await cancelInvoice(merchantAId, invoiceId, mockPrisma);
    expect(cancelled.status).toBe('CANCELLED');

    await expect(cancelInvoice(merchantAId, invoiceId, mockPrisma)).rejects.toThrow(ConflictError);
    await expect(cancelInvoice(merchantAId, invoiceId, mockPrisma)).rejects.toThrow(ConflictError);
  });

  it('Step 58: should return sanitized PublicInvoiceDTO without merchant email or internal IDs', async () => {
    const mockPrisma = {
      invoice: {
        findUnique: vi.fn().mockResolvedValue({
          id: invoiceId,
          merchantId: merchantAId,
          customerId,
          reference: 'INV-8F3K2A',
          amount: '100.0000000',
          amountPaid: '25.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          description: 'Public checkout test',
          dueDate: futureDate,
          status: 'PARTIALLY_PAID',
          paymentLink: `web+stellar:pay?destination=${merchantWallet}&amount=100.0000000&memo=INV-8F3K2A&memo_type=MEMO_TEXT`,
          createdAt: new Date(),
          paidDate: null,
          updatedAt: new Date(),
          merchant: {
            businessName: 'Stellar Studio LLC',
            walletAddress: merchantWallet,
            email: 'secret-owner@example.com',
            authUserId: 'secret-auth-id',
          },
          items: [{ description: 'Item 1', quantity: 1, unitPrice: '100.0000000' }],
        }),
      },
    } as unknown as typeof prisma;

    const pub = await getPublicInvoiceByReference('inv-8f3k2a', mockPrisma);

    expect(pub.reference).toBe('INV-8F3K2A');
    expect(pub.remainingBalance).toBe('75.0000000');
    expect(pub.merchant).toEqual({
      businessName: 'Stellar Studio LLC',
      walletAddress: merchantWallet,
    });
    expect((pub as unknown as Record<string, unknown>).merchantId).toBeUndefined();
    expect((pub as unknown as Record<string, unknown>).customerId).toBeUndefined();
    expect((pub.merchant as unknown as Record<string, unknown>).email).toBeUndefined();
    expect((pub.merchant as unknown as Record<string, unknown>).authUserId).toBeUndefined();

    await expect(getPublicInvoiceByReference('', mockPrisma)).rejects.toThrow(BadRequestError);
  });
});

describe('Step 59–62: Invoices HTTP Integration & Public Rate Limiting', () => {
  const merchantAId = '11111111-1111-4111-8111-111111111111';
  const merchantBId = '22222222-2222-4222-8222-222222222222';
  const wallet = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const store = new Map<string, InvoiceDTO>();

  let server: http.Server;
  let baseUrl: string;
  let seq = 1;

  beforeAll(async () => {
    const authProvider: IAuthProvider = {
      mode: 'api_key',
      authenticate: vi.fn(async ({ apiKey }) => {
        if (apiKey === 'key-a') {
          return { authUserId: 'auth-a', email: 'a@test.io', merchantId: merchantAId, role: 'merchant' };
        }
        if (apiKey === 'key-b') {
          return { authUserId: 'auth-b', email: 'b@test.io', merchantId: merchantBId, role: 'merchant' };
        }
        return null;
      }),
      verifyApiKey: vi.fn().mockResolvedValue(null),
      verifyToken: vi.fn().mockResolvedValue(null),
    };

    const app = createApp({
      authProvider,
      publicRateLimiter: createRateLimiter({ windowMs: 60_000, max: 3 }),
      invoicesService: {
        createInvoice: async (merchantId, dto) => {
          const id = `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;
          const ref = `INV-TEST${seq}`;
          const now = new Date();
          const invoice: InvoiceDTO = {
            id,
            merchantId,
            customerId: dto.customerId ?? null,
            reference: ref,
            amount: '50.0000000',
            amountPaid: '0.0000000',
            assetCode: dto.assetCode.toUpperCase(),
            assetIssuer: dto.assetIssuer ?? null,
            description: dto.description,
            dueDate: new Date(dto.dueDate),
            status: 'PENDING',
            paymentLink: `web+stellar:pay?destination=${wallet}&amount=50.0000000&memo=${ref}&memo_type=MEMO_TEXT`,
            createdAt: now,
            paidDate: null,
            updatedAt: now,
            items: dto.items,
          };
          store.set(id, invoice);
          return invoice;
        },
        getInvoiceById: async (merchantId, id) => {
          const inv = store.get(id);
          if (!inv || inv.merchantId !== merchantId) throw new NotFoundError('Invoice not found.');
          return inv;
        },
        listInvoices: async (merchantId, filter) => {
          const items = Array.from(store.values()).filter(
            (inv) =>
              inv.merchantId === merchantId && (!filter?.status || inv.status === filter.status),
          );
          return {
            items,
            pagination: { page: 1, limit: 20, total: items.length, totalPages: items.length ? 1 : 0 },
          };
        },
        cancelInvoice: async (merchantId, id) => {
          const inv = store.get(id);
          if (!inv || inv.merchantId !== merchantId) throw new NotFoundError('Invoice not found.');
          if (inv.status !== 'PENDING') {
            throw new ConflictError(`Cannot cancel invoice with status "${inv.status}".`);
          }
          const updated = { ...inv, status: 'CANCELLED' as InvoiceStatus };
          store.set(id, updated);
          return updated;
        },
        getPublicInvoiceByReference: async (reference) => {
          const inv = Array.from(store.values()).find((i) => i.reference === reference.toUpperCase());
          if (!inv) throw new NotFoundError('Invoice not found.');
          return {
            reference: inv.reference,
            amount: inv.amount,
            amountPaid: inv.amountPaid,
            remainingBalance: inv.amount,
            assetCode: inv.assetCode,
            assetIssuer: inv.assetIssuer,
            description: inv.description,
            dueDate: inv.dueDate,
            status: inv.status,
            paymentLink: inv.paymentLink,
            paidDate: inv.paidDate,
            merchant: { businessName: 'Merchant Store', walletAddress: wallet },
          };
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

  it('should create, list, fetch, and cancel invoices while enforcing tenant isolation', async () => {
    // Unauthenticated POST rejected with 401
    const unauth = await fetch(`${baseUrl}/api/v1/invoices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: '50',
        assetCode: 'XLM',
        description: 'Test',
        dueDate: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    expect(unauth.status).toBe(401);

    // Merchant A creates invoice
    const createRes = await fetch(`${baseUrl}/api/v1/invoices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'key-a' },
      body: JSON.stringify({
        amount: '50',
        assetCode: 'XLM',
        description: 'Design Sprint',
        dueDate: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as { data: InvoiceDTO };
    const createdId = createdJson.data.id;
    expect(createdJson.data.status).toBe('PENDING');

    // Merchant B cannot view or cancel Merchant A's invoice
    const crossGet = await fetch(`${baseUrl}/api/v1/invoices/${createdId}`, {
      headers: { 'X-API-Key': 'key-b' },
    });
    expect(crossGet.status).toBe(404);

    // Merchant A cancels PENDING invoice -> 200 CANCELLED; second cancel -> 409
    const cancelRes = await fetch(`${baseUrl}/api/v1/invoices/${createdId}/cancel`, {
      method: 'POST',
      headers: { 'X-API-Key': 'key-a' },
    });
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as { data: InvoiceDTO };
    expect(cancelJson.data.status).toBe('CANCELLED');

    const secondCancel = await fetch(`${baseUrl}/api/v1/invoices/${createdId}/cancel`, {
      method: 'POST',
      headers: { 'X-API-Key': 'key-a' },
    });
    expect(secondCancel.status).toBe(409);

    // Filter list by status=CANCELLED
    const listCancelled = await fetch(`${baseUrl}/api/v1/invoices?status=CANCELLED`, {
      headers: { 'X-API-Key': 'key-a' },
    });
    expect(listCancelled.status).toBe(200);
    const listJson = (await listCancelled.json()) as { data: { items: InvoiceDTO[] } };
    expect(listJson.data.items).toHaveLength(1);
  });

  it('should expose public invoice lookup by reference and enforce rate limiting (429)', async () => {
    const createRes = await fetch(`${baseUrl}/api/v1/invoices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'key-a' },
      body: JSON.stringify({
        amount: '50',
        assetCode: 'XLM',
        description: 'Public Checkout Item',
        dueDate: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    const { data: created } = (await createRes.json()) as { data: InvoiceDTO };

    // First 3 public requests succeed (max: 3)
    const r1 = await fetch(`${baseUrl}/api/v1/invoices/public/${created.reference}`);
    expect(r1.status).toBe(200);
    const r1Json = (await r1.json()) as { data: { reference: string; merchantId?: string } };
    expect(r1Json.data.reference).toBe(created.reference);
    expect(r1Json.data.merchantId).toBeUndefined();

    const r2 = await fetch(`${baseUrl}/api/v1/invoices/public/${created.reference}`);
    expect(r2.status).toBe(200);

    const r3 = await fetch(`${baseUrl}/api/v1/invoices/public/${created.reference}`);
    expect(r3.status).toBe(200);

    // 4th request hits rate limit -> 429 Too Many Requests
    const r4 = await fetch(`${baseUrl}/api/v1/invoices/public/${created.reference}`);
    expect(r4.status).toBe(429);
  });
});

describe('SEP-7 QR Code SVG & PNG Endpoint (Issue #7)', () => {
  const wallet = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  let server: http.Server;
  let baseUrl: string;

  const sampleInvoices = new Map<string, { status: InvoiceStatus; paymentLink: string | null }>([
    [
      'INV-QR0001',
      {
        status: 'PENDING',
        paymentLink: `web+stellar:pay?destination=${wallet}&amount=42.5000000&memo=INV-QR0001&memo_type=MEMO_TEXT`,
      },
    ],
    [
      'INV-QRCANC',
      {
        status: 'CANCELLED',
        paymentLink: `web+stellar:pay?destination=${wallet}&amount=10.0000000&memo=INV-QRCANC&memo_type=MEMO_TEXT`,
      },
    ],
    [
      'INV-QREXPR',
      {
        status: 'EXPIRED',
        paymentLink: `web+stellar:pay?destination=${wallet}&amount=10.0000000&memo=INV-QREXPR&memo_type=MEMO_TEXT`,
      },
    ],
  ]);

  beforeAll(async () => {
    const app = createApp({
      publicRateLimiter: createRateLimiter({ windowMs: 60_000, max: 10 }),
      invoicesService: {
        createInvoice: vi.fn(),
        getInvoiceById: vi.fn(),
        listInvoices: vi.fn(),
        cancelInvoice: vi.fn(),
        getPublicInvoiceByReference: async (reference) => {
          const key = reference.trim().toUpperCase();
          const entry = sampleInvoices.get(key);
          if (!entry) {
            throw new NotFoundError('Invoice not found.');
          }
          return {
            reference: key,
            amount: '42.5000000',
            amountPaid: '0.0000000',
            remainingBalance: '42.5000000',
            assetCode: 'XLM',
            assetIssuer: null,
            description: 'QR Test Invoice',
            dueDate: new Date('2027-01-15T12:00:00Z'),
            status: entry.status,
            paymentLink: entry.paymentLink,
            paidDate: null,
            merchant: { businessName: 'Stellar Studio', walletAddress: wallet },
          };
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

  it('validates format query parameter with default svg and rejects unsupported formats', () => {
    expect(InvoiceQrQuerySchema.parse({})).toEqual({ format: 'svg' });
    expect(InvoiceQrQuerySchema.parse({ format: 'svg' })).toEqual({ format: 'svg' });
    expect(InvoiceQrQuerySchema.parse({ format: 'PNG' })).toEqual({ format: 'png' });
    expect(() => InvoiceQrQuerySchema.parse({ format: 'jpg' })).toThrow();
  });

  it('renders valid SVG markup and PNG magic bytes for a SEP-7 URI', async () => {
    const uri = `web+stellar:pay?destination=${wallet}&amount=42.5000000&memo=INV-QR0001&memo_type=MEMO_TEXT`;

    const svgResult = await renderSep7QrCode(uri, 'svg');
    expect(svgResult.contentType).toBe('image/svg+xml; charset=utf-8');
    expect(typeof svgResult.body).toBe('string');
    expect(svgResult.body as string).toContain('<svg');
    expect(svgResult.body as string).toContain('</svg>');

    const pngResult = await renderSep7QrCode(uri, 'png');
    expect(pngResult.contentType).toBe('image/png');
    expect(Buffer.isBuffer(pngResult.body)).toBe(true);
    const pngBuf = pngResult.body as Buffer;
    expect(Array.from(pngBuf.subarray(0, 8))).toEqual(PNG_MAGIC_BYTES);
    expect(pngBuf.length).toBeGreaterThan(100);

    await expect(renderSep7QrCode('https://example.com', 'svg')).rejects.toThrow(BadRequestError);
  });

  it('rejects CANCELLED and EXPIRED invoices with GoneError in resolveInvoiceSep7Uri', () => {
    const baseInvoice = {
      reference: 'INV-TEST01',
      amount: '10.0000000',
      amountPaid: '0.0000000',
      remainingBalance: '10.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      description: 'Test',
      dueDate: new Date('2027-01-15T12:00:00Z'),
      paymentLink: `web+stellar:pay?destination=${wallet}&amount=10.0000000&memo=INV-TEST01&memo_type=MEMO_TEXT`,
      paidDate: null,
      merchant: { businessName: 'Stellar Studio', walletAddress: wallet },
    };

    expect(() => resolveInvoiceSep7Uri({ ...baseInvoice, status: 'CANCELLED' })).toThrow(GoneError);
    expect(() => resolveInvoiceSep7Uri({ ...baseInvoice, status: 'EXPIRED' })).toThrow(GoneError);
    expect(resolveInvoiceSep7Uri({ ...baseInvoice, status: 'PENDING' })).toBe(
      baseInvoice.paymentLink,
    );
  });

  it('GET /api/v1/invoices/public/:reference/qr?format=svg returns valid SVG and Cache-Control header', async () => {
    const res = await fetch(`${baseUrl}/api/v1/invoices/public/INV-QR0001/qr?format=svg`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(res.headers.get('cache-control')).toBe(QR_CACHE_CONTROL);

    const svg = await res.text();
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
  });

  it('GET /api/v1/invoices/public/:reference/qr?format=png returns valid PNG magic bytes and Cache-Control header', async () => {
    const res = await fetch(`${baseUrl}/api/v1/invoices/public/INV-QR0001/qr?format=png`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe(QR_CACHE_CONTROL);

    const buf = Buffer.from(await res.arrayBuffer());
    expect(Array.from(buf.subarray(0, 8))).toEqual(PNG_MAGIC_BYTES);
  });

  it('returns 404 for unknown reference, 410 Gone for CANCELLED/EXPIRED, and 400 for invalid format', async () => {
    const notFound = await fetch(`${baseUrl}/api/v1/invoices/public/INV-NOPE99/qr?format=svg`);
    expect(notFound.status).toBe(404);

    const cancelled = await fetch(`${baseUrl}/api/v1/invoices/public/INV-QRCANC/qr?format=svg`);
    expect(cancelled.status).toBe(410);

    const expired = await fetch(`${baseUrl}/api/v1/invoices/public/INV-QREXPR/qr?format=png`);
    expect(expired.status).toBe(410);

    const badFormat = await fetch(`${baseUrl}/api/v1/invoices/public/INV-QR0001/qr?format=gif`);
    expect(badFormat.status).toBe(400);
  });
});
