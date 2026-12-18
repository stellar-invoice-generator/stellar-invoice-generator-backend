/**
 * @file src/modules/dashboard/dashboard.service.ts
 * @summary Business logic for merchant dashboard statistics and financial aggregations.
 * 
 * Purpose:
 *   [Step 97] Aggregates earned revenue, pending receivable balances, and overdue invoice
 *   metrics strictly scoped to the authenticated merchantId using exact Decimal.js precision
 *   (overall and grouped by Stellar asset code).
 * 
 * Inputs:
 *   - Authenticated merchantId (UUID), reference timestamp, and PrismaClient.
 * 
 * Outputs:
 *   - DashboardStatsDTO with 7-decimal string totals, status counts, and per-asset breakdown.
 * 
 * Interacting Modules:
 *   - config/prisma.ts, utils/amount.util.ts, middleware/errorHandler.middleware.ts.
 *   - Called by dashboard.controller.ts.
 */

import Decimal from 'decimal.js';
import { prisma } from '../../config/prisma.js';
import { BadRequestError } from '../../middleware/errorHandler.middleware.js';
import { InvoiceStatus } from '../../types/index.js';
import {
  calculateRemainingBalance,
  formatStellarAmount,
  toDecimal,
} from '../../utils/amount.util.js';

export interface AssetMetricsBreakdown {
  assetCode: string;
  earned: string;
  pending: string;
  overdue: string;
}

export interface DashboardStatsDTO {
  merchantId: string;
  totalInvoices: number;
  paidCount: number;
  pendingCount: number;
  overdueCount: number;
  cancelledCount: number;
  earnedTotal: string;
  pendingTotal: string;
  overdueTotal: string;
  byAsset: Record<string, AssetMetricsBreakdown>;
}

interface DashboardInvoiceRow {
  amount: { toString(): string } | string | number;
  amountPaid: { toString(): string } | string | number;
  assetCode: string;
  status: InvoiceStatus;
  dueDate: Date;
}

/**
 * Step 97: Computes exact Decimal dashboard statistics (earned, pending, overdue)
 * strictly scoped to the owning merchantId.
 */
export async function getDashboardStats(
  merchantId: string,
  now: Date = new Date(),
  client: Pick<typeof prisma, 'invoice'> = prisma,
): Promise<DashboardStatsDTO> {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required for dashboard statistics.');
  }

  const scopedMerchantId = merchantId.trim();
  const invoices = (await client.invoice.findMany({
    where: { merchantId: scopedMerchantId },
    select: {
      amount: true,
      amountPaid: true,
      assetCode: true,
      status: true,
      dueDate: true,
    },
  })) as unknown as DashboardInvoiceRow[];

  let paidCount = 0;
  let pendingCount = 0;
  let overdueCount = 0;
  let cancelledCount = 0;

  let earnedAcc = new Decimal(0);
  let pendingAcc = new Decimal(0);
  let overdueAcc = new Decimal(0);

  const assetAccumulators = new Map<
    string,
    { earned: Decimal; pending: Decimal; overdue: Decimal }
  >();

  const getAssetBucket = (rawCode: string) => {
    const code = rawCode.trim().toUpperCase();
    let bucket = assetAccumulators.get(code);
    if (!bucket) {
      bucket = {
        earned: new Decimal(0),
        pending: new Decimal(0),
        overdue: new Decimal(0),
      };
      assetAccumulators.set(code, bucket);
    }
    return { code, bucket };
  };

  for (const inv of invoices) {
    const { bucket } = getAssetBucket(inv.assetCode);
    const paidDec = toDecimal(inv.amountPaid.toString());
    const remainingRaw = calculateRemainingBalance(
      inv.amount.toString(),
      inv.amountPaid.toString(),
    );
    const remainingDec = remainingRaw.gt(0) ? remainingRaw : new Decimal(0);

    if (inv.status === 'CANCELLED') {
      cancelledCount += 1;
      continue;
    }

    // Earned revenue includes all settled payments on non-cancelled invoices
    earnedAcc = earnedAcc.plus(paidDec);
    bucket.earned = bucket.earned.plus(paidDec);

    if (inv.status === 'PAID' || inv.status === 'OVERPAID') {
      paidCount += 1;
      continue;
    }

    const isOverdue =
      inv.status === 'EXPIRED' ||
      ((inv.status === 'PENDING' || inv.status === 'PARTIALLY_PAID') && inv.dueDate < now);

    if (isOverdue) {
      overdueCount += 1;
      overdueAcc = overdueAcc.plus(remainingDec);
      bucket.overdue = bucket.overdue.plus(remainingDec);
    } else {
      pendingCount += 1;
      pendingAcc = pendingAcc.plus(remainingDec);
      bucket.pending = bucket.pending.plus(remainingDec);
    }
  }

  const byAsset: Record<string, AssetMetricsBreakdown> = {};
  for (const [assetCode, bucket] of assetAccumulators.entries()) {
    byAsset[assetCode] = {
      assetCode,
      earned: formatStellarAmount(bucket.earned),
      pending: formatStellarAmount(bucket.pending),
      overdue: formatStellarAmount(bucket.overdue),
    };
  }

  return {
    merchantId: scopedMerchantId,
    totalInvoices: invoices.length,
    paidCount,
    pendingCount,
    overdueCount,
    cancelledCount,
    earnedTotal: formatStellarAmount(earnedAcc),
    pendingTotal: formatStellarAmount(pendingAcc),
    overdueTotal: formatStellarAmount(overdueAcc),
    byAsset,
  };
}
