/**
 * @file src/utils/metrics.util.ts
 * @summary Lightweight, zero-dependency Prometheus metrics collector and text exposition formatter.
 *
 * Purpose:
 *   - Collects counters, gauges, and histograms for StellarInvoice observability:
 *     - `invoices_created_total` (Counter)
 *     - `invoices_by_status{status}` (Gauge)
 *     - `payments_processed_total{result}` (Counter)
 *     - `listener_reconnects_total` (Counter)
 *     - `reconciler_sweep_duration_seconds` (Histogram)
 *   - Formats metrics in Prometheus text exposition format (0.0.4) for `GET /metrics`.
 *
 * Interacting Modules:
 *   - Instrumented by `modules/invoices/invoices.service.ts`,
 *     `stellar/listener/listener.service.ts`, and `stellar/reconciler/reconciler.service.ts`.
 *   - Exposed via `GET /metrics` in `src/server.ts`.
 */

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const DEFAULT_HISTOGRAM_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

export type MetricLabels = Record<string, string>;

export interface PrometheusMetric {
  readonly name: string;
  readonly help: string;
  readonly type: 'counter' | 'gauge' | 'histogram';
  render(): string;
  reset(): void;
}

function escapeHelpText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function serializeLabels(labels?: MetricLabels): string {
  if (!labels) {
    return '';
  }
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return '';
  }
  const formatted = entries
    .map(([key, val]) => `${key}="${escapeLabelValue(val)}"`)
    .join(',');
  return `{${formatted}}`;
}

function formatPrometheusNumber(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === Infinity) {
    return '+Inf';
  }
  if (value === -Infinity) {
    return '-Inf';
  }
  return String(value);
}

/**
 * Monotonically increasing Prometheus Counter metric.
 */
export class CounterMetric implements PrometheusMetric {
  public readonly type = 'counter' as const;
  private readonly values = new Map<string, number>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    private readonly defaultZero = false,
  ) {}

  inc(labelsOrDelta?: MetricLabels | number, delta = 1): void {
    let labels: MetricLabels | undefined;
    let amount = delta;

    if (typeof labelsOrDelta === 'number') {
      amount = labelsOrDelta;
    } else {
      labels = labelsOrDelta;
    }

    if (!Number.isFinite(amount) || amount < 0) {
      throw new RangeError(`Counter "${this.name}" increment must be a finite non-negative number.`);
    }

    const key = serializeLabels(labels);
    const current = this.values.get(key) ?? 0;
    this.values.set(key, current + amount);
  }

  get(labels?: MetricLabels): number {
    return this.values.get(serializeLabels(labels)) ?? 0;
  }

  reset(): void {
    this.values.clear();
  }

  render(): string {
    const lines = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} ${this.type}`,
    ];

    if (this.values.size === 0) {
      if (this.defaultZero) {
        lines.push(`${this.name} 0`);
      }
      return lines.join('\n');
    }

    const sortedKeys = [...this.values.keys()].sort();
    for (const key of sortedKeys) {
      const value = this.values.get(key) ?? 0;
      lines.push(`${this.name}${key} ${formatPrometheusNumber(value)}`);
    }

    return lines.join('\n');
  }
}

/**
 * Prometheus Gauge metric supporting arbitrary numeric values.
 */
export class GaugeMetric implements PrometheusMetric {
  public readonly type = 'gauge' as const;
  private readonly values = new Map<string, number>();

  constructor(
    public readonly name: string,
    public readonly help: string,
  ) {}

  set(labelsOrValue: MetricLabels | number, value?: number): void {
    let labels: MetricLabels | undefined;
    let numericValue: number;

    if (typeof labelsOrValue === 'number') {
      numericValue = labelsOrValue;
    } else {
      labels = labelsOrValue;
      numericValue = value ?? 0;
    }

    if (!Number.isFinite(numericValue)) {
      throw new RangeError(`Gauge "${this.name}" value must be a finite number.`);
    }

    this.values.set(serializeLabels(labels), numericValue);
  }

  get(labels?: MetricLabels): number {
    return this.values.get(serializeLabels(labels)) ?? 0;
  }

  reset(): void {
    this.values.clear();
  }

  render(): string {
    const lines = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} ${this.type}`,
    ];

    const sortedKeys = [...this.values.keys()].sort();
    for (const key of sortedKeys) {
      const value = this.values.get(key) ?? 0;
      lines.push(`${this.name}${key} ${formatPrometheusNumber(value)}`);
    }

    return lines.join('\n');
  }
}

interface HistogramSample {
  bucketCounts: number[];
  sum: number;
  count: number;
}

/**
 * Prometheus Histogram metric with cumulative upper-bound buckets.
 */
export class HistogramMetric implements PrometheusMetric {
  public readonly type = 'histogram' as const;
  public readonly buckets: readonly number[];
  private readonly samples = new Map<string, HistogramSample>();

  constructor(
    public readonly name: string,
    public readonly help: string,
    buckets: readonly number[] = DEFAULT_HISTOGRAM_BUCKETS,
  ) {
    const normalized = [...new Set(buckets)]
      .filter((b) => Number.isFinite(b) && b >= 0)
      .sort((a, b) => a - b);
    this.buckets = normalized.length > 0 ? normalized : DEFAULT_HISTOGRAM_BUCKETS;
  }

