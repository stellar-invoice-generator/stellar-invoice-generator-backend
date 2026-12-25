/**
 * @file src/modules/webhooks/webhooks.service.ts
 * @summary Production-grade outgoing webhook notification engine with HMAC-SHA256 signing,
 *          strict SSRF protection, and exponential backoff retry metadata.
 *
 * Purpose:
 *   - Manages merchant webhook endpoint registrations (create, list, delete) with tenant isolation.
 *   - Enqueues and dispatches signed events (invoice.paid, invoice.partially_paid,
 *     invoice.overpaid, invoice.expired).
 *   - Signs payloads with X-StellarInvoice-Signature: sha256=<hex> and X-StellarInvoice-Timestamp.
 *   - Strictly prevents SSRF by resolving DNS and blocking loopback, RFC1918 private networks,
 *     cloud metadata (169.254.169.254), link-local/ULA IPv6, IPv4-mapped IPv6, and non-HTTPS
 *     URLs in production.
 *   - Tracks exponential backoff retry schedule (1m, 5m, 15m, 1h) and dead-letter state.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { Prisma } from '@prisma/client';
import { envConfig } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import {
  BadRequestError,
  NotFoundError,
} from '../../middleware/errorHandler.middleware.js';
import {
  CreatedWebhookEndpointDTO,
  CreateWebhookEndpointDTO,
  WebhookDeliveryMetadata,
  WebhookEndpointDTO,
  WebhookEventDTO,
  WebhookEventType,
  WebhookStatus,
} from '../../types/index.js';
import { logger } from '../../utils/logger.util.js';

export const WEBHOOK_SIGNATURE_HEADER = 'X-StellarInvoice-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-StellarInvoice-Timestamp';

/**
 * Exponential backoff retry delays after failed attempts:
 * Attempt 1 fails -> retry in 1m
 * Attempt 2 fails -> retry in 5m
 * Attempt 3 fails -> retry in 15m
 * Attempt 4 fails -> retry in 1h
 * Attempt 5 fails -> dead-letter (FAILED)
 */
export const WEBHOOK_RETRY_BACKOFF_MS = [
  60_000, // 1m
  300_000, // 5m
  900_000, // 15m
  3_600_000, // 1h
] as const;

export const MAX_WEBHOOK_ATTEMPTS = WEBHOOK_RETRY_BACKOFF_MS.length + 1;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
export const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export type FetchLikeFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SsrfCheckOptions {
  isProduction?: boolean;
  lookup?: DnsLookupFn;
}

export interface SsrfCheckResult {
  normalizedUrl: string;
  hostname: string;
  resolvedAddresses: string[];
}

export interface StoredWebhookEndpoint {
  id: string;
  merchantId: string;
  url: string;
  events: WebhookEventType[];
  signingSecret: string;
  description?: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface IWebhookEndpointStore {
  create(endpoint: StoredWebhookEndpoint): Promise<StoredWebhookEndpoint>;
  findByMerchantId(merchantId: string): Promise<StoredWebhookEndpoint[]>;
  findByIdForMerchant(
    merchantId: string,
    endpointId: string,
  ): Promise<StoredWebhookEndpoint | null>;
  findById(endpointId: string): Promise<StoredWebhookEndpoint | null>;
  deleteForMerchant(merchantId: string, endpointId: string): Promise<boolean>;
}

/**
 * Default in-memory store for merchant webhook endpoints.
 * Can be replaced with a persistent database store via dependency injection.
 */
export class InMemoryWebhookEndpointStore implements IWebhookEndpointStore {
  private readonly endpoints = new Map<string, StoredWebhookEndpoint>();

  async create(endpoint: StoredWebhookEndpoint): Promise<StoredWebhookEndpoint> {
    this.endpoints.set(endpoint.id, endpoint);
    return endpoint;
  }

