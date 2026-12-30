/**
 * @file src/stellar/chainReader/rpcReader.ts
 * @summary Stellar RPC implementation of IChainReader for Soroban SAC token transfers.
 *
 * Purpose:
 *   [Step 82 / Issue #16] Implements a production-grade Stellar RPC driver fulfilling
 *   IChainReader using @stellar/stellar-sdk rpc.Server (`getEvents`) to detect
 *   Soroban Stellar Asset Contract (SAC) `transfer` events (native XLM, USDC, and
 *   custom SAC tokens) targeting a merchant's Stellar address.
 *
 * Inputs:
 *   - Stellar RPC endpoint URL (or injected rpc.Server), merchant G... address,
 *     optional cursor (event paging token or ledger sequence), and stream callbacks.
 *
 * Outputs:
 *   - RpcChainReader fulfilling IChainReader and emitting NormalizedChainPayment records.
 *
 * Interacting Modules:
 *   - Implements IChainReader from chainReader.interface.ts.
 *   - Instantiated by stellar/chainReader/index.ts when CHAIN_READER_DRIVER=rpc.
 *   - Consumed by stellar/listener/listener.service.ts and stellar/reconciler/reconciler.service.ts.
 */

import {
  Address,
  Asset,
  Networks,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { envConfig } from '../../config/env.js';
import {
  getNetworkPassphrase,
  getOfficialUsdcIssuer,
  TESTNET_USDC_ISSUER,
} from '../../config/stellar.js';
import { formatStellarAmount, fromStroops } from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';
import { deriveMuxedAddress, normalizeMuxedId } from '../../utils/muxedAccount.util.js';
import {
  assertValidStellarAddress,
  isValidStellarAddress,
} from '../../utils/stellarAddress.util.js';
import {
  IChainReader,
  NormalizedChainPayment,
} from './chainReader.interface.js';

export const DEFAULT_TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';
export const DEFAULT_RPC_POLL_INTERVAL_MS = 5000;
export const DEFAULT_RPC_LOOKBACK_LEDGERS = 1000;
export const DEFAULT_RPC_STREAM_LOOKBACK_LEDGERS = 10;
export const DEFAULT_RPC_EVENTS_LIMIT = 100;
export const MAX_RPC_TX_MEMO_CACHE_SIZE = 500;

export interface SacAssetDescriptor {
  assetCode: string;
  assetIssuer: string | null;
}

export interface RpcTransactionMemoInfo {
  memo: string | null;
  memoType: string | null;
}

export interface RpcChainReaderOptions {
  /** Polling interval in milliseconds for streamPayments (defaults to envConfig or 5000ms). */
  pollIntervalMs?: number;
  /** Number of historical ledgers to scan in fetchRecentPayments (default: 1000). */
  lookbackLedgers?: number;
  /** Number of ledgers to look back when streamPayments starts without a cursor (default: 10). */
  streamInitialLookbackLedgers?: number;
  /** Optional list of SAC contract IDs to restrict getEvents filtering. */
  contractIds?: string[];
  /** Optional mapping of SAC contract ID -> { assetCode, assetIssuer } for 3-topic transfers. */
  knownContractAssets?: Record<string, SacAssetDescriptor>;
  /** Stellar network passphrase used to derive default XLM/USDC SAC contract IDs. */
  networkPassphrase?: string;
  /** Whether to resolve transaction memos via server.getTransaction (default: true). */
  resolveMemos?: boolean;
  /** Maximum events per getEvents RPC request (default: 100). */
  eventsLimit?: number;
}

export interface RpcEventLike {
  id: string;
  type: rpc.Api.EventType;
  ledger: number;
  ledgerClosedAt: string;
  pagingToken?: string;
  inSuccessfulContractCall?: boolean;
  txHash: string;
  contractId?: string | { contractId(): string };
  topic: Array<xdr.ScVal | string>;
  value: xdr.ScVal | string;
}

export interface DecodedSacTransferValue {
  amountStroops: bigint;
  amountFormatted: string;
  destinationMuxedId: string | null;
}

const TRANSFER_TOPIC_XDR = xdr.ScVal.scvSymbol('transfer').toXDR('base64');

/**
 * Instantiates a configured @stellar/stellar-sdk rpc.Server client.
 */
export function createRpcServer(
  rpcUrl: string = envConfig.STELLAR_RPC_URL || DEFAULT_TESTNET_RPC_URL,
): rpc.Server {
  return new rpc.Server(rpcUrl, {
    allowHttp: rpcUrl.startsWith('http://'),
  });
}

/**
 * Resolves a safe network passphrase without throwing when env vars are omitted in tests.
 */
function resolveSafeNetworkPassphrase(override?: string): string {
  if (override) {
    return override;
  }
  try {
    return getNetworkPassphrase();
  } catch {
    return Networks.TESTNET;
  }
}

/**
 * Resolves a safe default map of well-known SAC contract IDs (native XLM and official USDC)
 * for the active Stellar network.
 */
export function buildDefaultKnownSacAssets(
  networkPassphrase?: string,
): Record<string, SacAssetDescriptor> {
  const passphrase = resolveSafeNetworkPassphrase(networkPassphrase);
  const map: Record<string, SacAssetDescriptor> = {};

  try {
    const xlmContractId = Asset.native().contractId(passphrase);
    map[xlmContractId] = { assetCode: 'XLM', assetIssuer: null };
  } catch {
    // Ignore if passphrase cannot derive native contract ID
  }

  try {
    const network = passphrase === Networks.PUBLIC ? 'PUBLIC' : 'TESTNET';
    let usdcIssuer: string;
    try {
      usdcIssuer = getOfficialUsdcIssuer(network);
    } catch {
      usdcIssuer = TESTNET_USDC_ISSUER;
    }
    const usdcContractId = new Asset('USDC', usdcIssuer).contractId(passphrase);
    map[usdcContractId] = { assetCode: 'USDC', assetIssuer: usdcIssuer };
  } catch {
    // Ignore if USDC SAC contract ID cannot be derived
  }

  return map;
}

/**
 * Builds Soroban `getEvents` filters matching SAC `transfer` events whose
 * recipient (`topic[2]`) equals the merchant's Stellar address.
 *
 * Matches both:
 * - 4-topic CAP-0046-06 SAC transfers: `[symbol("transfer"), from, to, asset_name]`
 * - 3-topic SEP-41 token transfers:    `[symbol("transfer"), from, to]`
 */
export function buildSacTransferFilters(
  accountAddress: string,
  contractIds?: string[],
): rpc.Api.EventFilter[] {
  assertValidStellarAddress(accountAddress, 'RPC SAC filter accountAddress');
  const toTopicXdr = Address.fromString(accountAddress).toScVal().toXDR('base64');

  const filter: rpc.Api.EventFilter = {
    type: 'contract',
    topics: [
      [TRANSFER_TOPIC_XDR, '*', toTopicXdr, '*'],
      [TRANSFER_TOPIC_XDR, '*', toTopicXdr],
    ],
  };

  if (contractIds && contractIds.length > 0) {
    filter.contractIds = contractIds;
  }

  return [filter];
}

/**
 * Converts a raw base64 XDR string or xdr.ScVal instance into an xdr.ScVal.
 */
function ensureScVal(input: xdr.ScVal | string): xdr.ScVal {
  if (typeof input === 'string') {
    return xdr.ScVal.fromXDR(input, 'base64');
  }
  return input;
}

/**
 * Parses a CAP-0046-06 SAC asset identifier string from `topic[3]`.
 * Examples:
 * - `"native"` -> `{ assetCode: "XLM", assetIssuer: null }`
 * - `"USDC:GBBD47..."` -> `{ assetCode: "USDC", assetIssuer: "GBBD47..." }`
 */
export function parseSacAssetString(assetName: string): SacAssetDescriptor | null {
  const trimmed = assetName.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.toLowerCase() === 'native') {
    return { assetCode: 'XLM', assetIssuer: null };
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
    return null;
  }

  const assetCode = trimmed.slice(0, colonIdx).trim();
  const assetIssuer = trimmed.slice(colonIdx + 1).trim();

  if (!assetCode || !isValidStellarAddress(assetIssuer)) {
    return null;
  }

  return { assetCode, assetIssuer };
}

