/**
 * @file test/receipt.test.ts
 * @summary Unit and HTTP integration tests for server-side PDF receipt generation.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  assertSettledInvoiceStatus,
  buildStellarExpertTxUrl,
  generateInvoiceReceipt,
  renderReceiptPdfBuffer,
  InvoiceReceiptData,
} from '../src/modules/invoices/receipt.service.js';
import {
  BadRequestError,
  NotFoundError,
} from '../src/middleware/errorHandler.middleware.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { createApp } from '../src/server.js';
import { prisma } from '../src/config/prisma.js';
import { InvoiceStatus } from '../src/types/index.js';

const SAMPLE_WALLET = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const SAMPLE_SENDER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const SAMPLE_TX_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';

/**
 * Decodes hex-encoded TJ text arrays and URI annotations from an uncompressed PDFKit buffer.
 */
function extractPdfReadableText(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  const lines: string[] = [];
  const tjRegex = /\[([^\]]+)\]\s*TJ/g;
  let match: RegExpExecArray | null;
  while ((match = tjRegex.exec(raw)) !== null) {
    const hexChunks = match[1].match(/<([0-9A-Fa-f]+)>/g) ?? [];
    const decoded = hexChunks
      .map((chunk) => Buffer.from(chunk.slice(1, -1), 'hex').toString('latin1'))
      .join('');
    lines.push(decoded);
  }
  return `${raw}\n${lines.join('\n')}`;
}

function makeReceiptData(overrides: Partial<InvoiceReceiptData> = {}): InvoiceReceiptData {
  return {
    invoiceId: '44444444-4444-4444-8444-444444444444',
    reference: 'INV-9K2M4P',
    status: 'PAID',
    description: 'Stellar smart contract consulting',
    amount: '250.0000000',
    amountPaid: '250.0000000',
    assetCode: 'USDC',
    assetIssuer: SAMPLE_WALLET,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    dueDate: new Date('2026-12-15T10:00:00Z'),
    paidDate: new Date('2026-12-05T14:30:00Z'),
    merchant: {
      businessName: 'Nova Stellar Labs LLC',
      name: 'Alice Founder',
      email: 'billing@novastellar.io',
      walletAddress: SAMPLE_WALLET,
    },
    customer: {
      name: 'Acme Global Corp',
      email: 'ap@acmeglobal.com',
      phone: '+1-555-0199',
    },
    items: [
      { description: 'Soroban Audit', quantity: 2, unitPrice: '100.0000000' },
      { description: 'Deployment Support', quantity: 1, unitPrice: '50.0000000' },
    ],
    payments: [
      {
        txHash: SAMPLE_TX_HASH,
        senderAddress: SAMPLE_SENDER,
        amount: '250.0000000',
        assetCode: 'USDC',
        timestamp: new Date('2026-12-05T14:30:00Z'),
        ledger: '1234567',
      },
    ],
    network: 'TESTNET',
    ...overrides,
  };
}

describe('PDF Receipt Helpers & Status Guards', () => {
  it('should build Stellar.expert explorer URLs for TESTNET and PUBLIC networks', () => {
    expect(buildStellarExpertTxUrl(SAMPLE_TX_HASH, 'TESTNET')).toBe(
      `https://stellar.expert/explorer/testnet/tx/${SAMPLE_TX_HASH}`,
    );
    expect(buildStellarExpertTxUrl(SAMPLE_TX_HASH, 'PUBLIC')).toBe(
      `https://stellar.expert/explorer/public/tx/${SAMPLE_TX_HASH}`,
    );
  });

  it('should allow PAID and OVERPAID statuses', () => {
    expect(() => assertSettledInvoiceStatus('PAID')).not.toThrow();
    expect(() => assertSettledInvoiceStatus('OVERPAID')).not.toThrow();
  });

  it.each<InvoiceStatus>(['PENDING', 'PARTIALLY_PAID', 'CANCELLED', 'EXPIRED'])(
    'should reject non-settled status %s with BadRequestError (HTTP 400)',
    (status) => {
      try {
        assertSettledInvoiceStatus(status);
        expect.fail(`Expected status ${status} to throw BadRequestError`);
      } catch (err) {
        expect(err).toBeInstanceOf(BadRequestError);
        expect((err as BadRequestError).statusCode).toBe(400);
      }
    },
  );
});

