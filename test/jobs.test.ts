/**
 * @file test/jobs.test.ts
 * @summary Unit tests for background maintenance jobs (expireInvoices & reminders).
 */

import { describe, it, expect, vi } from 'vitest';
import { runExpireInvoicesJob } from '../src/jobs/expireInvoices.job.js';
import { runRemindersJob } from '../src/jobs/reminders.job.js';
import { prisma } from '../src/config/prisma.js';

describe('Step 93: Overdue Invoice Expiration Job (runExpireInvoicesJob)', () => {
  it('should mark PENDING and PARTIALLY_PAID invoices with dueDate < now as EXPIRED', async () => {
    const now = new Date('2026-12-18T12:00:00Z');
    const updateMany = vi.fn().mockResolvedValue({ count: 3 });
    const mockPrisma = { invoice: { updateMany } } as unknown as typeof prisma;

    const result = await runExpireInvoicesJob(now, mockPrisma);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['PENDING', 'PARTIALLY_PAID'] },
        dueDate: { lt: now },
      },
      data: { status: 'EXPIRED' },
    });
    expect(result).toEqual({
      expiredCount: 3,
      checkedAt: now,
    });
  });

  it('should return expiredCount 0 when no overdue invoices exist', async () => {
    const now = new Date('2026-12-18T12:00:00Z');
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const mockPrisma = { invoice: { updateMany } } as unknown as typeof prisma;

    const result = await runExpireInvoicesJob(now, mockPrisma);
    expect(result.expiredCount).toBe(0);
  });
});

describe('Step 94: Approaching Due-Date Reminders Job (runRemindersJob)', () => {
  it('should query unpaid invoices due within 24 hours and log structured reminders', async () => {
    const now = new Date('2026-12-18T12:00:00Z');
    const dueSoon = new Date('2026-12-19T06:00:00Z');

    const findMany = vi.fn().mockResolvedValue([
      {
        id: 'inv-soon-1',
        merchantId: 'merch-1',
        reference: 'INV-SOON01',
        amount: '75.5',
        amountPaid: '0',
        assetCode: 'USDC',
        dueDate: dueSoon,
      },
    ]);
    const mockPrisma = { invoice: { findMany } } as unknown as typeof prisma;
    const mockLog = { info: vi.fn(), debug: vi.fn() };

    const result = await runRemindersJob(now, 24, mockPrisma, mockLog);

    const expectedEnd = new Date('2026-12-19T12:00:00Z');
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: ['PENDING', 'PARTIALLY_PAID'] },
          dueDate: { gte: now, lte: expectedEnd },
        },
      }),
    );

    expect(result.reminderCount).toBe(1);
    expect(result.invoices[0]).toMatchObject({
      id: 'inv-soon-1',
      reference: 'INV-SOON01',
      amount: '75.5000000',
      amountPaid: '0.0000000',
      assetCode: 'USDC',
    });
    expect(mockLog.info).toHaveBeenCalledTimes(1);
  });
});
