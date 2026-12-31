/**
 * @file test/payments.test.ts
 * @summary Unit and HTTP integration tests for manual payment assignment (POST /api/v1/payments/:id/assign).
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  assignPaymentToInvoice,
  escapeCsvField,
  exportPaymentsCsv,
  PAYMENTS_CSV_HEADERS,
} from '../src/modules/payments/payments.service.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../src/middleware/errorHandler.middleware.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { createApp } from '../src/server.js';
import { prisma } from '../src/config/prisma.js';
import { TESTNET_USDC_ISSUER } from '../src/config/stellar.js';

describe('Step 99: Manual Payment Assignment Service & POST /api/v1/payments/:id/assign', () => {
  const merchantAId = '11111111-1111-4111-8111-111111111111';
  const paymentId = '55555555-5555-4555-8555-555555555555';
  const invoiceId = '66666666-6666-4666-8666-666666666666';

  const unmatchedPayment = {
    id: paymentId,
    invoiceId: null,
    txHash: 'a'.repeat(64),
    operationIndex: 0,
    senderAddress: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    amount: '100.0000000',
    assetCode: 'USDC',
    assetIssuer: TESTNET_USDC_ISSUER,
    memoReceived: null,
    matchResult: 'NO_MEMO' as const,
    ledger: 610000n,
    timestamp: new Date('2026-12-18T12:00:00Z'),
    createdAt: new Date('2026-12-18T12:00:00Z'),
  };

  const targetInvoice = {
    id: invoiceId,
    merchantId: merchantAId,
    customerId: null,
    reference: 'INV-ASSIGN1',
    amount: '100.0000000',
    amountPaid: '0.0000000',
    assetCode: 'USDC',
    assetIssuer: TESTNET_USDC_ISSUER,
    description: 'Unmatched recovery test',
    dueDate: new Date('2027-01-01T00:00:00Z'),
    status: 'PENDING' as const,
    paymentLink: null,
    createdAt: new Date('2026-12-18T10:00:00Z'),
    paidDate: null,
    updatedAt: new Date('2026-12-18T10:00:00Z'),
  };

  it('should atomically assign unmatched payment to target invoice and transition status to PAID', async () => {
    const paymentUpdate = vi.fn().mockResolvedValue({
      ...unmatchedPayment,
      invoiceId,
      matchResult: 'MATCHED',
    });
    const invoiceUpdate = vi.fn().mockResolvedValue({
      ...targetInvoice,
      amountPaid: '100.0000000',
      status: 'PAID',
      paidDate: unmatchedPayment.timestamp,
    });

    const txClient = {
      payment: {
        findUnique: vi.fn().mockResolvedValue(unmatchedPayment),
        update: paymentUpdate,
      },
      invoice: {
        findFirst: vi.fn().mockResolvedValue(targetInvoice),
        update: invoiceUpdate,
      },
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof txClient) => Promise<unknown>) => cb(txClient)),
    } as unknown as typeof prisma;

    const result = await assignPaymentToInvoice(merchantAId, paymentId, invoiceId, mockPrisma);

    expect(paymentUpdate).toHaveBeenCalledWith({
      where: { id: paymentId },
      data: { invoiceId, matchResult: 'MATCHED' },
    });
    expect(invoiceUpdate).toHaveBeenCalledWith({
      where: { id: invoiceId },
      data: expect.objectContaining({
        amountPaid: '100.0000000',
        status: 'PAID',
      }),
    });
    expect(result.payment.invoiceId).toBe(invoiceId);
    expect(result.invoice.status).toBe('PAID');
  });

  it('should reject already-assigned payments, wrong-tenant invoices, or wrong/spoofed assets', async () => {
    // 1. Already assigned -> ConflictError
    const assignedTx = {
      payment: {
        findUnique: vi.fn().mockResolvedValue({ ...unmatchedPayment, invoiceId: 'other-inv' }),
        update: vi.fn(),
      },
      invoice: { findFirst: vi.fn(), update: vi.fn() },
    };
    const prisma1 = {
      $transaction: vi.fn(async (cb: (tx: typeof assignedTx) => Promise<unknown>) => cb(assignedTx)),
    } as unknown as typeof prisma;
    await expect(assignPaymentToInvoice(merchantAId, paymentId, invoiceId, prisma1)).rejects.toThrow(
      ConflictError,
    );

    // 2. Invoice owned by different merchant -> NotFoundError
    const crossTenantTx = {
      payment: { findUnique: vi.fn().mockResolvedValue(unmatchedPayment), update: vi.fn() },
      invoice: { findFirst: vi.fn().mockResolvedValue(null), update: vi.fn() },
    };
    const prisma2 = {
      $transaction: vi.fn(async (cb: (tx: typeof crossTenantTx) => Promise<unknown>) =>
        cb(crossTenantTx),
      ),
    } as unknown as typeof prisma;
    await expect(assignPaymentToInvoice(merchantAId, paymentId, invoiceId, prisma2)).rejects.toThrow(
      NotFoundError,
    );

    // 3. Asset mismatch (XLM payment assigned to USDC invoice) -> BadRequestError
    const wrongAssetTx = {
      payment: {
        findUnique: vi.fn().mockResolvedValue({
          ...unmatchedPayment,
          assetCode: 'XLM',
          assetIssuer: null,
        }),
        update: vi.fn(),
      },
      invoice: { findFirst: vi.fn().mockResolvedValue(targetInvoice), update: vi.fn() },
    };
    const prisma3 = {
      $transaction: vi.fn(async (cb: (tx: typeof wrongAssetTx) => Promise<unknown>) =>
        cb(wrongAssetTx),
      ),
    } as unknown as typeof prisma;
    await expect(assignPaymentToInvoice(merchantAId, paymentId, invoiceId, prisma3)).rejects.toThrow(
      BadRequestError,
    );
  });

  describe('HTTP Integration: POST /api/v1/payments/:id/assign', () => {
    let server: http.Server;
    let baseUrl: string;
    const assignMock = vi.fn();

    beforeAll(async () => {
      const authProvider: IAuthProvider = {
        mode: 'api_key',
        authenticate: vi.fn(async ({ apiKey }) =>
          apiKey === 'merchant-a-key'
            ? { authUserId: 'auth-a', email: 'a@test.io', merchantId: merchantAId, role: 'merchant' }
            : null,
        ),
        verifyApiKey: vi.fn().mockResolvedValue(null),
        verifyToken: vi.fn().mockResolvedValue(null),
      };

      const app = createApp({
        authProvider,
        paymentsService: {
          assignPaymentToInvoice: assignMock,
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

    it('should validate auth, UUID params, and body before invoking assignPaymentToInvoice', async () => {
      // Unauthenticated -> 401
      const unauth = await fetch(`${baseUrl}/api/v1/payments/${paymentId}/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceId }),
      });
      expect(unauth.status).toBe(401);

      // Invalid body UUID -> 400
      const badBody = await fetch(`${baseUrl}/api/v1/payments/${paymentId}/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'merchant-a-key' },
        body: JSON.stringify({ invoiceId: 'not-a-uuid' }),
      });
      expect(badBody.status).toBe(400);

      // Valid assignment -> 200
      assignMock.mockResolvedValueOnce({
        payment: { id: paymentId, invoiceId, matchResult: 'MATCHED' },
        invoice: { id: invoiceId, status: 'PAID' },
      });

      const okRes = await fetch(`${baseUrl}/api/v1/payments/${paymentId}/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': 'merchant-a-key' },
        body: JSON.stringify({ invoiceId }),
      });
      expect(okRes.status).toBe(200);
      expect(assignMock).toHaveBeenCalledWith(merchantAId, paymentId, invoiceId);
    });
  });
});

describe('Issue #2: Merchant Payment History CSV Export & GET /api/v1/payments/export/csv', () => {
  const merchantAId = '11111111-1111-4111-8111-111111111111';
  const merchantBId = '22222222-2222-4222-8222-222222222222';
  const senderA = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  const txHashA = 'a'.repeat(64);
  const txHashB = 'b'.repeat(64);

  describe('escapeCsvField (RFC-4180 & Formula Injection Neutralization)', () => {
    it('returns plain values unchanged and empty string for null/undefined', () => {
      expect(escapeCsvField('INV-1001')).toBe('INV-1001');
      expect(escapeCsvField(0)).toBe('0');
      expect(escapeCsvField(null)).toBe('');
      expect(escapeCsvField(undefined)).toBe('');
    });

    it('escapes commas, double quotes, and newlines per RFC-4180', () => {
      expect(escapeCsvField('INV,1001')).toBe('"INV,1001"');
      expect(escapeCsvField('INV "PRO" 1')).toBe('"INV ""PRO"" 1"');
      expect(escapeCsvField('line1\nline2')).toBe('"line1\nline2"');
      expect(escapeCsvField('line1\r\nline2')).toBe('"line1\r\nline2"');
    });

    it('neutralizes CSV formula injection payloads (=, +, -, @, leading tab/CR)', () => {
      expect(escapeCsvField('=SUM(A1:A10)')).toBe("'=SUM(A1:A10)");
      expect(escapeCsvField("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
      expect(escapeCsvField('-2+3')).toBe("'-2+3");
      expect(escapeCsvField('@SUM(1+1)')).toBe("'@SUM(1+1)");
      expect(escapeCsvField('\t=1+1')).toBe("'\t=1+1");
      expect(escapeCsvField('  =HYPERLINK("http://evil.test","click")')).toBe(
        '"\'  =HYPERLINK(""http://evil.test"",""click"")"',
      );
    });
  });

  describe('exportPaymentsCsv service', () => {
    it('returns header-only CSV when merchant has no payments', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const mockPrisma = { payment: { findMany } } as unknown as typeof prisma;

      const csv = await exportPaymentsCsv(merchantAId, undefined, mockPrisma);

      expect(csv).toBe(`${PAYMENTS_CSV_HEADERS.join(',')}\r\n`);
      expect(findMany).toHaveBeenCalledWith({
        where: { invoice: { merchantId: merchantAId } },
        include: { invoice: { select: { reference: true, merchantId: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
    });

    it('exports formatted rows with exact columns, escaping, and formula neutralization', async () => {
      const createdAt = new Date('2026-12-31T10:15:30.000Z');
      const findMany = vi.fn().mockResolvedValue([
        {
          id: 'pay-1',
          invoiceId: 'inv-1',
          txHash: txHashA,
          operationIndex: 0,
          senderAddress: senderA,
          amount: '125.5',
          assetCode: 'USDC',
          assetIssuer: TESTNET_USDC_ISSUER,
          memoReceived: 'INV-001',
          matchResult: 'MATCHED',
          ledger: 700001n,
          timestamp: createdAt,
          createdAt,
          invoice: { reference: 'INV-001', merchantId: merchantAId },
        },
        {
          id: 'pay-2',
          invoiceId: 'inv-2',
          txHash: txHashB,
          operationIndex: 2,
          senderAddress: senderA,
          amount: '42.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          memoReceived: '=CMD("calc"),"test"',
          matchResult: 'UNDERPAID',
          ledger: 700002n,
          timestamp: createdAt,
          createdAt,
          invoice: { reference: '=CMD("calc"),"test"', merchantId: merchantAId },
        },
      ]);
      const mockPrisma = { payment: { findMany } } as unknown as typeof prisma;

      const csv = await exportPaymentsCsv(merchantAId, undefined, mockPrisma);
      const lines = csv.trimEnd().split('\r\n');

      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(
        'id,invoice_reference,tx_hash,operation_index,sender_address,amount,asset_code,match_result,created_at',
      );
      expect(lines[1]).toBe(
        `pay-1,INV-001,${txHashA},0,${senderA},125.5000000,USDC,MATCHED,2026-12-31T10:15:30.000Z`,
      );
      expect(lines[2]).toBe(
        `pay-2,"'=CMD(""calc""),""test""",${txHashB},2,${senderA},42.0000000,XLM,UNDERPAID,2026-12-31T10:15:30.000Z`,
      );
    });

    it('enforces strict tenant isolation and excludes other merchants or unassigned payments', async () => {
      const createdAt = new Date('2026-12-31T11:00:00.000Z');
      const findMany = vi.fn().mockResolvedValue([
        {
          id: 'pay-merchant-a',
          invoiceId: 'inv-a',
          txHash: txHashA,
          operationIndex: 0,
          senderAddress: senderA,
          amount: '10.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          memoReceived: 'INV-A',
          matchResult: 'MATCHED',
          ledger: 700010n,
          timestamp: createdAt,
          createdAt,
          invoice: { reference: 'INV-A', merchantId: merchantAId },
        },
        {
          id: 'pay-merchant-b-leak',
          invoiceId: 'inv-b',
          txHash: txHashB,
          operationIndex: 1,
          senderAddress: senderA,
          amount: '999.0000000',
          assetCode: 'USDC',
          assetIssuer: TESTNET_USDC_ISSUER,
          memoReceived: 'INV-B',
          matchResult: 'MATCHED',
          ledger: 700011n,
          timestamp: createdAt,
          createdAt,
          invoice: { reference: 'INV-B', merchantId: merchantBId },
        },
        {
          id: 'pay-unassigned',
          invoiceId: null,
          txHash: 'c'.repeat(64),
          operationIndex: 0,
          senderAddress: senderA,
          amount: '5.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          memoReceived: null,
          matchResult: 'NO_MEMO',
          ledger: 700012n,
          timestamp: createdAt,
          createdAt,
          invoice: null,
        },
      ]);
      const mockPrisma = { payment: { findMany } } as unknown as typeof prisma;

      const csv = await exportPaymentsCsv(merchantAId, undefined, mockPrisma);
      const lines = csv.trimEnd().split('\r\n');

      expect(lines).toHaveLength(2);
      expect(csv).toContain('pay-merchant-a');
      expect(csv).not.toContain('pay-merchant-b-leak');
      expect(csv).not.toContain('pay-unassigned');
    });

    it('applies optional date-range, assetCode, and matchResult filters and rejects invalid inputs', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const mockPrisma = { payment: { findMany } } as unknown as typeof prisma;

      const from = '2026-12-01T00:00:00.000Z';
      const to = '2026-12-31T23:59:59.000Z';

      await exportPaymentsCsv(
        merchantAId,
        { from, to, assetCode: 'usdc', matchResult: 'MATCHED' },
        mockPrisma,
      );

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            invoice: { merchantId: merchantAId },
            assetCode: 'USDC',
            matchResult: 'MATCHED',
            createdAt: { gte: new Date(from), lte: new Date(to) },
          },
        }),
      );

      await expect(exportPaymentsCsv('', undefined, mockPrisma)).rejects.toThrow(BadRequestError);
      await expect(
        exportPaymentsCsv(merchantAId, { from: to, to: from }, mockPrisma),
      ).rejects.toThrow(BadRequestError);
    });
  });

  describe('HTTP Integration: GET /api/v1/payments/export/csv', () => {
    let server: http.Server;
    let baseUrl: string;
    const exportMock = vi.fn();

    beforeAll(async () => {
      const authProvider: IAuthProvider = {
        mode: 'api_key',
        authenticate: vi.fn(async ({ apiKey }) => {
          if (apiKey === 'merchant-a-key') {
            return {
              authUserId: 'auth-a',
              email: 'a@test.io',
              merchantId: merchantAId,
              role: 'merchant',
            };
          }
          if (apiKey === 'merchant-b-key') {
            return {
              authUserId: 'auth-b',
              email: 'b@test.io',
              merchantId: merchantBId,
              role: 'merchant',
            };
          }
          return null;
        }),
        verifyApiKey: vi.fn().mockResolvedValue(null),
        verifyToken: vi.fn().mockResolvedValue(null),
      };

      const app = createApp({
        authProvider,
        paymentsService: {
          assignPaymentToInvoice: vi.fn(),
          exportPaymentsCsv: exportMock,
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

    it('rejects unauthenticated requests with 401 and invalid query params with 400', async () => {
      const unauth = await fetch(`${baseUrl}/api/v1/payments/export/csv`);
      expect(unauth.status).toBe(401);

      const badDate = await fetch(`${baseUrl}/api/v1/payments/export/csv?from=not-a-date`, {
        headers: { 'X-API-Key': 'merchant-a-key' },
      });
      expect(badDate.status).toBe(400);

      const invertedRange = await fetch(
        `${baseUrl}/api/v1/payments/export/csv?from=2026-12-31T00:00:00Z&to=2026-12-01T00:00:00Z`,
        { headers: { 'X-API-Key': 'merchant-a-key' } },
      );
      expect(invertedRange.status).toBe(400);
    });

    it('returns text/csv attachment with tenant-scoped data and forwards validated filters', async () => {
      const sampleCsv = `${PAYMENTS_CSV_HEADERS.join(',')}\r\npay-1,INV-A,${txHashA},0,${senderA},50.0000000,USDC,MATCHED,2026-12-31T10:00:00.000Z\r\n`;
      exportMock.mockResolvedValueOnce(sampleCsv);

      const res = await fetch(
        `${baseUrl}/api/v1/payments/export/csv?assetCode=usdc&matchResult=MATCHED&from=2026-12-01T00:00:00Z&to=2026-12-31T23:59:59Z`,
        { headers: { 'X-API-Key': 'merchant-a-key' } },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/csv');
      expect(res.headers.get('content-disposition')).toBe(
        'attachment; filename="payments-export.csv"',
      );
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toBe(sampleCsv);
      expect(exportMock).toHaveBeenCalledWith(merchantAId, {
        assetCode: 'USDC',
        matchResult: 'MATCHED',
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-31T23:59:59Z',
      });

      // Merchant B receives its own scoped call
      exportMock.mockResolvedValueOnce(`${PAYMENTS_CSV_HEADERS.join(',')}\r\n`);
      const resB = await fetch(`${baseUrl}/api/v1/payments/export/csv`, {
        headers: { 'X-API-Key': 'merchant-b-key' },
      });
      expect(resB.status).toBe(200);
      expect(exportMock).toHaveBeenLastCalledWith(merchantBId, {});
    });
  });
});