describe('renderReceiptPdfBuffer', () => {
  it('should render a valid PDF starting with %PDF- containing merchant, customer, items, total paid, and Stellar.expert link', async () => {
    const buffer = await renderReceiptPdfBuffer(makeReceiptData());

    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(500);
    expect(buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const pdfText = extractPdfReadableText(buffer);
    expect(pdfText).toContain('%%EOF');
    expect(pdfText).toContain('Nova Stellar Labs LLC');
    expect(pdfText).toContain('Acme Global Corp');
    expect(pdfText).toContain('ap@acmeglobal.com');
    expect(pdfText).toContain('INV-9K2M4P');
    expect(pdfText).toContain('Soroban Audit');
    expect(pdfText).toContain('250.0000000 USDC');
    expect(pdfText).toContain(`https://stellar.expert/explorer/testnet/tx/${SAMPLE_TX_HASH}`);
  });

  it('should support OVERPAID invoices with no customer and no explicit line items', async () => {
    const buffer = await renderReceiptPdfBuffer(
      makeReceiptData({
        status: 'OVERPAID',
        amountPaid: '275.0000000',
        customer: null,
        items: [],
        network: 'PUBLIC',
      }),
    );

    expect(buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const pdfText = extractPdfReadableText(buffer);
    expect(pdfText).toContain('STATUS: OVERPAID');
    expect(pdfText).toContain('275.0000000 USDC');
    expect(pdfText).toContain('Unspecified Customer');
    expect(pdfText).toContain(`https://stellar.expert/explorer/public/tx/${SAMPLE_TX_HASH}`);
  });

  it('should reject rendering when invoice status is PENDING', async () => {
    await expect(renderReceiptPdfBuffer(makeReceiptData({ status: 'PENDING' }))).rejects.toThrow(
      BadRequestError,
    );
  });
});

describe('generateInvoiceReceipt Service', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const invoiceId = '44444444-4444-4444-8444-444444444444';

  function makePrismaRecord(status: InvoiceStatus) {
    return {
      id: invoiceId,
      merchantId,
      reference: 'INV-PAID01',
      amount: '100.0000000',
      amountPaid: status === 'OVERPAID' ? '120.0000000' : '100.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      description: 'Monthly Hosting',
      dueDate: new Date('2026-12-20T00:00:00Z'),
      status,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      paidDate: new Date('2026-12-02T12:00:00Z'),
      merchant: {
        businessName: 'Orbit Cloud',
        name: 'Bob',
        email: 'ops@orbit.cloud',
        walletAddress: SAMPLE_WALLET,
      },
      customer: {
        name: 'Jane Doe',
        email: 'jane@example.com',
        phone: null,
      },
      items: [{ description: 'Dedicated Node', quantity: 1, unitPrice: '100.0000000' }],
      payments: [
        {
          txHash: SAMPLE_TX_HASH,
          senderAddress: SAMPLE_SENDER,
          amount: '100.0000000',
          assetCode: 'XLM',
          timestamp: new Date('2026-12-02T12:00:00Z'),
          ledger: BigInt(999999),
        },
      ],
    };
  }

  it('should generate a PDF receipt for PAID and OVERPAID invoices', async () => {
    for (const status of ['PAID', 'OVERPAID'] as const) {
      const mockPrisma = {
        invoice: {
          findFirst: vi.fn().mockResolvedValue(makePrismaRecord(status)),
        },
      } as unknown as typeof prisma;

      const result = await generateInvoiceReceipt(merchantId, invoiceId, mockPrisma, {
        network: 'TESTNET',
      });

      expect(result.contentType).toBe('application/pdf');
      expect(result.filename).toBe('receipt-INV-PAID01.pdf');
      expect(result.reference).toBe('INV-PAID01');
      expect(result.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    }
  });

  it.each<InvoiceStatus>(['PENDING', 'CANCELLED', 'EXPIRED', 'PARTIALLY_PAID'])(
    'should throw BadRequestError for %s invoice',
    async (status) => {
      const mockPrisma = {
        invoice: {
          findFirst: vi.fn().mockResolvedValue(makePrismaRecord(status)),
        },
      } as unknown as typeof prisma;

      await expect(generateInvoiceReceipt(merchantId, invoiceId, mockPrisma)).rejects.toThrow(
        BadRequestError,
      );
    },
  );

  it('should throw NotFoundError when invoice is missing or owned by another merchant', async () => {
    const mockPrisma = {
      invoice: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as typeof prisma;

    await expect(generateInvoiceReceipt(merchantId, invoiceId, mockPrisma)).rejects.toThrow(
      NotFoundError,
    );
  });
});

describe('GET /api/v1/invoices/:id/receipt HTTP Integration', () => {
  const merchantAId = '11111111-1111-4111-8111-111111111111';
  const merchantBId = '22222222-2222-4222-8222-222222222222';
  const paidId = '00000000-0000-4000-8000-000000000001';
  const overpaidId = '00000000-0000-4000-8000-000000000002';
  const pendingId = '00000000-0000-4000-8000-000000000003';
  const cancelledId = '00000000-0000-4000-8000-000000000004';
  const expiredId = '00000000-0000-4000-8000-000000000005';

  let server: http.Server;
  let baseUrl: string;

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

    const statusById: Record<string, InvoiceStatus> = {
      [paidId]: 'PAID',
      [overpaidId]: 'OVERPAID',
      [pendingId]: 'PENDING',
      [cancelledId]: 'CANCELLED',
      [expiredId]: 'EXPIRED',
    };

    const app = createApp({
      authProvider,
      invoicesService: {
        createInvoice: vi.fn(),
        getInvoiceById: vi.fn(),
        listInvoices: vi.fn(),
        cancelInvoice: vi.fn(),
        getPublicInvoiceByReference: vi.fn(),
        generateInvoiceReceipt: async (merchantId, invoiceId) => {
          if (merchantId !== merchantAId || !statusById[invoiceId]) {
            throw new NotFoundError('Invoice not found.');
          }
          const status = statusById[invoiceId];
          const buffer = await renderReceiptPdfBuffer(
            makeReceiptData({ invoiceId, status, reference: `INV-${status}` }),
          );
          return {
            buffer,
            filename: `receipt-INV-${status}.pdf`,
            contentType: 'application/pdf',
            reference: `INV-${status}`,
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

  it('should return 401 when unauthenticated', async () => {
    const res = await fetch(`${baseUrl}/api/v1/invoices/${paidId}/receipt`);
    expect(res.status).toBe(401);
  });

  it('should return 200 application/pdf with %PDF- header bytes for PAID and OVERPAID invoices', async () => {
    for (const [id, expectedFile] of [
      [paidId, 'receipt-INV-PAID.pdf'],
      [overpaidId, 'receipt-INV-OVERPAID.pdf'],
    ]) {
      const res = await fetch(`${baseUrl}/api/v1/invoices/${id}/receipt`, {
        headers: { 'X-API-Key': 'key-a' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/pdf');
      expect(res.headers.get('content-disposition')).toContain(expectedFile);

      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    }
  });

  it.each([pendingId, cancelledId, expiredId])(
    'should return HTTP 400 for unpaid invoice %s',
    async (id) => {
      const res = await fetch(`${baseUrl}/api/v1/invoices/${id}/receipt`, {
        headers: { 'X-API-Key': 'key-a' },
      });
      expect(res.status).toBe(400);
    },
  );

  it('should return HTTP 404 when another merchant requests the receipt', async () => {
    const res = await fetch(`${baseUrl}/api/v1/invoices/${paidId}/receipt`, {
      headers: { 'X-API-Key': 'key-b' },
    });
    expect(res.status).toBe(404);
  });
});
