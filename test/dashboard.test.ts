/**
 * @file test/dashboard.test.ts
 * @summary Unit and HTTP integration tests for merchant dashboard statistics and GET /api/v1/dashboard/stats.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  getDashboardStats,
  DashboardStatsDTO,
} from '../src/modules/dashboard/dashboard.service.js';
import { IAuthProvider } from '../src/modules/auth/auth.interface.js';
import { createApp } from '../src/server.js';
import { BadRequestError } from '../src/middleware/errorHandler.middleware.js';
import { prisma } from '../src/config/prisma.js';

describe('Step 97: Dashboard Service — getDashboardStats(merchantId)', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const now = new Date('2026-12-18T12:00:00Z');

  it('should accurately aggregate earned, pending, and overdue totals overall and per asset', async () => {
    const findMany = vi.fn().mockResolvedValue([
      // 1. Paid XLM invoice: +100 earned
      {
        amount: '100.0000000',
        amountPaid: '100.0000000',
        assetCode: 'XLM',
        status: 'PAID',
        dueDate: new Date('2026-12-20T00:00:00Z'),
      },
      // 2. Partially paid active USDC invoice: +40 earned, +60 pending
      {
        amount: '100.0000000',
        amountPaid: '40.0000000',
        assetCode: 'USDC',
        status: 'PARTIALLY_PAID',
        dueDate: new Date('2026-12-25T00:00:00Z'),
      },
      // 3. Overdue PENDING XLM invoice (dueDate < now): +50 overdue
      {
        amount: '50.0000000',
        amountPaid: '0.0000000',
        assetCode: 'XLM',
        status: 'PENDING',
        dueDate: new Date('2026-12-10T00:00:00Z'),
      },
      // 4. EXPIRED USDC invoice: +25 overdue
      {
        amount: '25.0000000',
        amountPaid: '0.0000000',
        assetCode: 'USDC',
        status: 'EXPIRED',
        dueDate: new Date('2026-12-01T00:00:00Z'),
      },
      // 5. CANCELLED invoice: excluded from earned/pending/overdue
      {
        amount: '999.0000000',
        amountPaid: '0.0000000',
        assetCode: 'XLM',
        status: 'CANCELLED',
        dueDate: new Date('2026-12-30T00:00:00Z'),
      },
    ]);

    const mockPrisma = { invoice: { findMany } } as unknown as typeof prisma;
    const stats = await getDashboardStats(merchantId, now, mockPrisma);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { merchantId } }),
    );

    expect(stats).toEqual({
      merchantId,
      totalInvoices: 5,
      paidCount: 1,
      pendingCount: 1,
      overdueCount: 2,
      cancelledCount: 1,
      earnedTotal: '140.0000000',
      pendingTotal: '60.0000000',
      overdueTotal: '75.0000000',
      byAsset: {
        XLM: {
          assetCode: 'XLM',
          earned: '100.0000000',
          pending: '0.0000000',
          overdue: '50.0000000',
        },
        USDC: {
          assetCode: 'USDC',
          earned: '40.0000000',
          pending: '60.0000000',
          overdue: '25.0000000',
        },
      },
    });
  });

  it('should throw BadRequestError when merchantId is missing', async () => {
    const mockPrisma = { invoice: { findMany: vi.fn() } } as unknown as typeof prisma;
    await expect(getDashboardStats('', now, mockPrisma)).rejects.toThrow(BadRequestError);
  });
});

describe('Step 98: GET /api/v1/dashboard/stats HTTP Endpoint', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  let server: http.Server;
  let baseUrl: string;

  const sampleStats: DashboardStatsDTO = {
    merchantId,
    totalInvoices: 3,
    paidCount: 2,
    pendingCount: 1,
    overdueCount: 0,
    cancelledCount: 0,
    earnedTotal: '250.0000000',
    pendingTotal: '50.0000000',
    overdueTotal: '0.0000000',
    byAsset: {
      XLM: {
        assetCode: 'XLM',
        earned: '250.0000000',
        pending: '50.0000000',
        overdue: '0.0000000',
      },
    },
  };

  beforeAll(async () => {
    const authProvider: IAuthProvider = {
      mode: 'api_key',
      authenticate: vi.fn(async ({ apiKey }) =>
        apiKey === 'valid-dash-key'
          ? { authUserId: 'auth-1', email: 'm@test.io', merchantId, role: 'merchant' }
          : null,
      ),
      verifyApiKey: vi.fn().mockResolvedValue(null),
      verifyToken: vi.fn().mockResolvedValue(null),
    };

    const app = createApp({
      authProvider,
      dashboardService: {
        getDashboardStats: vi.fn().mockResolvedValue(sampleStats),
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

  it('should reject unauthenticated requests with 401 and return DashboardStatsDTO when authenticated', async () => {
    const unauth = await fetch(`${baseUrl}/api/v1/dashboard/stats`);
    expect(unauth.status).toBe(401);

    const authRes = await fetch(`${baseUrl}/api/v1/dashboard/stats`, {
      headers: { 'X-API-Key': 'valid-dash-key' },
    });
    expect(authRes.status).toBe(200);
    const json = (await authRes.json()) as { status: string; data: DashboardStatsDTO };
    expect(json).toEqual({ status: 'ok', data: sampleStats });
  });
});
