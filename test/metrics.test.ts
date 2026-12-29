import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';
import { createInvoice } from '../src/modules/invoices/invoices.service.js';
import {
  processIncomingPayment,
  StellarPaymentListener,
} from '../src/stellar/listener/listener.service.js';
import { ReconcilerService } from '../src/stellar/reconciler/reconciler.service.js';
import {
  IChainReader,
  NormalizedChainPayment,
} from '../src/stellar/chainReader/chainReader.interface.js';
import {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  invoicesByStatusGauge,
  invoicesCreatedTotal,
  listenerReconnectsTotal,
  observeReconcilerSweepDuration,
  paymentsProcessedTotal,
  PROMETHEUS_CONTENT_TYPE,
  reconcilerSweepDurationSeconds,
  recordInvoiceCreated,
  recordListenerReconnect,
  recordPaymentProcessed,
  renderMetrics,
  resetMetrics,
  setInvoiceStatusCounts,
} from '../src/utils/metrics.util.js';
import type { prisma as prismaType } from '../src/config/prisma.js';

const TEST_WALLET = 'GB6NVEN5HSUBKMYCE5ZOWSK5K23TBWRUQLZY3KNMXUZ3AQ2ESC4MY4AQ';

describe('Prometheus Metrics Utility & /metrics Endpoint (#12)', () => {
  beforeEach(() => {
    resetMetrics();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Core metric primitives', () => {
    it('tracks counter increments with and without labels and renders valid Prometheus format', () => {
      const counter = new CounterMetric('test_counter_total', 'A test counter', true);
      expect(counter.get()).toBe(0);
      expect(counter.render()).toContain('test_counter_total 0');

      counter.inc();
      counter.inc(2);
      expect(counter.get()).toBe(3);

      const labeled = new CounterMetric('test_labeled_total', 'Labeled counter');
      labeled.inc({ result: 'MATCHED' });
      labeled.inc({ result: 'MATCHED' }, 2);
      labeled.inc({ result: 'UNMATCHED' });

      const rendered = labeled.render();
      expect(rendered).toContain('# HELP test_labeled_total Labeled counter');
      expect(rendered).toContain('# TYPE test_labeled_total counter');
      expect(rendered).toContain('test_labeled_total{result="MATCHED"} 3');
      expect(rendered).toContain('test_labeled_total{result="UNMATCHED"} 1');

      expect(() => counter.inc(-1)).toThrow(RangeError);
      expect(() => counter.inc(Number.NaN)).toThrow(RangeError);
    });

    it('escapes label values properly according to Prometheus exposition format', () => {
      const counter = new CounterMetric('escaped_total', 'Escaping test');
      counter.inc({ reason: 'line1\n"quoted"\\slash' });
      const rendered = counter.render();
      expect(rendered).toContain('escaped_total{reason="line1\\n\\"quoted\\"\\\\slash"} 1');
    });

    it('tracks gauge values and rejects non-finite numbers', () => {
      const gauge = new GaugeMetric('test_gauge', 'A gauge');
      gauge.set({ status: 'PENDING' }, 7);
      gauge.set({ status: 'PAID' }, 12);
      expect(gauge.get({ status: 'PENDING' })).toBe(7);
      expect(gauge.render()).toContain('test_gauge{status="PAID"} 12');
      expect(gauge.render()).toContain('test_gauge{status="PENDING"} 7');
      expect(() => gauge.set(Infinity)).toThrow(RangeError);
    });

    it('records cumulative histogram buckets, sum, and count accurately', () => {
      const hist = new HistogramMetric('test_duration_seconds', 'Duration histogram', [
        0.1,
        0.5,
        1.0,
      ]);
      hist.observe(0.05);
      hist.observe(0.4);
      hist.observe(2.5);

      const snap = hist.get();
      expect(snap.count).toBe(3);
      expect(snap.sum).toBeCloseTo(2.95, 6);
      expect(snap.buckets['0.1']).toBe(1);
      expect(snap.buckets['0.5']).toBe(2);
      expect(snap.buckets['1']).toBe(2);
      expect(snap.buckets['+Inf']).toBe(3);

      const rendered = hist.render();
      expect(rendered).toContain('# TYPE test_duration_seconds histogram');
      expect(rendered).toContain('test_duration_seconds_bucket{le="0.1"} 1');
      expect(rendered).toContain('test_duration_seconds_bucket{le="0.5"} 2');
      expect(rendered).toContain('test_duration_seconds_bucket{le="1"} 2');
      expect(rendered).toContain('test_duration_seconds_bucket{le="+Inf"} 3');
      expect(rendered).toContain('test_duration_seconds_count 3');

      expect(() => hist.observe(-0.1)).toThrow(RangeError);
    });

    it('records default application metrics via helper functions', () => {
      recordInvoiceCreated();
      recordInvoiceCreated();
      setInvoiceStatusCounts({ PENDING: 4, PAID: 9, EXPIRED: 1 });
      recordPaymentProcessed('MATCHED');
      recordPaymentProcessed('PARTIAL');
      recordListenerReconnect();
      observeReconcilerSweepDuration(0.125);

      expect(invoicesCreatedTotal.get()).toBe(2);
      expect(invoicesByStatusGauge.get({ status: 'PAID' })).toBe(9);
      expect(paymentsProcessedTotal.get({ result: 'MATCHED' })).toBe(1);
      expect(listenerReconnectsTotal.get()).toBe(1);
      expect(reconcilerSweepDurationSeconds.get().count).toBe(1);

      const text = renderMetrics();
      expect(text).toContain('invoices_created_total 2');
      expect(text).toContain('invoices_by_status{status="PENDING"} 4');
      expect(text).toContain('invoices_by_status{status="PAID"} 9');
      expect(text).toContain('payments_processed_total{result="MATCHED"} 1');
      expect(text).toContain('payments_processed_total{result="PARTIAL"} 1');
      expect(text).toContain('listener_reconnects_total 1');
      expect(text).toContain('reconciler_sweep_duration_seconds_count 1');
    });
  });

  describe('Service instrumentation', () => {
    it('increments invoices_created_total when createInvoice succeeds', async () => {
      const now = new Date();
      const mockClient = {
        merchant: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'm1',
            walletAddress: TEST_WALLET,
          }),
        },
        customer: {
          findFirst: vi.fn(),
        },
        invoice: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({
            id: 'inv-1',
            merchantId: 'm1',
            customerId: null,
            reference: 'INV-TEST123',
            amount: '50.0000000',
            amountPaid: '0.0000000',
            assetCode: 'XLM',
            assetIssuer: null,
            description: 'Consulting',
            dueDate: new Date(Date.now() + 86_400_000),
            status: 'PENDING',
            paymentLink: 'web+stellar:pay?destination=test',
            createdAt: now,
            paidDate: null,
            updatedAt: now,
            items: [],
          }),
        },
      } as unknown as typeof prismaType;

      await createInvoice(
        'm1',
        {
          amount: '50',
          assetCode: 'XLM',
          description: 'Consulting',
          dueDate: new Date(Date.now() + 86_400_000).toISOString(),
        },
        mockClient,
      );

      expect(invoicesCreatedTotal.get()).toBe(1);
    });

    it('increments payments_processed_total{result} in processIncomingPayment for settled and duplicate payments', async () => {
      const payment: NormalizedChainPayment = {
        txHash: 'a'.repeat(64),
        operationIndex: 0,
        senderAddress: TEST_WALLET,
        destinationAddress: TEST_WALLET,
        amount: '10.0000000',
        assetCode: 'XLM',
        assetIssuer: null,
        memo: 'INV-MISSING',
        ledger: 12345,
        pagingToken: '12345-0',
        timestamp: new Date(),
      };

      const txMock = {
        invoice: {
          findUnique: vi.fn().mockResolvedValue(null),
          update: vi.fn(),
        },
        payment: {
          create: vi.fn().mockResolvedValue({ id: 'pay-1' }),
        },
        listenerState: {
          upsert: vi.fn().mockResolvedValue({}),
        },
      };

      const prismaMock = {
        payment: {
          findUnique: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'pay-1' }),
        },
        listenerState: {
          upsert: vi.fn().mockResolvedValue({}),
        },
        $transaction: vi.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
      } as unknown as typeof prismaType;

      const firstOutcome = await processIncomingPayment(payment, 'test_stream', prismaMock);
      expect(firstOutcome.status).toBe('settled');
      expect(firstOutcome.evaluation?.matchResult).toBeDefined();
      expect(
        paymentsProcessedTotal.get({ result: firstOutcome.evaluation!.matchResult }),
      ).toBe(1);

      await processIncomingPayment(payment, 'test_stream', prismaMock);
      expect(paymentsProcessedTotal.get({ result: 'DUPLICATE' })).toBe(1);
    });

    it('increments listener_reconnects_total when StellarPaymentListener reconnects after disconnect', async () => {
      vi.useFakeTimers();

      let onErrorCallback: ((err: Error) => void) | null = null;
      const chainReader: IChainReader = {
        fetchRecentPayments: vi.fn().mockResolvedValue([]),
        streamPayments: vi.fn((_acct, _cursor, _onPayment, onError) => {
          onErrorCallback = onError ?? null;
          return () => {};
        }),
      };

      const prismaMock = {
        listenerState: {
          findUnique: vi.fn().mockResolvedValue(null),
        },
      } as unknown as typeof prismaType;

      const listener = new StellarPaymentListener({
        chainReader,
        prismaClient: prismaMock,
        accountAddress: TEST_WALLET,
        baseReconnectDelayMs: 50,
        maxReconnectDelayMs: 200,
      });

      await listener.start();
      expect(listenerReconnectsTotal.get()).toBe(0);

      onErrorCallback?.(new Error('SSE stream dropped'));
      expect(listenerReconnectsTotal.get()).toBe(1);

      listener.stop();
    });

    it('observes reconciler_sweep_duration_seconds when ReconcilerService.runSweep runs', async () => {
      const chainReader: IChainReader = {
        fetchRecentPayments: vi.fn().mockResolvedValue([]),
        streamPayments: vi.fn(() => () => {}),
      };

      const prismaMock = {} as unknown as typeof prismaType;

      const reconciler = new ReconcilerService({
        chainReader,
        prismaClient: prismaMock,
        accountAddress: TEST_WALLET,
      });

      await reconciler.runSweep();
      const hist = reconcilerSweepDurationSeconds.get();
      expect(hist.count).toBe(1);
      expect(hist.sum).toBeGreaterThanOrEqual(0);
    });
  });

  describe('GET /metrics HTTP endpoint', () => {
    let server: http.Server;
    let baseUrl: string;

    beforeAll(async () => {
      const app = createApp({
        getInvoiceStatusCounts: async () => ({
          PENDING: 3,
          PAID: 5,
          EXPIRED: 2,
        }),
      });
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            baseUrl = `http://127.0.0.1:${addr.port}`;
          }
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    });

    it('exposes Prometheus text exposition format with all required metrics', async () => {
      recordInvoiceCreated();
      recordPaymentProcessed('MATCHED');
      recordListenerReconnect();
      observeReconcilerSweepDuration(0.25);

      const res = await fetch(`${baseUrl}/metrics`);
      expect(res.status).toBe(200);
      const contentType = res.headers.get('content-type') ?? '';
      expect(contentType).toContain('text/plain');
      expect(contentType).toContain('version=0.0.4');
      expect(PROMETHEUS_CONTENT_TYPE).toContain('version=0.0.4');

      const body = await res.text();
      expect(body).toContain('# HELP invoices_created_total');
      expect(body).toContain('# TYPE invoices_created_total counter');
      expect(body).toContain('invoices_created_total 1');
      expect(body).toContain('invoices_by_status{status="PENDING"} 3');
      expect(body).toContain('invoices_by_status{status="PAID"} 5');
      expect(body).toContain('invoices_by_status{status="EXPIRED"} 2');
      expect(body).toContain('payments_processed_total{result="MATCHED"} 1');
      expect(body).toContain('listener_reconnects_total 1');
      expect(body).toContain('# TYPE reconciler_sweep_duration_seconds histogram');
      expect(body).toContain('reconciler_sweep_duration_seconds_bucket{le="0.25"} 1');
      expect(body).toContain('reconciler_sweep_duration_seconds_count 1');
    });

    it('gracefully serves /metrics even if invoice status count collector throws', async () => {
      const failingApp = createApp({
        getInvoiceStatusCounts: async () => {
          throw new Error('DB unavailable');
        },
      });
      let failServer: http.Server | undefined;
      let failUrl = '';
      await new Promise<void>((resolve) => {
        failServer = failingApp.listen(0, '127.0.0.1', () => {
          const addr = failServer?.address();
          if (addr && typeof addr === 'object') {
            failUrl = `http://127.0.0.1:${addr.port}`;
          }
          resolve();
        });
      });

      try {
        const res = await fetch(`${failUrl}/metrics`);
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain('invoices_created_total 0');
      } finally {
        await new Promise<void>((resolve, reject) => {
          failServer?.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });
  });
});