/**
 * Decodes a Soroban SAC `transfer` event value ScVal.
 * Supports:
 * - Standard CAP-0046-06 `i128` amount in stroops.
 * - CAP-0067 muxed transfer map `{ amount: i128, to_muxed_id?: u64 | string }`.
 */
export function decodeSacTransferValue(
  rawValue: xdr.ScVal | string,
): DecodedSacTransferValue | null {
  let nativeValue: unknown;
  try {
    nativeValue = scValToNative(ensureScVal(rawValue));
  } catch {
    return null;
  }

  let stroops: bigint | null = null;
  let muxedId: string | null = null;

  if (typeof nativeValue === 'bigint') {
    stroops = nativeValue;
  } else if (typeof nativeValue === 'number' && Number.isInteger(nativeValue)) {
    stroops = BigInt(nativeValue);
  } else if (nativeValue && typeof nativeValue === 'object') {
    const record = nativeValue as Record<string, unknown>;
    const rawAmount = record.amount;
    if (typeof rawAmount === 'bigint') {
      stroops = rawAmount;
    } else if (typeof rawAmount === 'number' && Number.isInteger(rawAmount)) {
      stroops = BigInt(rawAmount);
    } else if (typeof rawAmount === 'string' && /^\d+$/.test(rawAmount)) {
      stroops = BigInt(rawAmount);
    }

    const rawMuxed = record.to_muxed_id;
    if (
      typeof rawMuxed === 'bigint' ||
      typeof rawMuxed === 'number' ||
      typeof rawMuxed === 'string'
    ) {
      muxedId = normalizeMuxedId(rawMuxed);
    }
  }

  if (stroops === null || stroops <= 0n) {
    return null;
  }

  const amountFormatted = formatStellarAmount(fromStroops(stroops));
  return {
    amountStroops: stroops,
    amountFormatted,
    destinationMuxedId: muxedId,
  };
}

