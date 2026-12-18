/**
 * @file src/jobs/expireInvoices.job.ts
 * @summary Background job to transition overdue unpaid invoices to EXPIRED status.
 * 
 * Purpose:
 *   [Step 93] Periodically queries invoices with status PENDING or PARTIALLY_PAID
 *   whose dueDate is earlier than the current timestamp and marks them EXPIRED.
 * 
 * Inputs:
 *   - Reference timestamp (defaults to new Date()) and PrismaClient.
 * 
 * Outputs:
 *   - ExpireInvoicesJobResult with count of transitioned invoices.
 * 
 * Interacting Modules:
 *   - Uses config/prisma.ts and utils/logger.util.ts.
 *   - Scheduled by src/worker.ts.
 */

import { prisma } from '../config/prisma.js';
import { logger } from '../utils/logger.util.js';

export interface ExpireInvoicesJobResult {
  expiredCount: number;
  checkedAt: Date;
}

/**
 * Step 93: Transitions overdue PENDING and PARTIALLY_PAID invoices (`dueDate < now`)
 * to EXPIRED status.
 */
export async function runExpireInvoicesJob(
  now: Date = new Date(),
  client: Pick<typeof prisma, 'invoice'> = prisma,
): Promise<ExpireInvoicesJobResult> {
  const result = await client.invoice.updateMany({
    where: {
      status: { in: ['PENDING', 'PARTIALLY_PAID'] },
      dueDate: { lt: now },
    },
    data: {
      status: 'EXPIRED',
    },
  });

  if (result.count > 0) {
    logger.info(
      { expiredCount: result.count, checkedAt: now.toISOString() },
      'Expired overdue unpaid invoices',
    );
  } else {
    logger.debug({ checkedAt: now.toISOString() }, 'No overdue invoices found during expiry sweep');
  }

  return {
    expiredCount: result.count,
    checkedAt: now,
  };
}
