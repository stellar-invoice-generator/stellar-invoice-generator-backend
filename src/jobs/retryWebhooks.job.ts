/**
 * @file src/jobs/retryWebhooks.job.ts
 * @summary Background job to retry pending webhook deliveries with exponential backoff
 *          (1m, 5m, 15m, 1h) and dead-letter marking after MAX_WEBHOOK_ATTEMPTS.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma.js';
import {
  defaultWebhookEndpointStore,
  deliverWebhookPayload,
  extractDeliveryMetadata,
  getNextRetryDelayMs,
  MAX_WEBHOOK_ATTEMPTS,
  WebhookServiceDependencies,
} from '../modules/webhooks/webhooks.service.js';
import { WebhookDeliveryMetadata, WebhookStatus } from '../types/index.js';
import { logger } from '../utils/logger.util.js';

export interface RetryWebhooksJobOptions extends WebhookServiceDependencies {
  batchSize?: number;
  log?: Pick<typeof logger, 'info' | 'warn' | 'debug'>;
}

export interface RetryWebhooksJobResult {
  processedCount: number;
  deliveredCount: number;
  rescheduledCount: number;
  deadLetteredCount: number;
  skippedCount: number;
  checkedAt: Date;
}

/**
 * Scans PENDING WebhookEvent records with attempts < MAX_WEBHOOK_ATTEMPTS whose
 * nextRetryAt timestamp is due, re-attempts signed delivery with SSRF enforcement,
 * and either marks them DELIVERED, schedules the next exponential backoff retry
 * (1m, 5m, 15m, 1h), or marks them FAILED (dead-letter) once max attempts are exhausted.
 */
export async function runRetryWebhooksJob(
  now: Date = new Date(),
  db: typeof prisma = prisma,
  options: RetryWebhooksJobOptions = {},
): Promise<RetryWebhooksJobResult> {
  const batchSize = options.batchSize ?? 50;
  const store = options.endpointStore ?? defaultWebhookEndpointStore;
  const log = options.log ?? logger;

  const pendingEvents = await db.webhookEvent.findMany({
    where: {
      deliveryStatus: 'PENDING',
      attempts: { lt: MAX_WEBHOOK_ATTEMPTS },
    },
    orderBy: { createdAt: 'asc' },
    take: batchSize,
  });

  let processedCount = 0;
  let deliveredCount = 0;
  let rescheduledCount = 0;
  let deadLetteredCount = 0;
  let skippedCount = 0;

  for (const event of pendingEvents) {
    const rawPayload = (event.payload ?? {}) as Record<string, unknown>;
    const meta = extractDeliveryMetadata(rawPayload);

    if (!meta || meta.deadLetter) {
      skippedCount += 1;
      continue;
    }

    if (meta.nextRetryAt) {
      const nextRetryDate = new Date(meta.nextRetryAt);
      if (
        !Number.isNaN(nextRetryDate.getTime()) &&
        nextRetryDate.getTime() > now.getTime()
      ) {
        skippedCount += 1;
        continue;
      }
    }

    processedCount += 1;
    const endpoint = await store.findById(meta.endpointId);
    const eventData = (rawPayload.data ?? {}) as Record<string, unknown>;

    const nextAttempts = event.attempts + 1;

    if (!endpoint || !endpoint.active) {
      const deadMeta: WebhookDeliveryMetadata = {
        ...meta,
        nextRetryAt: null,
        deadLetter: true,
        lastError: 'Target webhook endpoint no longer exists or is inactive',
        lastStatusCode: null,
        lastAttemptAt: now.toISOString(),
        deliveredAt: null,
      };

      await db.webhookEvent.update({
        where: { id: event.id },
        data: {
          deliveryStatus: 'FAILED',
          attempts: nextAttempts,
          payload: {
            data: eventData,
            _delivery: deadMeta,
          } as unknown as Prisma.InputJsonValue,
        },
      });

      deadLetteredCount += 1;
      log.warn(
        { eventId: event.id, endpointId: meta.endpointId },
        'Dead-lettered webhook event because endpoint is missing or inactive',
      );
      continue;
    }

    const delivery = await deliverWebhookPayload(
      {
        url: endpoint.url,
        secret: endpoint.signingSecret,
        eventId: event.id,
        eventType: event.eventType,
        payload: eventData,
      },
      {
        ...options,
        now: () => now,
      },
    );

    if (delivery.delivered) {
      const deliveredMeta: WebhookDeliveryMetadata = {
        ...meta,
        url: endpoint.url,
        nextRetryAt: null,
        deadLetter: false,
        lastError: null,
        lastStatusCode: delivery.statusCode,
        lastAttemptAt: now.toISOString(),
        deliveredAt: now.toISOString(),
      };

      await db.webhookEvent.update({
        where: { id: event.id },
        data: {
          deliveryStatus: 'DELIVERED',
          attempts: nextAttempts,
          payload: {
            data: eventData,
            _delivery: deliveredMeta,
          } as unknown as Prisma.InputJsonValue,
        },
      });

      deliveredCount += 1;
      log.info(
        { eventId: event.id, attempts: nextAttempts, statusCode: delivery.statusCode },
        'Webhook retry delivery succeeded',
      );
      continue;
    }

    const retryDelayMs = getNextRetryDelayMs(nextAttempts);
    const isDeadLetter = retryDelayMs === null;
    const nextStatus: WebhookStatus = isDeadLetter ? 'FAILED' : 'PENDING';

    const updatedMeta: WebhookDeliveryMetadata = {
      ...meta,
      url: endpoint.url,
      nextRetryAt:
        retryDelayMs !== null
          ? new Date(now.getTime() + retryDelayMs).toISOString()
          : null,
      deadLetter: isDeadLetter,
      lastError: delivery.error,
      lastStatusCode: delivery.statusCode,
      lastAttemptAt: now.toISOString(),
      deliveredAt: null,
    };

    await db.webhookEvent.update({
      where: { id: event.id },
      data: {
        deliveryStatus: nextStatus,
        attempts: nextAttempts,
        payload: {
          data: eventData,
          _delivery: updatedMeta,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    if (isDeadLetter) {
      deadLetteredCount += 1;
      log.warn(
        {
          eventId: event.id,
          attempts: nextAttempts,
          error: delivery.error,
        },
        'Webhook event exceeded max attempts and was marked dead-letter (FAILED)',
      );
    } else {
      rescheduledCount += 1;
      log.debug(
        {
          eventId: event.id,
          attempts: nextAttempts,
          nextRetryAt: updatedMeta.nextRetryAt,
        },
        'Webhook retry failed; rescheduled with exponential backoff',
      );
    }
  }

  return {
    processedCount,
    deliveredCount,
    rescheduledCount,
    deadLetteredCount,
    skippedCount,
    checkedAt: now,
  };
}
