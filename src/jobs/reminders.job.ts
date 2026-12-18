/**
 * @file src/jobs/reminders.job.ts
 * @summary Background job logging payment reminders for invoices due within 24 hours.
 * 
 * Purpose:
 *   [Step 94] Queries unpaid invoices (PENDING or PARTIALLY_PAID) whose dueDate falls
 *   within the upcoming threshold window (default: 24 hours) and emits structured reminder logs.
 * 
 * Inputs:
 *   - Reference timestamp, windowHours (default: 24), PrismaClient, and logger.
 * 
 * Outputs:
 *   - RemindersJobResult containing count and upcoming invoice references.
 * 
 * Interacting Modules:
 *   - Uses config/prisma.ts and utils/logger.util.ts.
 *   - Scheduled by src/worker.ts.
 */

import { prisma } from '../config/prisma.js';
import { formatStellarAmount } from '../utils/amount.util.js';
import { logger } from '../utils/logger.util.js';

export const DEFAULT_REMINDER_WINDOW_HOURS = 24;

export interface ReminderInvoiceSummary {
  id: string;
  merchantId: string;
  reference: string;
  amount: string;
  amountPaid: string;
  assetCode: string;
  dueDate: Date;
}

export interface RemindersJobResult {
  reminderCount: number;
  windowEnd: Date;
  invoices: ReminderInvoiceSummary[];
}

/**
 * Step 94: Finds unpaid invoices due within the next `windowHours` (default 24h)
 * and emits structured reminder logs.
 */
export async function runRemindersJob(
  now: Date = new Date(),
  windowHours: number = DEFAULT_REMINDER_WINDOW_HOURS,
  client: Pick<typeof prisma, 'invoice'> = prisma,
  log: Pick<typeof logger, 'info' | 'debug'> = logger,
): Promise<RemindersJobResult> {
  const windowEnd = new Date(now.getTime() + windowHours * 60 * 60 * 1000);

  const dueSoonRecords = await client.invoice.findMany({
    where: {
      status: { in: ['PENDING', 'PARTIALLY_PAID'] },
      dueDate: {
        gte: now,
        lte: windowEnd,
      },
    },
    orderBy: { dueDate: 'asc' },
    select: {
      id: true,
      merchantId: true,
      reference: true,
      amount: true,
      amountPaid: true,
      assetCode: true,
      dueDate: true,
    },
  });

  const summaries: ReminderInvoiceSummary[] = dueSoonRecords.map((rec) => ({
    id: rec.id,
    merchantId: rec.merchantId,
    reference: rec.reference,
    amount: formatStellarAmount(rec.amount.toString()),
    amountPaid: formatStellarAmount(rec.amountPaid.toString()),
    assetCode: rec.assetCode,
    dueDate: rec.dueDate,
  }));

  for (const invoice of summaries) {
    log.info(
      {
        invoiceId: invoice.id,
        merchantId: invoice.merchantId,
        reference: invoice.reference,
        amount: invoice.amount,
        amountPaid: invoice.amountPaid,
        assetCode: invoice.assetCode,
        dueDate: invoice.dueDate.toISOString(),
      },
      'Invoice due within 24 hours — payment reminder triggered',
    );
  }

  if (summaries.length === 0) {
    log.debug(
      { checkedAt: now.toISOString(), windowEnd: windowEnd.toISOString() },
      'No invoices approaching due date within reminder window',
    );
  }

  return {
    reminderCount: summaries.length,
    windowEnd,
    invoices: summaries,
  };
}