  async findByMerchantId(merchantId: string): Promise<StoredWebhookEndpoint[]> {
    return Array.from(this.endpoints.values())
      .filter((ep) => ep.merchantId === merchantId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async findByIdForMerchant(
    merchantId: string,
    endpointId: string,
  ): Promise<StoredWebhookEndpoint | null> {
    const ep = this.endpoints.get(endpointId);
    if (!ep || ep.merchantId !== merchantId) {
      return null;
    }
    return ep;
  }

  async findById(endpointId: string): Promise<StoredWebhookEndpoint | null> {
    return this.endpoints.get(endpointId) ?? null;
  }

  async deleteForMerchant(merchantId: string, endpointId: string): Promise<boolean> {
    const ep = this.endpoints.get(endpointId);
    if (!ep || ep.merchantId !== merchantId) {
      return false;
    }
    return this.endpoints.delete(endpointId);
  }

  clear(): void {
    this.endpoints.clear();
  }
}

export const defaultWebhookEndpointStore = new InMemoryWebhookEndpointStore();

export interface WebhookServiceDependencies {
  db?: typeof prisma;
  endpointStore?: IWebhookEndpointStore;
  fetchFn?: FetchLikeFn;
  lookup?: DnsLookupFn;
  isProduction?: boolean;
  timeoutMs?: number;
  now?: () => Date;
}

export interface SignedWebhookHeaders {
  signature: string;
  timestamp: string;
}

export interface DeliverWebhookParams {
  url: string;
  secret: string;
  eventId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface DeliverWebhookResult {
  delivered: boolean;
  statusCode: number | null;
  error: string | null;
  signature: string | null;
  timestamp: string | null;
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
};

/**
 * Parses an IPv4 dotted-quad string into a 32-bit unsigned integer, or returns null.
 */
function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function isBlockedIpv4Uint32(ipNum: number): boolean {
  const first = (ipNum >>> 24) & 0xff;
  const second = (ipNum >>> 16) & 0xff;

  // 0.0.0.0/8 (unspecified / "this network")
  if (first === 0) return true;
  // 10.0.0.0/8 (RFC 1918 private)
  if (first === 10) return true;
  // 100.64.0.0/10 (RFC 6598 carrier-grade NAT / shared)
  if (first === 100 && second >= 64 && second <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (first === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (first === 169 && second === 254) return true;
  // 172.16.0.0/12 (RFC 1918 private)
  if (first === 172 && second >= 16 && second <= 31) return true;
  // 192.168.0.0/16 (RFC 1918 private)
  if (first === 192 && second === 168) return true;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast 255.255.255.255)
  if (first >= 224) return true;

  return false;
}

/**
 * Expands a valid IPv6 address (without zone ID) into 8 16-bit groups.
 */
function expandIpv6(ip: string): number[] | null {
  const lower = ip.toLowerCase();

  // Handle IPv4-embedded IPv6 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = lower.lastIndexOf(':');
  let normalized = lower;
  if (lastColon !== -1 && lower.slice(lastColon + 1).includes('.')) {
    const ipv4Part = lower.slice(lastColon + 1);
    const v4Num = parseIpv4ToUint32(ipv4Part);
    if (v4Num === null) {
      return null;
    }
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    normalized = `${lower.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(':')
      : [];

  const totalExplicit = left.length + right.length;
  if (doubleColonParts.length === 1 && totalExplicit !== 8) {
    return null;
  }
  if (doubleColonParts.length === 2 && totalExplicit >= 8) {
    return null;
  }

  const missing = doubleColonParts.length === 2 ? 8 - totalExplicit : 0;
  const fullParts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (fullParts.length !== 8) {
    return null;
  }

  const groups: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) {
      return null;
    }
    groups.push(parseInt(part, 16));
  }
  return groups;
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to a blocked/private/loopback/metadata range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  const ipVersion = net.isIP(cleaned);

  if (ipVersion === 4) {
    const num = parseIpv4ToUint32(cleaned);
    return num === null ? true : isBlockedIpv4Uint32(num);
  }

  if (ipVersion === 6) {
    const groups = expandIpv6(cleaned);
    if (!groups) {
      return true;
    }

    const isAllZero = groups.every((g) => g === 0);
    if (isAllZero) return true; // :: unspecified

    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true; // ::1 loopback

    // IPv4-mapped IPv6 (::ffff:0:0/96) or IPv4-compatible IPv6 (::/96)
    const isIpv4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      (groups[5] === 0xffff || groups[5] === 0);
    if (isIpv4Mapped) {
      const embeddedV4 = ((groups[6] << 16) | groups[7]) >>> 0;
      return isBlockedIpv4Uint32(embeddedV4);
    }

    // fc00::/7 (Unique Local Addresses)
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-Local)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (Multicast)
    if ((groups[0] & 0xff00) === 0xff00) return true;

    return false;
  }

  // Unrecognized IP format: fail closed
  return true;
}

/**
 * Strict SSRF guard for webhook URLs:
 * - Enforces http/https scheme (HTTPS mandatory in production).
 * - Rejects embedded URL credentials and local hostnames.
 * - Resolves DNS and rejects any loopback, RFC1918 private, link-local, or cloud metadata IP.
 */
export async function assertSafeWebhookUrl(
  rawUrl: string,
  options: SsrfCheckOptions = {},
): Promise<SsrfCheckResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestError('Invalid webhook URL format');
  }

  const isProduction = options.isProduction ?? envConfig.NODE_ENV === 'production';

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BadRequestError(
      `Unsupported webhook URL protocol "${parsed.protocol}". Only HTTPS is permitted.`,
    );
  }

  if (isProduction && parsed.protocol !== 'https:') {
    throw new BadRequestError('Webhook URLs must use HTTPS in production');
  }

  if (parsed.username || parsed.password) {
    throw new BadRequestError('Webhook URLs must not contain embedded credentials');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new BadRequestError('Webhook URL must include a valid hostname');
  }

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new BadRequestError(
      `Webhook target hostname "${hostname}" is blocked by SSRF policy`,
    );
  }

  // Direct IP literal check (note: URL parser normalizes octal/decimal/hex IPv4 into dotted-quad)
  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new BadRequestError(
        `Webhook target IP "${hostname}" is blocked by SSRF policy`,
      );
    }
    return {
      normalizedUrl: parsed.toString(),
      hostname,
      resolvedAddresses: [hostname],
    };
  }

  const lookup = options.lookup ?? defaultDnsLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(hostname);
  } catch {
    throw new BadRequestError(`Unable to resolve webhook hostname "${hostname}"`);
  }

  if (!records || records.length === 0) {
    throw new BadRequestError(
      `Webhook hostname "${hostname}" did not resolve to any IP address`,
    );
  }

  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new BadRequestError(
        `Webhook target "${hostname}" resolves to blocked IP address "${record.address}"`,
      );
    }
  }

  return {
    normalizedUrl: parsed.toString(),
    hostname,
    resolvedAddresses: records.map((r) => r.address),
  };
}

/**
 * Generates a cryptographically strong webhook signing secret.
 */
export function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

/**
 * Masks a signing secret for safe API listing responses.
 */
export function maskWebhookSecret(secret: string): string {
  if (secret.length <= 10) {
    return '***';
  }
  return `${secret.slice(0, 10)}...${secret.slice(-4)}`;
}

/**
 * Signs a raw JSON payload using HMAC-SHA256 over "<timestamp>.<rawBody>".
 * Produces header values for X-StellarInvoice-Signature and X-StellarInvoice-Timestamp.
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): SignedWebhookHeaders {
  const timestamp = String(timestampSeconds);
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');

  return {
    signature: `sha256=${digest}`,
    timestamp,
  };
}

/**
 * Constant-time verification helper for incoming StellarInvoice webhook signatures.
 */
export function verifyWebhookSignature(
  rawBody: string,
  secret: string,
  signatureHeader: string,
  timestampHeader: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {},
): boolean {
  if (!signatureHeader || !timestampHeader || !secret) {
    return false;
  }

  if (!/^\d+$/.test(timestampHeader)) {
    return false;
  }

  const timestampSec = Number(timestampHeader);
  const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS;

  if (Math.abs(nowSec - timestampSec) > tolerance) {
    return false;
  }

  const expected = signWebhookPayload(rawBody, secret, timestampSec).signature;
  const providedBuf = Buffer.from(signatureHeader, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Returns the exponential backoff delay (ms) before the next retry after `attemptsSoFar` failed attempts,
 * or null if max attempts have been reached (dead-letter).
 */
export function getNextRetryDelayMs(attemptsSoFar: number): number | null {
  if (attemptsSoFar < 1 || attemptsSoFar >= MAX_WEBHOOK_ATTEMPTS) {
    return null;
  }
  return WEBHOOK_RETRY_BACKOFF_MS[attemptsSoFar - 1] ?? null;
}

function toWebhookEndpointDTO(ep: StoredWebhookEndpoint): WebhookEndpointDTO {
  return {
    id: ep.id,
    merchantId: ep.merchantId,
    url: ep.url,
    events: [...ep.events],
    secretPreview: maskWebhookSecret(ep.signingSecret),
    description: ep.description ?? null,
    active: ep.active,
    createdAt: ep.createdAt,
    updatedAt: ep.updatedAt,
  };
}

/**
 * Extracts structured delivery metadata embedded inside a WebhookEvent payload.
 */
export function extractDeliveryMetadata(
  payload: unknown,
): WebhookDeliveryMetadata | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const meta = (payload as Record<string, unknown>)._delivery;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return null;
  }
  const record = meta as Record<string, unknown>;
  if (typeof record.endpointId !== 'string' || typeof record.url !== 'string') {
    return null;
  }
  return {
    endpointId: record.endpointId,
    url: record.url,
    nextRetryAt: typeof record.nextRetryAt === 'string' ? record.nextRetryAt : null,
    deadLetter: Boolean(record.deadLetter),
    lastError: typeof record.lastError === 'string' ? record.lastError : null,
    lastStatusCode:
      typeof record.lastStatusCode === 'number' ? record.lastStatusCode : null,
    lastAttemptAt: typeof record.lastAttemptAt === 'string' ? record.lastAttemptAt : null,
    deliveredAt: typeof record.deliveredAt === 'string' ? record.deliveredAt : null,
  };
}

/**
 * Registers a new merchant webhook endpoint after validating it with the SSRF guard.
 */
export async function registerWebhookEndpoint(
  merchantId: string,
  input: CreateWebhookEndpointDTO,
  deps: WebhookServiceDependencies = {},
): Promise<CreatedWebhookEndpointDTO> {
  const ssrfResult = await assertSafeWebhookUrl(input.url, {
    isProduction: deps.isProduction,
    lookup: deps.lookup,
  });

  const store = deps.endpointStore ?? defaultWebhookEndpointStore;
  const now = (deps.now ?? (() => new Date()))();
  const signingSecret = input.secret ?? generateWebhookSecret();

  const endpoint: StoredWebhookEndpoint = {
    id: crypto.randomUUID(),
    merchantId,
    url: ssrfResult.normalizedUrl,
    events: Array.from(new Set(input.events)),
    signingSecret,
    description: input.description ?? null,
    active: true,
    createdAt: now,
    updatedAt: now,
  };

  await store.create(endpoint);

  return {
    ...toWebhookEndpointDTO(endpoint),
    signingSecret,
  };
}

/**
 * Lists all registered webhook endpoints belonging to the authenticated merchant.
 */
export async function listWebhookEndpoints(
  merchantId: string,
  deps: WebhookServiceDependencies = {},
): Promise<WebhookEndpointDTO[]> {
  const store = deps.endpointStore ?? defaultWebhookEndpointStore;
  const endpoints = await store.findByMerchantId(merchantId);
  return endpoints.map(toWebhookEndpointDTO);
}

/**
 * Deletes a webhook endpoint belonging to the authenticated merchant.
 */
export async function deleteWebhookEndpoint(
  merchantId: string,
  endpointId: string,
  deps: WebhookServiceDependencies = {},
): Promise<{ id: string; deleted: true }> {
  const store = deps.endpointStore ?? defaultWebhookEndpointStore;
  const deleted = await store.deleteForMerchant(merchantId, endpointId);
  if (!deleted) {
    throw new NotFoundError(`Webhook endpoint "${endpointId}" not found`);
  }
  return { id: endpointId, deleted: true };
}

/**
 * Lists recent webhook delivery event logs for a merchant.
 */
export async function listWebhookLogs(
  merchantId: string,
  limit = 50,
  deps: WebhookServiceDependencies = {},
): Promise<WebhookEventDTO[]> {
  const db = deps.db ?? prisma;
  const rows = await db.webhookEvent.findMany({
    where: { merchantId },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(limit, 1), 100),
  });

  return rows.map((row) => ({
    id: row.id,
    merchantId: row.merchantId,
    eventType: row.eventType,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    deliveryStatus: row.deliveryStatus as WebhookStatus,
    attempts: row.attempts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

/**
 * Performs a single outbound signed HTTP POST delivery with fresh DNS/SSRF validation
 * immediately prior to dispatch (mitigating DNS rebinding) and disabled redirects.
 */
export async function deliverWebhookPayload(
  params: DeliverWebhookParams,
  deps: WebhookServiceDependencies = {},
): Promise<DeliverWebhookResult> {
  try {
    await assertSafeWebhookUrl(params.url, {
      isProduction: deps.isProduction,
      lookup: deps.lookup,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'SSRF validation failed';
    return {
      delivered: false,
      statusCode: null,
      error: message,
      signature: null,
      timestamp: null,
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const timestampSeconds = Math.floor(now.getTime() / 1000);
  const envelope = {
    id: params.eventId,
    type: params.eventType,
    createdAt: now.toISOString(),
    data: params.payload,
  };
  const rawBody = JSON.stringify(envelope);
  const { signature, timestamp } = signWebhookPayload(
    rawBody,
    params.secret,
    timestampSeconds,
  );

  const fetchFn: FetchLikeFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort(new Error(`Webhook delivery timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const response = await fetchFn(params.url, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'StellarInvoice-Webhooks/1.0',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
        [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
      },
      body: rawBody,
    });

    if (response.ok) {
      return {
        delivered: true,
        statusCode: response.status,
        error: null,
        signature,
        timestamp,
      };
    }

    return {
      delivered: false,
      statusCode: response.status,
      error: `Webhook endpoint responded with HTTP ${response.status}`,
      signature,
      timestamp,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Webhook delivery network error';
    return {
      delivered: false,
      statusCode: null,
      error: message,
      signature,
      timestamp,
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/**
 * Enqueues and immediately attempts delivery of a webhook event to all matching active
 * endpoints registered by the merchant. Failed initial attempts are scheduled for
 * exponential backoff retries (1m, 5m, 15m, 1h) via retryWebhooks.job.ts.
 */
export async function dispatchWebhookEvent(
  merchantId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
  deps: WebhookServiceDependencies = {},
): Promise<WebhookEventDTO[]> {
  const db = deps.db ?? prisma;
  const store = deps.endpointStore ?? defaultWebhookEndpointStore;
  const nowFn = deps.now ?? (() => new Date());

  const endpoints = (await store.findByMerchantId(merchantId)).filter(
    (ep) => ep.active && ep.events.includes(eventType),
  );

  const results: WebhookEventDTO[] = [];

  for (const endpoint of endpoints) {
    const attemptTime = nowFn();
    const initialMeta: WebhookDeliveryMetadata = {
      endpointId: endpoint.id,
      url: endpoint.url,
      nextRetryAt: null,
      deadLetter: false,
      lastError: null,
      lastStatusCode: null,
      lastAttemptAt: attemptTime.toISOString(),
      deliveredAt: null,
    };

    const created = await db.webhookEvent.create({
      data: {
        merchantId,
        eventType,
        payload: {
          data,
          _delivery: initialMeta,
        } as unknown as Prisma.InputJsonValue,
        deliveryStatus: 'PENDING',
        attempts: 0,
      },
    });

    const deliveryResult = await deliverWebhookPayload(
      {
        url: endpoint.url,
        secret: endpoint.signingSecret,
        eventId: created.id,
        eventType,
        payload: data,
      },
      deps,
    );

    const nextAttempts = 1;
    const retryDelay = deliveryResult.delivered
      ? null
      : getNextRetryDelayMs(nextAttempts);
    const deadLetter = !deliveryResult.delivered && retryDelay === null;
    const nextStatus: WebhookStatus = deliveryResult.delivered
      ? 'DELIVERED'
      : deadLetter
        ? 'FAILED'
        : 'PENDING';

    const updatedMeta: WebhookDeliveryMetadata = {
      endpointId: endpoint.id,
      url: endpoint.url,
      nextRetryAt:
        retryDelay !== null
          ? new Date(attemptTime.getTime() + retryDelay).toISOString()
          : null,
      deadLetter,
      lastError: deliveryResult.error,
      lastStatusCode: deliveryResult.statusCode,
      lastAttemptAt: attemptTime.toISOString(),
      deliveredAt: deliveryResult.delivered ? attemptTime.toISOString() : null,
    };

    const updatedPayload = {
      data,
      _delivery: updatedMeta,
    };

    const updated = await db.webhookEvent.update({
      where: { id: created.id },
      data: {
        deliveryStatus: nextStatus,
        attempts: nextAttempts,
        payload: updatedPayload as unknown as Prisma.InputJsonValue,
      },
    });

    if (!deliveryResult.delivered) {
      logger.warn(
        {
          eventId: created.id,
          merchantId,
          eventType,
          endpointId: endpoint.id,
          statusCode: deliveryResult.statusCode,
          error: deliveryResult.error,
          nextRetryAt: updatedMeta.nextRetryAt,
        },
        'Initial webhook delivery failed; scheduled for retry',
      );
    }

    results.push({
      id: updated.id,
      merchantId: updated.merchantId,
      eventType: updated.eventType,
      payload: updatedPayload,
      deliveryStatus: updated.deliveryStatus as WebhookStatus,
      attempts: updated.attempts,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
    });
  }

  return results;
}

/**
 * Sends a synthetic signed test webhook event to a specific endpoint (or the first active one).
 */
export async function sendTestWebhook(
  merchantId: string,
  options: { endpointId?: string; eventType?: WebhookEventType } = {},
  deps: WebhookServiceDependencies = {},
): Promise<{
  endpointId: string;
  eventType: WebhookEventType;
  result: DeliverWebhookResult;
}> {
  const store = deps.endpointStore ?? defaultWebhookEndpointStore;
  const eventType: WebhookEventType = options.eventType ?? 'invoice.paid';

  let endpoint: StoredWebhookEndpoint | null = null;
  if (options.endpointId) {
    endpoint = await store.findByIdForMerchant(merchantId, options.endpointId);
  } else {
    const all = await store.findByMerchantId(merchantId);
    endpoint = all.find((ep) => ep.active) ?? null;
  }

  if (!endpoint) {
    throw new NotFoundError('No matching active webhook endpoint found for merchant');
  }

  const result = await deliverWebhookPayload(
    {
      url: endpoint.url,
      secret: endpoint.signingSecret,
      eventId: `evt_test_${crypto.randomUUID()}`,
      eventType,
      payload: {
        test: true,
        merchantId,
        invoiceReference: 'INV-TEST0001',
        status: 'PAID',
        amount: '10.0000000',
        assetCode: 'XLM',
      },
    },
    deps,
  );

  return {
    endpointId: endpoint.id,
    eventType,
    result,
  };
}
