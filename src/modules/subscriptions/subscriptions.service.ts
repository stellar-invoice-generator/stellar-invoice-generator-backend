/**
 * @file src/modules/subscriptions/subscriptions.service.ts
 * @summary Business logic for recurring subscription lifecycle management and cadence math.
 *
 * Purpose:
 *   - Calculates next billing dates across WEEKLY, MONTHLY, and YEARLY cadences with UTC month-end clamping.
 *   - Implements tenant-scoped subscription CRUD: create, list, getById, pause, resume, cancel.
 *
 * Inputs:
 *   - merchantId, CreateSubscriptionDTO, ListSubscriptionsFilter, subscriptionId, PrismaClient.
 *
 * Outputs:
 *   - SubscriptionDTO, PaginatedResult<SubscriptionDTO>, next billing Date.
 *
 * Interacting Modules:
 *   - config/prisma.ts, schemas/index.ts, middleware/errorHandler.middleware.ts, utils/amount.util.ts.
 */

import { prisma } from '../../config/prisma.js';
import { formatZodValidationErrors } from '../../middleware/validate.middleware.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../middleware/errorHandler.middleware.js';
import {
  CreateSubscriptionSchema,
  ListSubscriptionsQuerySchema,
} from '../../schemas/index.js';
import {
  CreateSubscriptionDTO,
  PaginatedResult,
  SubscriptionCadence,
  SubscriptionDTO,
  SubscriptionStatus,
} from '../../types/index.js';
import { formatStellarAmount, toDecimal } from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';

export interface ListSubscriptionsFilter {
  status?: SubscriptionStatus;
  cadence?: SubscriptionCadence;
  page?: number;
  limit?: number;
}

export interface SubscriptionRecord {
  id: string;
  merchantId: string;
  customerId: string | null;
  cadence: SubscriptionCadence;
  status: SubscriptionStatus;
  amount: { toString(): string } | string | number;
  assetCode: string;
  assetIssuer: string | null;
  description: string;
  dueDays: number;
  nextBillingDate: Date;
  currentCycleNumber: number;
  lastBilledAt: Date | null;
  pausedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function assertMerchantId(merchantId: string): string {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required for subscription operations.');
  }
  return merchantId.trim();
}

function assertSubscriptionId(subscriptionId: string): string {
  if (!subscriptionId || typeof subscriptionId !== 'string' || subscriptionId.trim() === '') {
    throw new BadRequestError('Subscription ID is required.');
  }
  return subscriptionId.trim();
}

