/**
 * @file src/worker.ts
 * @summary Background worker process entry point (Listener, Reconciler, Maintenance Jobs).
 * 
 * Purpose:
 *   [Step 95] Runs independently from the HTTP server process for fault isolation.
 *   - Connects Prisma and starts StellarPaymentListener.
 *   - Schedules ReconcilerService.runSweep() on RECONCILER_INTERVAL_MS.
 *   - Schedules runExpireInvoicesJob() and runRemindersJob() on EXPIRY_JOB_INTERVAL_MS.
 *   [Step 96] Implements graceful shutdown on SIGINT / SIGTERM closing stream subscriptions,
 *   clearing scheduled intervals, and disconnecting Prisma cleanly.
 * 
 * Inputs:
 *   - envConfig from config/env.ts, Prisma lifecycle hooks, listener, reconciler, and jobs.
 * 
 * Outputs:
 *   - BackgroundWorker instance managing active stream, timers, and signal teardown.
 * 
 * Interacting Modules:
 *   - stellar/listener, stellar/reconciler, jobs/expireInvoices.job.ts, jobs/reminders.job.ts.
 */

import { envConfig } from './config/env.js';
import { connectPrisma, disconnectPrisma } from './config/prisma.js';
import { runExpireInvoicesJob } from './jobs/expireInvoices.job.js';
import { runRemindersJob } from './jobs/reminders.job.js';
import { runRecurringInvoicesJob } from './jobs/recurringInvoices.job.js';
import { StellarPaymentListener } from './stellar/listener/listener.service.js';
import { ReconcilerService } from './stellar/reconciler/reconciler.service.js';
import { logger } from './utils/logger.util.js';

export interface WorkerDependencies {
  connectDb?: () => Promise<void>;
  disconnectDb?: () => Promise<void>;
  listener?: Pick<StellarPaymentListener, 'start' | 'stop' | 'getStatus'>;
  reconciler?: Pick<ReconcilerService, 'runSweep'>;
  expireInvoicesJob?: () => Promise<unknown>;
  remindersJob?: () => Promise<unknown>;
  recurringInvoicesJob?: () => Promise<unknown>;
  reconcilerIntervalMs?: number;
  expiryJobIntervalMs?: number;
}

export interface SignalTarget {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
}

/**
 * Step 95 & 96: Background worker orchestrating the live payment listener,
 * fallback reconciler sweeps, invoice maintenance jobs, and graceful teardown.
 */
export class BackgroundWorker {
  private readonly connectDb: () => Promise<void>;
  private readonly disconnectDb: () => Promise<void>;
  private readonly listener: Pick<StellarPaymentListener, 'start' | 'stop' | 'getStatus'>;
  private readonly reconciler: Pick<ReconcilerService, 'runSweep'>;
  private readonly expireInvoicesJob: () => Promise<unknown>;
  private readonly remindersJob: () => Promise<unknown>;
  private readonly recurringInvoicesJob: () => Promise<unknown>;
  private readonly reconcilerIntervalMs: number;
  private readonly expiryJobIntervalMs: number;

  private reconcilerTimer: ReturnType<typeof setInterval> | null = null;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private shuttingDown = false;

  constructor(deps: WorkerDependencies = {}) {
    this.connectDb = deps.connectDb ?? connectPrisma;
    this.disconnectDb = deps.disconnectDb ?? disconnectPrisma;
    this.listener = deps.listener ?? new StellarPaymentListener();
    this.reconciler = deps.reconciler ?? new ReconcilerService();
    this.expireInvoicesJob = deps.expireInvoicesJob ?? (() => runExpireInvoicesJob());
    this.remindersJob = deps.remindersJob ?? (() => runRemindersJob());
    this.recurringInvoicesJob =
      deps.recurringInvoicesJob ?? (() => runRecurringInvoicesJob());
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
      this.recurringInvoicesJob().catch((err: unknown) => {
        logger.error({ err }, 'Scheduled recurringInvoices job failed');
      });
    }, this.expiryJobIntervalMs);

    this.running = true;
    this.shuttingDown = false;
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

  /**
   * Step 96: Gracefully stops timers, unsubscribes active chain streams,
   * and drains/closes database connections.
   */
  async shutdown(signal?: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    logger.info(
      { signal: signal ?? 'manual' },
      'Shutting down StellarInvoice background worker gracefully',
    );

    this.stopTimers();
    this.listener.stop();
    await this.disconnectDb();

    logger.info('StellarInvoice background worker shutdown complete');
  }
}

/**
 * Step 96: Registers SIGINT and SIGTERM handlers to perform graceful worker shutdown.
 */
export function registerWorkerShutdownHooks(
  worker: Pick<BackgroundWorker, 'shutdown'>,
  target: SignalTarget = process,
  onExit: (code: number) => void = (code) => process.exit(code),
): void {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

  for (const signal of signals) {
    target.once(signal, () => {
      worker
        .shutdown(signal)
        .then(() => onExit(0))
        .catch((err: unknown) => {
          logger.error({ err, signal }, 'Error during graceful worker shutdown');
          onExit(1);
        });
    });
  }
}

export async function startWorker(deps?: WorkerDependencies): Promise<BackgroundWorker> {
  const worker = new BackgroundWorker(deps);
  await worker.start();
  return worker;
}

if (require.main === module && !process.env.VITEST) {
  startWorker()
    .then((worker) => {
      registerWorkerShutdownHooks(worker);
    })
    .catch((err: unknown) => {
      logger.fatal({ err }, 'Failed to start StellarInvoice background worker');
      process.exit(1);
    });
}
