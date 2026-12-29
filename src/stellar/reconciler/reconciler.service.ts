/**
 * @file src/stellar/reconciler/reconciler.service.ts
 * @summary Periodic fallback payment reconciler and safety net.
 * 
 * Purpose:
 *   - [Step 91] Queries recent ledger payment operations on the receiving wallet via IChainReader.
 *   - [Step 92] Filters out already-persisted (txHash, operationIndex) payments and routes
 *     any missed operations through the atomic matcher/settlement pipeline.
 * 
 * Inputs:
 *   - IChainReader, PrismaClient, accountAddress, and sweep limit.
 * 
 * Outputs:
 *   - ReconcilerSweepSummary detailing fetched, skipped, and newly settled operations.
 * 
 * Interacting Modules:
 *   - Consumes stellar/chainReader/index.ts and stellar/listener/listener.service.ts.
 *   - Scheduled by src/worker.ts.
 */

import { envConfig } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { logger } from '../../utils/logger.util.js';
import { observeReconcilerSweepDuration } from '../../utils/metrics.util.js';
import { getChainReader, IChainReader, NormalizedChainPayment } from '../chainReader/index.js';
import {
  isPaymentAlreadyProcessed,
  processIncomingPayment,
} from '../listener/listener.service.js';

export const DEFAULT_RECONCILER_LIMIT = 50;
export const RECONCILER_STREAM_NAME = 'reconciler_payments_sweep';

export interface ReconcilerServiceOptions {
  chainReader?: IChainReader;
  prismaClient?: typeof prisma;
  accountAddress?: string;
  limit?: number;
  streamName?: string;
}

export interface ReconcilerSweepSummary {
  accountAddress: string;
  fetchedCount: number;
  alreadyProcessedCount: number;
  newlySettledCount: number;
  payments: NormalizedChainPayment[];
}

/**
 * Step 91 & 92: Periodic fallback reconciler querying recent ledger operations,
 * filtering already-persisted payments, and settling missed operations idempotently.
 */
export class ReconcilerService {
  private readonly chainReader: IChainReader;
  private readonly client: typeof prisma;
  private readonly accountAddress: string;
  private readonly limit: number;
  private readonly streamName: string;
  private isSweeping = false;

  constructor(options: ReconcilerServiceOptions = {}) {
    this.chainReader = options.chainReader ?? getChainReader();
    this.client = options.prismaClient ?? prisma;
    this.accountAddress = options.accountAddress ?? envConfig.PLATFORM_WALLET_PUBLIC_ADDRESS;
    this.limit = options.limit ?? DEFAULT_RECONCILER_LIMIT;
    this.streamName = options.streamName ?? RECONCILER_STREAM_NAME;
  }

  /**
   * Step 91 & 92: Queries recent historical payments, skips already-recorded
   * (txHash, operationIndex) entries, and settles missed operations.
   */
  async runSweep(limitOverride?: number): Promise<ReconcilerSweepSummary> {
    if (this.isSweeping) {
      logger.debug(
        { accountAddress: this.accountAddress },
        'Reconciler sweep already in progress; skipping overlap',
      );
      return {
        accountAddress: this.accountAddress,
        fetchedCount: 0,
        alreadyProcessedCount: 0,
        newlySettledCount: 0,
        payments: [],
      };
    }

    this.isSweeping = true;
    const sweepStartedAt = process.hrtime.bigint();
    try {
      const effectiveLimit = limitOverride ?? this.limit;
      const recentPayments = await this.chainReader.fetchRecentPayments(
        this.accountAddress,
        effectiveLimit,
      );

      // Process oldest-to-newest so multi-part payments settle chronologically
      const chronologicalPayments = [...recentPayments].reverse();

      let alreadyProcessedCount = 0;
      let newlySettledCount = 0;
      const missedPayments: NormalizedChainPayment[] = [];

      for (const payment of chronologicalPayments) {
        const exists = await isPaymentAlreadyProcessed(
          payment.txHash,
          payment.operationIndex,
          this.client,
        );
        if (exists) {
          alreadyProcessedCount += 1;
          continue;
        }

        const outcome = await processIncomingPayment(
          payment,
          this.streamName,
          this.client,
        );
        if (outcome.status === 'settled') {
          newlySettledCount += 1;
          missedPayments.push(payment);
        } else {
          alreadyProcessedCount += 1;
        }
      }

      logger.info(
        {
          accountAddress: this.accountAddress,
          fetchedCount: chronologicalPayments.length,
          alreadyProcessedCount,
          newlySettledCount,
        },
        'Reconciler sweep completed',
      );

      return {
        accountAddress: this.accountAddress,
        fetchedCount: chronologicalPayments.length,
        alreadyProcessedCount,
        newlySettledCount,
        payments: chronologicalPayments,
      };
    } finally {
      const elapsedSeconds = Number(process.hrtime.bigint() - sweepStartedAt) / 1e9;
      observeReconcilerSweepDuration(elapsedSeconds);
      this.isSweeping = false;
    }
  }
}
