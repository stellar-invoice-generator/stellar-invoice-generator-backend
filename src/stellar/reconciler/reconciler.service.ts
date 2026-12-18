/**
 * @file src/stellar/reconciler/reconciler.service.ts
 * @summary Periodic fallback payment reconciler and safety net.
 * 
 * Purpose:
 *   - [Step 91] Queries recent ledger payment operations on the receiving wallet via IChainReader.
 *   - Serves as the high-availability safety net for the live SSE payment listener,
 *     catching any operations dropped during network blips, restarts, or SSE disconnects.
 * 
 * Inputs:
 *   - IChainReader, accountAddress, and sweep limit.
 * 
 * Outputs:
 *   - ReconcilerSweepSummary detailing fetched, skipped, and settled operations.
 * 
 * Interacting Modules:
 *   - Consumes stellar/chainReader/index.ts.
 *   - Scheduled by src/worker.ts.
 */

import { envConfig } from '../../config/env.js';
import { logger } from '../../utils/logger.util.js';
import { getChainReader, IChainReader, NormalizedChainPayment } from '../chainReader/index.js';

export const DEFAULT_RECONCILER_LIMIT = 50;

export interface ReconcilerServiceOptions {
  chainReader?: IChainReader;
  accountAddress?: string;
  limit?: number;
}

export interface ReconcilerSweepSummary {
  accountAddress: string;
  fetchedCount: number;
  alreadyProcessedCount: number;
  newlySettledCount: number;
  payments: NormalizedChainPayment[];
}

/**
 * Step 91: Periodic fallback reconciler querying recent ledger operations.
 */
export class ReconcilerService {
  private readonly chainReader: IChainReader;
  private readonly accountAddress: string;
  private readonly limit: number;
  private isSweeping = false;

  constructor(options: ReconcilerServiceOptions = {}) {
    this.chainReader = options.chainReader ?? getChainReader();
    this.accountAddress = options.accountAddress ?? envConfig.PLATFORM_WALLET_PUBLIC_ADDRESS;
    this.limit = options.limit ?? DEFAULT_RECONCILER_LIMIT;
  }

  /**
   * Step 91: Queries recent historical payments for the configured receiving wallet.
   */
  async runSweep(limitOverride?: number): Promise<ReconcilerSweepSummary> {
    if (this.isSweeping) {
      logger.debug({ accountAddress: this.accountAddress }, 'Reconciler sweep already in progress; skipping overlap');
      return {
        accountAddress: this.accountAddress,
        fetchedCount: 0,
        alreadyProcessedCount: 0,
        newlySettledCount: 0,
        payments: [],
      };
    }

    this.isSweeping = true;
    try {
      const effectiveLimit = limitOverride ?? this.limit;
      const recentPayments = await this.chainReader.fetchRecentPayments(
        this.accountAddress,
        effectiveLimit,
      );

      // Process oldest-to-newest so multi-part payments settle chronologically
      const chronologicalPayments = [...recentPayments].reverse();

      logger.info(
        {
          accountAddress: this.accountAddress,
          fetchedCount: chronologicalPayments.length,
        },
        'Reconciler fetched recent ledger payments',
      );

      return {
        accountAddress: this.accountAddress,
        fetchedCount: chronologicalPayments.length,
        alreadyProcessedCount: 0,
        newlySettledCount: 0,
        payments: chronologicalPayments,
      };
    } finally {
      this.isSweeping = false;
    }
  }
}
