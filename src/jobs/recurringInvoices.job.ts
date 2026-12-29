/**
 * @file src/jobs/recurringInvoices.job.ts
 * @summary Background job for idempotent recurring invoice generation and PAST_DUE subscription tracking.
 *
 * Purpose:
 *   1. Transitions ACTIVE subscriptions to PAST_DUE when a generated cycle invoice expires unpaid.
 *   2. Generates next-cycle PENDING invoices with SEP-7 payment links for ACTIVE subscriptions
 *      whose nextBillingDate <= now, guaranteeing idempotency across retries and concurrent workers
 *      via both pre-check lookup and PostgreSQL unique constraint (subscriptionId, billingCycleNumber).
 *
 * Inputs:
 *   - Reference timestamp `now` (defaults to new Date()), PrismaClient, optional logger.
 *
 * Outputs:
 *   - RecurringInvoicesJobResult summarizing generated invoices, skipped duplicates, and PAST_DUE transitions.
 *
 * Interacting Modules:
 *   - config/prisma.ts, modules/subscriptions/subscriptions.service.ts,
 *     modules/invoices/invoices.service.ts, stellar/paymentUri/paymentUri.service.ts.
 */

import { prisma } from '../config/prisma.js';
import { generateUniqueReference } from '../modules/invoices/invoices.service.js';
import { advanceBillingDate } from '../modules/subscriptions/subscriptions.service.js';
import { buildPaymentUri } from '../stellar/paymentUri/paymentUri.service.js';
import { SubscriptionCadence } from '../types/index.js';
import { formatStellarAmount } from '../utils/amount.util.js';
import { logger } from '../utils/logger.util.js';

export interface RecurringInvoicesJobResult {
  checkedAt: Date;
  generatedCount: number;
  skippedDuplicateCount: number;
  pastDueCount: number;
  generatedInvoiceIds: string[];
  pastDueSubscriptionIds: string[];
}

export interface RecurringJobLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  debug: (obj: Record<string, unknown>, msg: string) => void;
}

