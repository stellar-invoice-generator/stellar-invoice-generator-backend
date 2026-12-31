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
import {
  EmailService,
  getEmailService,
} from '../modules/notifications/email.service.js';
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
  recipientEmail?: string | null;
}

export interface RemindersJobResult {
  reminderCount: number;
  emailsSent: number;
  emailsFailed: number;
  windowEnd: Date;
  invoices: ReminderInvoiceSummary[];
}

/**
 * Step 94: Finds unpaid invoices due within the next `windowHours` (default 24h),
 * emits structured reminder logs, and dispatches email reminders via EmailService.
 */
export async function runRemindersJob(
  now: Date = new Date(),
  windowHours: number = DEFAULT_REMINDER_WINDOW_HOURS,
  client: Pick<typeof prisma, 'invoice'> = prisma,
  log: Pick<typeof logger, 'info' | 'debug'> = logger,
  emailService?: Pick<EmailService, 'sendInvoiceReminderNotification'>,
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
      paymentLink: true,
      customer: {
        select: {
          name: true,
          email: true,
        },
      },
      merchant: {
        select: {
          businessName: true,
          email: true,
        },
      },
    },
  });

  const summaries: ReminderInvoiceSummary[] = [];
  let emailsSent = 0;
  let emailsFailed = 0;
  let resolvedEmailService = emailService;

  for (const rec of dueSoonRecords) {
    const formattedAmount = formatStellarAmount(rec.amount.toString());
    const formattedPaid = formatStellarAmount(rec.amountPaid.toString());
    const recipientEmail = rec.customer?.email ?? rec.merchant?.email ?? null;

    const summary: ReminderInvoiceSummary = {
      id: rec.id,
      merchantId: rec.merchantId,
      reference: rec.reference,
      amount: formattedAmount,
      amountPaid: formattedPaid,
      assetCode: rec.assetCode,
      dueDate: rec.dueDate,
      ...(recipientEmail ? { recipientEmail } : {}),
    };
    summaries.push(summary);

    log.info(
      {
        invoiceId: summary.id,
        merchantId: summary.merchantId,
        reference: summary.reference,
        amount: summary.amount,
        amountPaid: summary.amountPaid,
        assetCode: summary.assetCode,
        dueDate: summary.dueDate.toISOString(),
        recipientEmail,
      },
      'Invoice due within 24 hours — payment reminder triggered',
    );

    if (recipientEmail) {
      if (!resolvedEmailService) {
        resolvedEmailService = getEmailService();
      }
      const dispatch = await resolvedEmailService.sendInvoiceReminderNotification({
        to: recipientEmail,
        invoiceId: summary.id,
        reference: summary.reference,
        merchantBusinessName: rec.merchant?.businessName ?? 'StellarInvoice Merchant',
        customerName: rec.customer?.name ?? null,
        amount: summary.amount,
        amountPaid: summary.amountPaid,
        assetCode: summary.assetCode,
        dueDate: summary.dueDate,
        paymentLink: rec.paymentLink ?? null,
      });

      if (dispatch.sent) {
        emailsSent += 1;
      } else {
        emailsFailed += 1;
      }
    }
  }

  if (summaries.length === 0) {
    log.debug(
      { checkedAt: now.toISOString(), windowEnd: windowEnd.toISOString() },
      'No invoices approaching due date within reminder window',
    );
  }

  return {
    reminderCount: summaries.length,
    emailsSent,
    emailsFailed,
    windowEnd,
    invoices: summaries,
  };
}
