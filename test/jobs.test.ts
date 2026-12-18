/**
 * @file test/jobs.test.ts
 * @summary Unit tests for background maintenance jobs (expireInvoices & reminders).
 */

import { describe, it, expect, vi } from 'vitest';
import { runExpireInvoicesJob } from '../src/jobs/expireInvoices.job.js';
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