interface DueSubscriptionRecord {
  id: string;
  merchantId: string;
  customerId: string | null;
  cadence: SubscriptionCadence;
  amount: { toString(): string } | string | number;
  assetCode: string;
  assetIssuer: string | null;
  description: string;
  dueDays: number;
  nextBillingDate: Date;
  currentCycleNumber: number;
  merchant: {
    walletAddress: string;
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  return (err as { code?: unknown }).code === 'P2002';
}

function addDaysUtc(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * Transitions ACTIVE subscriptions to PAST_DUE when an unpaid cycle invoice has expired,
 * then idempotently generates next-cycle invoices for ACTIVE subscriptions due at `now`.
 */
export async function runRecurringInvoicesJob(
  now: Date = new Date(),
  client: Pick<typeof prisma, 'subscription' | 'invoice'> = prisma,
  log: RecurringJobLogger = logger,
): Promise<RecurringInvoicesJobResult> {
  const pastDueSubscriptionIds: string[] = [];
  const generatedInvoiceIds: string[] = [];
  let skippedDuplicateCount = 0;

  // Phase 1: Detect ACTIVE subscriptions with an expired unpaid cycle invoice -> mark PAST_DUE
  const expiredCycleSubscriptions = await client.subscription.findMany({
    where: {
      status: 'ACTIVE',
      invoices: {
        some: {
          status: 'EXPIRED',
        },
      },
    },
    select: {
      id: true,
      merchantId: true,
    },
  });

  if (expiredCycleSubscriptions.length > 0) {
    const ids = expiredCycleSubscriptions.map((sub) => sub.id);
    await client.subscription.updateMany({
      where: {
        id: { in: ids },
        status: 'ACTIVE',
      },
      data: {
        status: 'PAST_DUE',
      },
    });
    pastDueSubscriptionIds.push(...ids);
    log.info(
      {
        pastDueCount: ids.length,
        subscriptionIds: ids,
        checkedAt: now.toISOString(),
      },
      'Transitioned subscriptions with expired unpaid cycle invoices to PAST_DUE',
    );
  }

  // Phase 2: Query ACTIVE subscriptions due for billing (nextBillingDate <= now)
  const dueSubscriptions = (await client.subscription.findMany({
    where: {
      status: 'ACTIVE',
      nextBillingDate: { lte: now },
    },
    include: {
      merchant: {
        select: {
          walletAddress: true,
        },
      },
    },
  })) as unknown as DueSubscriptionRecord[];

  for (const sub of dueSubscriptions) {
    const nextCycleNumber = sub.currentCycleNumber + 1;
    const nextCycleBillingDate = advanceBillingDate(
      sub.nextBillingDate,
      sub.cadence,
    );

    // Application-level idempotency check before creating the cycle invoice
    const existingCycleInvoice = await client.invoice.findFirst({
      where: {
        subscriptionId: sub.id,
        billingCycleNumber: nextCycleNumber,
      },
      select: { id: true },
    });

    if (existingCycleInvoice) {
      skippedDuplicateCount += 1;
      await client.subscription.update({
        where: { id: sub.id },
        data: {
          currentCycleNumber: nextCycleNumber,
          lastBilledAt: now,
          nextBillingDate: nextCycleBillingDate,
        },
      });
      log.debug(
        {
          subscriptionId: sub.id,
          billingCycleNumber: nextCycleNumber,
          existingInvoiceId: existingCycleInvoice.id,
        },
        'Skipped duplicate recurring invoice generation for already-billed cycle',
      );
      continue;
    }

    const formattedAmount = formatStellarAmount(sub.amount.toString());
    const reference = await generateUniqueReference(client as typeof prisma);
    const dueDate = addDaysUtc(sub.nextBillingDate, sub.dueDays);
    const cycleDescription = `${sub.description} (Cycle #${nextCycleNumber})`;

    const paymentLink = buildPaymentUri({
      destination: sub.merchant.walletAddress,
      amount: formattedAmount,
      memo: reference,
      assetCode: sub.assetCode,
      assetIssuer: sub.assetIssuer,
      msg: cycleDescription,
    });

    try {
      const createdInvoice = await client.invoice.create({
        data: {
          merchantId: sub.merchantId,
          customerId: sub.customerId,
          subscriptionId: sub.id,
          billingCycleNumber: nextCycleNumber,
          reference,
          amount: formattedAmount,
          amountPaid: '0.0000000',
          assetCode: sub.assetCode,
          assetIssuer: sub.assetIssuer,
          description: cycleDescription,
          dueDate,
          status: 'PENDING',
          paymentLink,
        },
      });

      await client.subscription.update({
        where: { id: sub.id },
        data: {
          currentCycleNumber: nextCycleNumber,
          lastBilledAt: now,
          nextBillingDate: nextCycleBillingDate,
        },
      });

      generatedInvoiceIds.push(createdInvoice.id);
      log.info(
        {
          subscriptionId: sub.id,
          invoiceId: createdInvoice.id,
          reference: createdInvoice.reference,
          billingCycleNumber: nextCycleNumber,
          nextBillingDate: nextCycleBillingDate.toISOString(),
        },
        'Generated recurring cycle invoice',
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        skippedDuplicateCount += 1;
        log.warn(
          {
            subscriptionId: sub.id,
            billingCycleNumber: nextCycleNumber,
          },
          'Concurrent recurring cycle invoice creation blocked by unique constraint',
        );
        continue;
      }
      throw err;
    }
  }

  return {
    checkedAt: now,
    generatedCount: generatedInvoiceIds.length,
    skippedDuplicateCount,
    pastDueCount: pastDueSubscriptionIds.length,
    generatedInvoiceIds,
    pastDueSubscriptionIds,
  };
}