export function toSubscriptionDTO(record: SubscriptionRecord): SubscriptionDTO {
  return {
    id: record.id,
    merchantId: record.merchantId,
    customerId: record.customerId,
    cadence: record.cadence,
    status: record.status,
    amount: formatStellarAmount(record.amount.toString()),
    assetCode: record.assetCode,
    assetIssuer: record.assetIssuer,
    description: record.description,
    dueDays: record.dueDays,
    nextBillingDate: record.nextBillingDate,
    currentCycleNumber: record.currentCycleNumber,
    lastBilledAt: record.lastBilledAt,
    pausedAt: record.pausedAt,
    cancelledAt: record.cancelledAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Advances a UTC billing date by one cadence interval.
 * Clamps end-of-month dates (e.g. Jan 31 + MONTHLY -> Feb 28/29; Feb 29 + YEARLY -> Feb 28).
 */
export function advanceBillingDate(from: Date, cadence: SubscriptionCadence): Date {
  const year = from.getUTCFullYear();
  const month = from.getUTCMonth();
  const day = from.getUTCDate();
  const hours = from.getUTCHours();
  const minutes = from.getUTCMinutes();
  const seconds = from.getUTCSeconds();
  const ms = from.getUTCMilliseconds();

  if (cadence === 'WEEKLY') {
    return new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000);
  }

  if (cadence === 'MONTHLY') {
    const targetMonthIndex = month + 1;
    const targetYear = year + Math.floor(targetMonthIndex / 12);
    const normalizedMonth = targetMonthIndex % 12;
    const lastDayOfTargetMonth = new Date(
      Date.UTC(targetYear, normalizedMonth + 1, 0),
    ).getUTCDate();
    const clampedDay = Math.min(day, lastDayOfTargetMonth);
    return new Date(
      Date.UTC(targetYear, normalizedMonth, clampedDay, hours, minutes, seconds, ms),
    );
  }

  // YEARLY
  const targetYear = year + 1;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetYear, month + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  return new Date(
    Date.UTC(targetYear, month, clampedDay, hours, minutes, seconds, ms),
  );
}

/**
 * Creates a new recurring subscription in ACTIVE status strictly scoped to merchantId.
 */
export async function createSubscription(
  merchantId: string,
  dto: CreateSubscriptionDTO,
  client: typeof prisma = prisma,
  now: Date = new Date(),
): Promise<SubscriptionDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);

  const parsed = CreateSubscriptionSchema.safeParse(dto);
  if (!parsed.success) {
    throw new BadRequestError(
      'Invalid subscription payload',
      formatZodValidationErrors(parsed.error),
    );
  }

  const merchant = await client.merchant.findUnique({
    where: { id: scopedMerchantId },
  });
  if (!merchant) {
    throw new NotFoundError('Owning merchant profile not found.');
  }

  if (parsed.data.customerId) {
    const customer = await client.customer.findFirst({
      where: {
        id: parsed.data.customerId,
        merchantId: scopedMerchantId,
      },
    });
    if (!customer) {
      throw new NotFoundError('Customer not found for this merchant.');
    }
  }

  const isNative =
    parsed.data.assetCode === 'XLM' || parsed.data.assetCode === 'NATIVE';
  const normalizedAssetIssuer = isNative
    ? null
    : (parsed.data.assetIssuer ?? null);
  const formattedAmount = formatStellarAmount(toDecimal(parsed.data.amount));
  const nextBillingDate = parsed.data.startDate
    ? new Date(parsed.data.startDate)
    : now;

  const created = await client.subscription.create({
    data: {
      merchantId: scopedMerchantId,
      customerId: parsed.data.customerId ?? null,
      cadence: parsed.data.cadence,
      status: 'ACTIVE',
      amount: formattedAmount,
      assetCode: parsed.data.assetCode,
      assetIssuer: normalizedAssetIssuer,
      description: parsed.data.description,
      dueDays: parsed.data.dueDays,
      nextBillingDate,
      currentCycleNumber: 0,
    },
  });

  logger.info(
    {
      merchantId: scopedMerchantId,
      subscriptionId: created.id,
      cadence: created.cadence,
      assetCode: created.assetCode,
    },
    'Recurring subscription created in ACTIVE status',
  );

  return toSubscriptionDTO(created as unknown as SubscriptionRecord);
}

/**
 * Lists subscriptions for a merchant with optional status/cadence filtering and pagination.
 */