  observe(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `Histogram "${this.name}" observation must be a finite non-negative number.`,
      );
    }

    const key = serializeLabels(labels);
    let sample = this.samples.get(key);
    if (!sample) {
      sample = {
        bucketCounts: new Array<number>(this.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      this.samples.set(key, sample);
    }

    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= this.buckets[i]) {
        sample.bucketCounts[i] += 1;
      }
    }
    sample.sum += value;
    sample.count += 1;
  }

  startTimer(labels?: MetricLabels): () => number {
    const startedAt = process.hrtime.bigint();
    return () => {
      const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      this.observe(elapsedSeconds, labels);
      return elapsedSeconds;
    };
  }

  get(labels?: MetricLabels): { count: number; sum: number; buckets: Record<string, number> } {
    const sample = this.samples.get(serializeLabels(labels));
    const bucketMap: Record<string, number> = {};
    for (let i = 0; i < this.buckets.length; i++) {
      bucketMap[String(this.buckets[i])] = sample ? sample.bucketCounts[i] : 0;
    }
    bucketMap['+Inf'] = sample ? sample.count : 0;
    return {
      count: sample ? sample.count : 0,
      sum: sample ? sample.sum : 0,
      buckets: bucketMap,
    };
  }

  reset(): void {
    this.samples.clear();
  }

  private formatBucketLabels(serializedLabels: string, le: string): string {
    if (!serializedLabels) {
      return `{le="${le}"}`;
    }
    const inner = serializedLabels.slice(1, -1);
    return `{${inner},le="${le}"}`;
  }

  render(): string {
    const lines = [
      `# HELP ${this.name} ${escapeHelpText(this.help)}`,
      `# TYPE ${this.name} ${this.type}`,
    ];

    if (this.samples.size === 0) {
      for (const bound of this.buckets) {
        lines.push(`${this.name}_bucket{le="${formatPrometheusNumber(bound)}"} 0`);
      }
      lines.push(`${this.name}_bucket{le="+Inf"} 0`);
      lines.push(`${this.name}_sum 0`);
      lines.push(`${this.name}_count 0`);
      return lines.join('\n');
    }

    const sortedKeys = [...this.samples.keys()].sort();
    for (const key of sortedKeys) {
      const sample = this.samples.get(key);
      if (!sample) continue;

      for (let i = 0; i < this.buckets.length; i++) {
        const boundStr = formatPrometheusNumber(this.buckets[i]);
        lines.push(
          `${this.name}_bucket${this.formatBucketLabels(key, boundStr)} ${sample.bucketCounts[i]}`,
        );
      }
      lines.push(
        `${this.name}_bucket${this.formatBucketLabels(key, '+Inf')} ${sample.count}`,
      );
      lines.push(`${this.name}_sum${key} ${formatPrometheusNumber(sample.sum)}`);
      lines.push(`${this.name}_count${key} ${sample.count}`);
    }

    return lines.join('\n');
  }
}

/**
 * Registry coordinating all Prometheus metrics for exposition.
 */
export class MetricsRegistry {
  private readonly metrics: PrometheusMetric[] = [];

  register<T extends PrometheusMetric>(metric: T): T {
    this.metrics.push(metric);
    return metric;
  }

  render(): string {
    return `${this.metrics.map((metric) => metric.render()).join('\n\n')}\n`;
  }

  reset(): void {
    for (const metric of this.metrics) {
      metric.reset();
    }
  }
}

export const metricsRegistry = new MetricsRegistry();

export const invoicesCreatedTotal = metricsRegistry.register(
  new CounterMetric(
    'invoices_created_total',
    'Total number of invoices created.',
    true,
  ),
);

export const invoicesByStatusGauge = metricsRegistry.register(
  new GaugeMetric(
    'invoices_by_status',
    'Current number of invoices grouped by status.',
  ),
);

export const paymentsProcessedTotal = metricsRegistry.register(
  new CounterMetric(
    'payments_processed_total',
    'Total number of incoming payments processed, partitioned by match result.',
  ),
);

export const listenerReconnectsTotal = metricsRegistry.register(
  new CounterMetric(
    'listener_reconnects_total',
    'Total number of Stellar Horizon payment stream reconnection attempts.',
    true,
  ),
);

export const reconcilerSweepDurationSeconds = metricsRegistry.register(
  new HistogramMetric(
    'reconciler_sweep_duration_seconds',
    'Duration of periodic payment reconciler sweeps in seconds.',
  ),
);

export function recordInvoiceCreated(): void {
  invoicesCreatedTotal.inc(1);
}

export function setInvoiceStatusCounts(counts: Record<string, number>): void {
  invoicesByStatusGauge.reset();
  for (const [status, count] of Object.entries(counts)) {
    invoicesByStatusGauge.set({ status }, count);
  }
}

export function recordPaymentProcessed(result: string): void {
  paymentsProcessedTotal.inc({ result }, 1);
}

export function recordListenerReconnect(): void {
  listenerReconnectsTotal.inc(1);
}

export function observeReconcilerSweepDuration(durationSeconds: number): void {
  reconcilerSweepDurationSeconds.observe(durationSeconds);
}

export function renderMetrics(): string {
  return metricsRegistry.render();
}

export function resetMetrics(): void {
  metricsRegistry.reset();
}
