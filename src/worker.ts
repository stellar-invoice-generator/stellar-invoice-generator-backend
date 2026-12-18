/**
 * @file src/worker.ts
 * @summary Background worker process entry point (Listener, Reconciler, Maintenance Jobs).
 * 
 * Purpose:
 *   [Step 95] Runs independently from the HTTP server process for fault isolation.
 *   - Connects Prisma and starts StellarPaymentListener.
 *   - Schedules ReconcilerService.runSweep() on RECONCILER_INTERVAL_MS.
 *   - Schedules runExpireInvoicesJob() and runRemindersJob() on EXPIRY_JOB_INTERVAL_MS.
 * 
 * Inputs:
 *   - envConfig from config/env.ts, Prisma lifecycle hooks, listener, reconciler, and jobs.
 * 
 * Outputs:
 *   - BackgroundWorker instance managing active stream and job timers.
 * 
 * Interacting Modules:
 *   - stellar/listener, stellar/reconciler, jobs/expireInvoices.job.ts, jobs/reminders.job.ts.
 */

import { envConfig } from './config/env.js';
import { connectPrisma } from './config/prisma.js';
import { runExpireInvoicesJob } from './jobs/expireInvoices.job.js';
import { runRemindersJob } from './jobs/reminders.job.js';
import { StellarPaymentListener } from './stellar/listener/listener.service.js';
import { ReconcilerService } from './stellar/reconciler/reconciler.service.js';
import { logger } from './utils/logger.util.js';

export interface WorkerDependencies {
  connectDb?: () => Promise<void>;
  listener?: Pick<StellarPaymentListener, 'start' | 'stop' | 'getStatus'>;
  reconciler?: Pick<ReconcilerService, 'runSweep'>;
  expireInvoicesJob?: () => Promise<unknown>;
  remindersJob?: () => Promise<unknown>;
  reconcilerIntervalMs?: number;
  expiryJobIntervalMs?: number;
}

/**
 * Step 95: Background worker orchestrating the live payment listener,
 * fallback reconciler sweeps, and invoice maintenance jobs.
 */
export class BackgroundWorker {
  private readonly connectDb: () => Promise<void>;
  private readonly listener: Pick<StellarPaymentListener, 'start' | 'stop' | 'getStatus'>;
  private readonly reconciler: Pick<ReconcilerService, 'runSweep'>;
  private readonly expireInvoicesJob: () => Promise<unknown>;
  private readonly remindersJob: () => Promise<unknown>;
  private readonly reconcilerIntervalMs: number;
  private readonly expiryJobIntervalMs: number;

  private reconcilerTimer: ReturnType<typeof setInterval> | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(deps: WorkerDependencies = {}) {
    this.connectDb = deps.connectDb ?? connectPrisma;
    this.listener = deps.listener ?? new StellarPaymentListener();
    this.reconciler = deps.reconciler ?? new ReconcilerService();
    this.expireInvoicesJob = deps.expireInvoicesJob ?? (() => runExpireInvoicesJob());
    this.remindersJob = deps.remindersJob ?? (() => runRemindersJob());
    this.reconcilerIntervalMs = deps.reconcilerIntervalMs ?? envConfig.RECONCILER_INTERVAL_MS;
    this.expiryJobIntervalMs = deps.expiryJobIntervalMs ?? envConfig.EXPIRY_JOB_INTERVAL_MS;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    await this.connectDb();
    await this.listener.start();

    this.reconcilerTimer = setInterval(() => {
      this.reconciler.runSweep().catch((err: unknown) => {
        logger.error({ err }, 'Scheduled reconciler sweep failed');
      });
    }, this.reconcilerIntervalMs);

    this.maintenanceTimer = setInterval(() => {
      this.expireInvoicesJob().catch((err: unknown) => {
        logger.error({ err }, 'Scheduled expireInvoices job failed');
      });
      this.remindersJob().catch((err: unknown) => {
        logger.error({ err }, 'Scheduled reminders job failed');
      });
    }, this.expiryJobIntervalMs);

    this.running = true;
    logger.info(
      {
        reconcilerIntervalMs: this.reconcilerIntervalMs,
        expiryJobIntervalMs: this.expiryJobIntervalMs,
      },
      'StellarInvoice background worker started',
    );
  }

  isRunning(): boolean {
    return this.running;
  }

  stopTimers(): void {
    if (this.reconcilerTimer) {
      clearInterval(this.reconcilerTimer);
      this.reconcilerTimer = null;
    }
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.running = false;
  }
}

export async function startWorker(deps?: WorkerDependencies): Promise<BackgroundWorker> {
  const worker = new BackgroundWorker(deps);
  await worker.start();
  return worker;
}
