/**
 * @file test/worker.test.ts
 * @summary Unit tests for BackgroundWorker scheduling and graceful SIGINT/SIGTERM shutdown.
 */

import { describe, it, expect, vi } from 'vitest';
import { BackgroundWorker } from '../src/worker.js';

describe('Step 95: BackgroundWorker Runner (Listener, Reconciler & Expiry Cron)', () => {
  it('should start listener and run reconciler, expiry, and reminders jobs on configured intervals', async () => {
    vi.useFakeTimers();
    try {
      const connectDb = vi.fn().mockResolvedValue(undefined);
      const listener = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn(),
        getStatus: vi.fn(),
      };
      const reconciler = {
        runSweep: vi.fn().mockResolvedValue({}),
      };
      const expireInvoicesJob = vi.fn().mockResolvedValue({ expiredCount: 0 });
      const remindersJob = vi.fn().mockResolvedValue({ reminderCount: 0 });

      const worker = new BackgroundWorker({
        connectDb,
        listener,
        reconciler,
        expireInvoicesJob,
        remindersJob,
        reconcilerIntervalMs: 3000,
        expiryJobIntervalMs: 1000,
      });

      await worker.start();

      expect(connectDb).toHaveBeenCalledTimes(1);
      expect(listener.start).toHaveBeenCalledTimes(1);
      expect(worker.isRunning()).toBe(true);

      await vi.advanceTimersByTimeAsync(3000);
      expect(reconciler.runSweep).toHaveBeenCalledTimes(1);
      expect(expireInvoicesJob).toHaveBeenCalledTimes(3);
      expect(remindersJob).toHaveBeenCalledTimes(3);

      worker.stopTimers();
      expect(worker.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
