/**
 * @file test/worker.test.ts
 * @summary Unit tests for BackgroundWorker scheduling and graceful SIGINT/SIGTERM shutdown.
 */

import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import {
  BackgroundWorker,
  registerWorkerShutdownHooks,
  SignalTarget,
} from '../src/worker.js';

describe('Step 95: BackgroundWorker Runner (Listener, Reconciler & Expiry Cron)', () => {
  it('should start listener and run reconciler, expiry, and reminders jobs on configured intervals', async () => {
    vi.useFakeTimers();
    try {
      const connectDb = vi.fn().mockResolvedValue(undefined);
      const disconnectDb = vi.fn().mockResolvedValue(undefined);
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
        disconnectDb,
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

      await worker.shutdown('test');
      expect(worker.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Step 96: Graceful Shutdown on SIGINT / SIGTERM', () => {
  it('should unsubscribe stream, clear timers, and disconnect DB once on SIGINT or SIGTERM', async () => {
    const connectDb = vi.fn().mockResolvedValue(undefined);
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    const listener = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
      getStatus: vi.fn(),
    };

    const worker = new BackgroundWorker({
      connectDb,
      disconnectDb,
      listener,
      reconciler: { runSweep: vi.fn().mockResolvedValue({}) },
      expireInvoicesJob: vi.fn().mockResolvedValue({}),
      remindersJob: vi.fn().mockResolvedValue({}),
      reconcilerIntervalMs: 60_000,
      expiryJobIntervalMs: 60_000,
    });

    await worker.start();

    const emitter = new EventEmitter();
    const exitSpy = vi.fn();
    registerWorkerShutdownHooks(worker, emitter as unknown as SignalTarget, exitSpy);

    emitter.emit('SIGTERM');

    // Allow promise microtasks to flush
    await new Promise((resolve) => setImmediate(resolve));

    expect(worker.isRunning()).toBe(false);
    expect(listener.stop).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    // Calling shutdown again is idempotent
    await worker.shutdown('SIGINT');
    expect(listener.stop).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
  });
});
