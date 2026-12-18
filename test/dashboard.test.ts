/**
 * @file test/dashboard.test.ts
 * @summary Unit and HTTP integration tests for merchant dashboard statistics and GET /api/v1/dashboard/stats.
 */

import { describe, it, expect, vi } from 'vitest';
import { getDashboardStats } from '../src/modules/dashboard/dashboard.service.js';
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