/**
 * Extracts a deterministic non-negative operation/event index from a Soroban event ID.
 * Soroban RPC event IDs follow `<20-digit-toid>-<10-digit-event-index>`.
 */
export function extractRpcEventIndex(event: Pick<RpcEventLike, 'id' | 'pagingToken'>): number {
  const token = event.id || event.pagingToken || '';
  const dashIdx = token.lastIndexOf('-');
  if (dashIdx !== -1) {
    const suffix = token.slice(dashIdx + 1);
    if (/^\d+$/.test(suffix)) {
      const parsed = Number.parseInt(suffix, 10);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }

  const numericPart = dashIdx !== -1 ? token.slice(0, dashIdx) : token;
  if (/^\d+$/.test(numericPart)) {
    try {
      const toid = BigInt(numericPart);
      const opOrder = Number(toid & 0xfffn);
      return opOrder > 0 ? opOrder - 1 : 0;
    } catch {
      return 0;
    }
  }

  return 0;
}

/**
 * Extracts the contract ID string from an RpcEventLike record.
 */
function extractContractId(
  contractId: RpcEventLike['contractId'],
): string | null {
  if (!contractId) {
    return null;
  }
  if (typeof contractId === 'string') {
    return contractId;
  }
  if (typeof contractId.contractId === 'function') {
    try {
      return contractId.contractId();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Extracts memo text/value and memoType from a Stellar TransactionEnvelope XDR.
 * Supports V0, V1, and FeeBump transaction envelopes.
 */
export function extractMemoFromEnvelope(
  envelope: xdr.TransactionEnvelope | string | undefined,
): RpcTransactionMemoInfo {
  if (!envelope) {
    return { memo: null, memoType: null };
  }

  let env: xdr.TransactionEnvelope;
  try {
    env =
      typeof envelope === 'string'
        ? xdr.TransactionEnvelope.fromXDR(envelope, 'base64')
        : envelope;
  } catch {
    return { memo: null, memoType: null };
  }

  let memoXdr: xdr.Memo | undefined;
  try {
    switch (env.switch().name) {
      case 'envelopeTypeTx':
        memoXdr = env.v1().tx().memo();
        break;
      case 'envelopeTypeTxV0':
        memoXdr = env.v0().tx().memo();
        break;
      case 'envelopeTypeTxFeeBump': {
        const inner = env.feeBump().tx().innerTx();
        if (inner.switch().name === 'envelopeTypeTx') {
          memoXdr = inner.v1().tx().memo();
        }
        break;
      }
      default:
        return { memo: null, memoType: null };
    }
  } catch {
    return { memo: null, memoType: null };
  }

  if (!memoXdr) {
    return { memo: null, memoType: null };
  }

  switch (memoXdr.switch().name) {
    case 'memoNone':
      return { memo: null, memoType: 'none' };
    case 'memoText': {
      const raw = memoXdr.text();
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
      const trimmed = text.trim();
      return { memo: trimmed === '' ? null : trimmed, memoType: 'text' };
    }
    case 'memoId':
      return { memo: memoXdr.id().toString(), memoType: 'id' };
    case 'memoHash':
      return { memo: Buffer.from(memoXdr.hash()).toString('hex'), memoType: 'hash' };
    case 'memoReturn':
      return { memo: Buffer.from(memoXdr.retHash()).toString('hex'), memoType: 'return' };
    default:
      return { memo: null, memoType: null };
  }
}

/**
 * Normalizes a Soroban SAC `transfer` event into a NormalizedChainPayment.
 * Returns null if the event is not a valid successful SAC transfer targeting `expectedDestination`.
 */
export function normalizeSacTransferEvent(
  event: RpcEventLike,
  options?: {
    expectedDestination?: string;
    knownContractAssets?: Record<string, SacAssetDescriptor>;
    memoInfo?: RpcTransactionMemoInfo;
  },
): NormalizedChainPayment | null {
  if (!event || event.type !== 'contract') {
    return null;
  }

  if (event.inSuccessfulContractCall === false) {
    return null;
  }

  if (!event.txHash || !Array.isArray(event.topic) || event.topic.length < 3) {
    return null;
  }

  let eventName: unknown;
  let fromAddr: unknown;
  let toAddr: unknown;
  try {
    eventName = scValToNative(ensureScVal(event.topic[0]));
    fromAddr = scValToNative(ensureScVal(event.topic[1]));
    toAddr = scValToNative(ensureScVal(event.topic[2]));
  } catch {
    return null;
  }

  if (eventName !== 'transfer') {
    return null;
  }

  if (typeof fromAddr !== 'string' || typeof toAddr !== 'string') {
    return null;
  }

  if (options?.expectedDestination && toAddr !== options.expectedDestination) {
    return null;
  }

  const decodedValue = decodeSacTransferValue(event.value);
  if (!decodedValue) {
    return null;
  }

  // Resolve asset metadata from topic[3] (CAP-0046-06) or known contract map
  let asset: SacAssetDescriptor | null = null;
  if (event.topic.length >= 4) {
    try {
      const rawAssetTopic = scValToNative(ensureScVal(event.topic[3]));
      if (typeof rawAssetTopic === 'string') {
        asset = parseSacAssetString(rawAssetTopic);
      }
    } catch {
      asset = null;
    }
  }

  const contractId = extractContractId(event.contractId);
  if (!asset && contractId && options?.knownContractAssets?.[contractId]) {
    asset = options.knownContractAssets[contractId];
  }

  if (!asset) {
    if (!contractId) {
      return null;
    }
    asset = {
      assetCode: contractId,
      assetIssuer: contractId,
    };
  }

  const parsedTimestamp = new Date(event.ledgerClosedAt);
  const timestamp = Number.isNaN(parsedTimestamp.getTime())
    ? new Date()
    : parsedTimestamp;

  const destinationMuxedId = decodedValue.destinationMuxedId;
  let destinationMuxedAddress: string | null = null;
  if (destinationMuxedId && isValidStellarAddress(toAddr)) {
    try {
      destinationMuxedAddress = deriveMuxedAddress(toAddr, destinationMuxedId);
    } catch {
      destinationMuxedAddress = null;
    }
  }

  const normalized: NormalizedChainPayment = {
    txHash: event.txHash,
    operationIndex: extractRpcEventIndex(event),
    senderAddress: fromAddr,
    destinationAddress: toAddr,
    amount: decodedValue.amountFormatted,
    assetCode: asset.assetCode,
    assetIssuer: asset.assetIssuer,
    memo: options?.memoInfo?.memo ?? null,
    memoType: options?.memoInfo?.memoType ?? null,
    ledger: String(event.ledger),
    timestamp,
    pagingToken: event.pagingToken || event.id,
  };

  if (destinationMuxedId) {
    normalized.destinationMuxedId = destinationMuxedId;
    normalized.destinationMuxedAddress = destinationMuxedAddress;
  }

  return normalized;
}

/**
 * Resolves transaction memo via `rpc.Server.getTransaction` with bounded in-memory caching
 * so multi-event transactions only incur a single RPC lookup.
 */
export async function resolveRpcTransactionMemo(
  txHash: string,
  server: rpc.Server,
  cache: Map<string, RpcTransactionMemoInfo>,
): Promise<RpcTransactionMemoInfo> {
  const cached = cache.get(txHash);
  if (cached) {
    return cached;
  }

  if (typeof server.getTransaction !== 'function') {
    return { memo: null, memoType: null };
  }

  let info: RpcTransactionMemoInfo = { memo: null, memoType: null };
  try {
    const txResponse = await server.getTransaction(txHash);
    if (
      txResponse &&
      txResponse.status === rpc.Api.GetTransactionStatus.SUCCESS &&
      'envelopeXdr' in txResponse &&
      txResponse.envelopeXdr
    ) {
      info = extractMemoFromEnvelope(txResponse.envelopeXdr);
    }
  } catch (err) {
    logger.debug(
      { txHash, err: err instanceof Error ? err.message : String(err) },
      'Failed to resolve Stellar RPC transaction memo; proceeding without memo',
    );
  }

  if (cache.size >= MAX_RPC_TX_MEMO_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(txHash, info);

  return info;
}

/**
 * Determines whether a cursor string represents a numeric ledger sequence
 * rather than a Soroban RPC event paging token (`<toid>-<idx>`).
 */
function parseNumericLedgerCursor(cursor: string | undefined): number | null {
  if (!cursor) {
    return null;
  }
  const trimmed = cursor.trim();
  if (/^\d+$/.test(trimmed)) {
    const seq = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(seq) && seq > 0) {
      return seq;
    }
  }
  return null;
}

export class RpcChainReader implements IChainReader {
  readonly driver = 'rpc' as const;
  readonly server: rpc.Server;
  private readonly pollIntervalMs: number;
  private readonly lookbackLedgers: number;
  private readonly streamInitialLookbackLedgers: number;
  private readonly contractIds?: string[];
  private readonly knownContractAssets: Record<string, SacAssetDescriptor>;
  private readonly resolveMemos: boolean;
  private readonly eventsLimit: number;
  private readonly txMemoCache = new Map<string, RpcTransactionMemoInfo>();

  constructor(
    rpcUrlOrServer?: string | rpc.Server,
    options: RpcChainReaderOptions = {},
  ) {
    if (!rpcUrlOrServer) {
      this.server = createRpcServer();
    } else if (typeof rpcUrlOrServer === 'string') {
      this.server = createRpcServer(rpcUrlOrServer);
    } else {
      this.server = rpcUrlOrServer;
    }

    let defaultPollInterval = DEFAULT_RPC_POLL_INTERVAL_MS;
    if (options.pollIntervalMs === undefined) {
      try {
        defaultPollInterval = envConfig.RECONCILER_INTERVAL_MS;
      } catch {
        defaultPollInterval = DEFAULT_RPC_POLL_INTERVAL_MS;
      }
    }

    this.pollIntervalMs = options.pollIntervalMs ?? defaultPollInterval;
    this.lookbackLedgers = options.lookbackLedgers ?? DEFAULT_RPC_LOOKBACK_LEDGERS;
    this.streamInitialLookbackLedgers =
      options.streamInitialLookbackLedgers ?? DEFAULT_RPC_STREAM_LOOKBACK_LEDGERS;
    this.contractIds = options.contractIds;
    this.knownContractAssets = {
      ...buildDefaultKnownSacAssets(options.networkPassphrase),
      ...(options.knownContractAssets ?? {}),
    };
    this.resolveMemos = options.resolveMemos ?? true;
    this.eventsLimit = options.eventsLimit ?? DEFAULT_RPC_EVENTS_LIMIT;
  }

  /**
   * Polls Soroban `getEvents` for SAC `transfer` events targeting `accountAddress`,
   * invoking `onPayment` for each normalized incoming payment and advancing the cursor.
   * Returns an unsubscribe function that stops the polling loop cleanly.
   */
  streamPayments(
    accountAddress: string,
    cursor: string | undefined,
    onPayment: (payment: NormalizedChainPayment) => Promise<void>,
    onError: (error: Error) => void,
  ): () => void {
    assertValidStellarAddress(accountAddress, 'RPC stream accountAddress');

    const filters = buildSacTransferFilters(accountAddress, this.contractIds);
    const numericLedgerCursor = parseNumericLedgerCursor(cursor);
    let currentCursor: string | undefined =
      numericLedgerCursor === null && cursor?.trim() ? cursor.trim() : undefined;
    let nextStartLedger: number | undefined = numericLedgerCursor ?? undefined;
    let stopped = false;
    let isPolling = false;
    const seenPagingTokens = new Set<string>();

    const pollOnce = async (): Promise<void> => {
      if (stopped || isPolling) {
        return;
      }
      isPolling = true;

      try {
        let request: rpc.Server.GetEventsRequest;
        if (currentCursor) {
          request = {
            cursor: currentCursor,
            filters,
            limit: this.eventsLimit,
          };
        } else {
          if (nextStartLedger === undefined) {
            const latest = await this.server.getLatestLedger();
            nextStartLedger = Math.max(
              1,
              latest.sequence - this.streamInitialLookbackLedgers,
            );
          }
          request = {
            startLedger: nextStartLedger,
            filters,
            limit: this.eventsLimit,
          };
        }

        const response = await this.server.getEvents(request);
        const events = (response.events ?? []) as unknown as RpcEventLike[];

        if (events.length === 0) {
          if (!currentCursor && typeof response.latestLedger === 'number') {
            nextStartLedger = response.latestLedger + 1;
          }
          return;
        }

        for (const event of events) {
          if (stopped) {
            break;
          }

          const token = event.pagingToken || event.id;
          if (token) {
            currentCursor = token;
            if (seenPagingTokens.has(token)) {
              continue;
            }
            seenPagingTokens.add(token);
            if (seenPagingTokens.size > 2000) {
              const first = seenPagingTokens.values().next().value;
              if (first !== undefined) {
                seenPagingTokens.delete(first);
              }
            }
          }

          const memoInfo = this.resolveMemos
            ? await resolveRpcTransactionMemo(
                event.txHash,
                this.server,
                this.txMemoCache,
              )
            : { memo: null, memoType: null };

          const normalized = normalizeSacTransferEvent(event, {
            expectedDestination: accountAddress,
            knownContractAssets: this.knownContractAssets,
            memoInfo,
          });

          if (!normalized) {
            continue;
          }

          await onPayment(normalized);
        }
      } catch (err) {
        if (!stopped) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        isPolling = false;
      }
    };

    const timer = setInterval(() => {
      void pollOnce();
    }, this.pollIntervalMs);

    // Kick off an initial poll on next tick so callers immediately receive recent events
    void pollOnce();

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  /**
   * Fetches recent historical SAC `transfer` payments targeting `accountAddress`
   * by scanning `getEvents` from `latestLedger - lookbackLedgers` to latest.
   */
  async fetchRecentPayments(
    accountAddress: string,
    limit = 50,
  ): Promise<NormalizedChainPayment[]> {
    assertValidStellarAddress(accountAddress, 'RPC fetch accountAddress');

    const safeLimit = Math.max(1, limit);
    const latest = await this.server.getLatestLedger();
    const startLedger = Math.max(1, latest.sequence - this.lookbackLedgers);
    const filters = buildSacTransferFilters(accountAddress, this.contractIds);

    const response = await this.server.getEvents({
      startLedger,
      filters,
      limit: Math.max(safeLimit, this.eventsLimit),
    });

    const events = (response.events ?? []) as unknown as RpcEventLike[];
    const payments: NormalizedChainPayment[] = [];

    for (const event of events) {
      const memoInfo = this.resolveMemos
        ? await resolveRpcTransactionMemo(
            event.txHash,
            this.server,
            this.txMemoCache,
          )
        : { memo: null, memoType: null };

      const normalized = normalizeSacTransferEvent(event, {
        expectedDestination: accountAddress,
        knownContractAssets: this.knownContractAssets,
        memoInfo,
      });

      if (normalized) {
        payments.push(normalized);
      }
    }

    // Sort descending by ledger then operationIndex to match HorizonChainReader.fetchRecentPayments
    payments.sort((a, b) => {
      const ledgerDiff = Number(b.ledger) - Number(a.ledger);
      if (ledgerDiff !== 0) {
        return ledgerDiff;
      }
      return b.operationIndex - a.operationIndex;
    });

    return payments.slice(0, safeLimit);
  }
}
