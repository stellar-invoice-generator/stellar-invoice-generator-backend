/**
 * @file test/payments.test.ts
 * @summary Unit and HTTP integration tests for manual payment assignment (POST /api/v1/payments/:id/assign).
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { assignPaymentToInvoice } from '../src/modules/payments/payments.service.js';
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