export async function listSubscriptions(
  merchantId: string,
  filter: ListSubscriptionsFilter = {},
  client: typeof prisma = prisma,
): Promise<PaginatedResult<SubscriptionDTO>> {
  const scopedMerchantId = assertMerchantId(merchantId);

  const parsedFilter = ListSubscriptionsQuerySchema.safeParse(filter);
  if (!parsedFilter.success) {
    throw new BadRequestError(
      'Invalid subscription filter parameters',
      formatZodValidationErrors(parsedFilter.error),
    );
  }

  const { page, limit, status, cadence } = parsedFilter.data;
  const skip = (page - 1) * limit;
  const where = {
    merchantId: scopedMerchantId,
    ...(status ? { status } : {}),
    ...(cadence ? { cadence } : {}),
  };

  const [records, total] = await Promise.all([
    client.subscription.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    client.subscription.count({ where }),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  return {
    items: (records as unknown as SubscriptionRecord[]).map(toSubscriptionDTO),
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

/**
 * Retrieves a single subscription strictly scoped to the owning merchantId.
 */
export async function getSubscriptionById(
  merchantId: string,
  subscriptionId: string,
  client: typeof prisma = prisma,
): Promise<SubscriptionDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);
  const scopedSubId = assertSubscriptionId(subscriptionId);

  const record = await client.subscription.findFirst({
    where: {
      id: scopedSubId,
      merchantId: scopedMerchantId,
    },
  });

  if (!record) {
    throw new NotFoundError('Subscription not found.');
  }

  return toSubscriptionDTO(record as unknown as SubscriptionRecord);
}

/**
 * Pauses an ACTIVE or PAST_DUE subscription so no new billing cycles are generated.
 */
export async function pauseSubscription(
  merchantId: string,
  subscriptionId: string,
  client: typeof prisma = prisma,
  now: Date = new Date(),
): Promise<SubscriptionDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);
  const scopedSubId = assertSubscriptionId(subscriptionId);

  const existing = await client.subscription.findFirst({
    where: {
      id: scopedSubId,
      merchantId: scopedMerchantId,
    },
  });

  if (!existing) {
    throw new NotFoundError('Subscription not found.');
  }

  if (existing.status === 'PAUSED' || existing.status === 'CANCELLED') {
    throw new ConflictError(
      `Cannot pause subscription with status "${existing.status}".`,
    );
  }

  const updated = await client.subscription.update({
    where: { id: scopedSubId },
    data: {
      status: 'PAUSED',
      pausedAt: now,
    },
  });

  logger.info(
    { merchantId: scopedMerchantId, subscriptionId: scopedSubId },
    'Subscription paused',
  );

  return toSubscriptionDTO(updated as unknown as SubscriptionRecord);
}

/**
 * Resumes a PAUSED subscription back to ACTIVE status.
 */
export async function resumeSubscription(
  merchantId: string,
  subscriptionId: string,
  client: typeof prisma = prisma,
  now: Date = new Date(),
): Promise<SubscriptionDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);
  const scopedSubId = assertSubscriptionId(subscriptionId);

  const existing = await client.subscription.findFirst({
    where: {
      id: scopedSubId,
      merchantId: scopedMerchantId,
    },
  });

  if (!existing) {
    throw new NotFoundError('Subscription not found.');
  }

  if (existing.status !== 'PAUSED') {
    throw new ConflictError(
      `Cannot resume subscription with status "${existing.status}". Only PAUSED subscriptions can be resumed.`,
    );
  }

  const nextBillingDate =
    existing.nextBillingDate.getTime() < now.getTime()
      ? now
      : existing.nextBillingDate;

  const updated = await client.subscription.update({
    where: { id: scopedSubId },
    data: {
      status: 'ACTIVE',
      pausedAt: null,
      nextBillingDate,
    },
  });

  logger.info(
    { merchantId: scopedMerchantId, subscriptionId: scopedSubId },
    'Subscription resumed',
  );

  return toSubscriptionDTO(updated as unknown as SubscriptionRecord);
}

/**
 * Permanently cancels a subscription. Already-cancelled subscriptions return 409 Conflict.
 */
export async function cancelSubscription(
  merchantId: string,
  subscriptionId: string,
  client: typeof prisma = prisma,
  now: Date = new Date(),
): Promise<SubscriptionDTO> {
  const scopedMerchantId = assertMerchantId(merchantId);
  const scopedSubId = assertSubscriptionId(subscriptionId);

  const existing = await client.subscription.findFirst({
    where: {
      id: scopedSubId,
      merchantId: scopedMerchantId,
    },
  });

  if (!existing) {
    throw new NotFoundError('Subscription not found.');
  }

  if (existing.status === 'CANCELLED') {
    throw new ConflictError('Subscription is already cancelled.');
  }

  const updated = await client.subscription.update({
    where: { id: scopedSubId },
    data: {
      status: 'CANCELLED',
      cancelledAt: now,
    },
  });

  logger.info(
    { merchantId: scopedMerchantId, subscriptionId: scopedSubId },
    'Subscription cancelled',
  );

  return toSubscriptionDTO(updated as unknown as SubscriptionRecord);
}
