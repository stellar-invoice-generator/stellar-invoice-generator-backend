/**
 * @file src/stellar/chainReader/horizonReader.ts
 * @summary Stellar Horizon implementation of IChainReader.
 * 
 * Purpose:
 *   [Step 77] Initializes @stellar/stellar-sdk Horizon.Server from envConfig.HORIZON_URL.
 *   Connects to Horizon REST & SSE APIs to stream payments, extract transaction memos,
 *   and normalize incoming payment operations into NormalizedChainPayment records.
 * 
 * Inputs:
 *   - Horizon URL from config/env.ts (or constructor injection), account public address, and cursor.
 * 
 * Outputs:
 *   - HorizonChainReader fulfilling IChainReader.
 * 
 * Interacting Modules:
 *   - Implements IChainReader from chainReader.interface.ts.
 *   - Utilizes @stellar/stellar-sdk Horizon.Server.
 *   - Instantiated by stellar/chainReader/index.ts.
 */

import { Horizon } from '@stellar/stellar-sdk';
import { envConfig } from '../../config/env.js';
import { formatStellarAmount, toDecimal } from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';
import { assertValidStellarAddress } from '../../utils/stellarAddress.util.js';
import {
  IChainReader,
  NormalizedChainPayment,
} from './chainReader.interface.js';

export const MAX_TX_MEMO_CACHE_SIZE = 500;

export const SUPPORTED_PAYMENT_OP_TYPES = new Set([
  'payment',
  'path_payment_strict_receive',
  'path_payment_strict_send',
]);

export interface HorizonTransactionLike {
  hash?: string;
  ledger_attr?: number | string;
  ledger?: number | string;
  memo?: string;
  memo_type?: string;
}

export interface HorizonPaymentOperationLike {
  id?: string;
  type: string;
  paging_token: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  created_at: string;
  from: string;
  to: string;
  amount: string;
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  operation_index?: number;
  ledger?: number | string;
  transaction_attr?: HorizonTransactionLike;
  transaction?: () => Promise<HorizonTransactionLike>;
}

/**
 * Checks whether a Horizon operation record is a supported payment operation
 * from a successful transaction.
 */
export function isSupportedPaymentOperation(record: HorizonPaymentOperationLike): boolean {
  if (!record || !SUPPORTED_PAYMENT_OP_TYPES.has(record.type)) {
    return false;
  }
  if (record.transaction_successful === false) {
    return false;
  }
  return Boolean(record.transaction_hash && record.from && record.to && record.amount);
}

/**
 * Extracts a deterministic 0-based operation index from an explicit field or Horizon TOID paging_token.
 * Horizon TOID encodes `(ledger << 32) | (txOrder << 12) | opOrder` where opOrder is 1-based.
 */
export function extractOperationIndex(record: HorizonPaymentOperationLike): number {
  if (typeof record.operation_index === 'number' && record.operation_index >= 0) {
    return record.operation_index;
  }

  const token = record.paging_token || record.id || '';
  if (/^\d+$/.test(token)) {
    try {
      const toid = BigInt(token);
      const opOrder = Number(toid & 0xfffn);
      return opOrder > 0 ? opOrder - 1 : 0;
    } catch {
      return 0;
    }
  }

  return 0;
}

/**
 * Extracts the ledger sequence number from the record, transaction_attr, or TOID paging_token.
 */
export function extractLedgerSequence(record: HorizonPaymentOperationLike): string {
  if (record.ledger !== undefined) {
    return String(record.ledger);
  }
  if (record.transaction_attr?.ledger_attr !== undefined) {
    return String(record.transaction_attr.ledger_attr);
  }
  if (record.transaction_attr?.ledger !== undefined) {
    return String(record.transaction_attr.ledger);
  }
  if (/^\d+$/.test(record.paging_token || '')) {
    try {
      return String(BigInt(record.paging_token) >> 32n);
    } catch {
      return '0';
    }
  }
  return '0';
}

export interface ExtractedMemoInfo {
  memo: string | null;
  memoType: string | null;
  ledger?: string;
}

/**
 * Step 79: Extracts normalized memo and memoType from a Horizon transaction object.
 * Converts memo_type === 'none' or missing memos cleanly to null.
 */
export function extractTransactionMemo(
  tx?: HorizonTransactionLike | null,
): ExtractedMemoInfo {
  if (!tx) {
    return { memo: null, memoType: null };
  }

  const rawMemoType = tx.memo_type ? String(tx.memo_type).toLowerCase() : null;
  const ledger =
    tx.ledger_attr !== undefined
      ? String(tx.ledger_attr)
      : tx.ledger !== undefined
        ? String(tx.ledger)
        : undefined;

  if (!rawMemoType || rawMemoType === 'none' || tx.memo === undefined || tx.memo === null) {
    return { memo: null, memoType: rawMemoType === 'none' ? 'none' : rawMemoType, ledger };
  }

  const trimmedMemo = String(tx.memo).trim();
  return {
    memo: trimmedMemo === '' ? null : trimmedMemo,
    memoType: rawMemoType,
    ledger,
  };
}

/**
 * Step 79: Resolves the parent transaction memo for a Horizon payment operation,
 * using embedded `transaction_attr` when joined or caching by `transaction_hash`
 * to avoid duplicate Horizon lookups on multi-operation transactions.
 */
export async function resolveTransactionMemo(
  record: HorizonPaymentOperationLike,
  server?: Pick<Horizon.Server, 'transactions'>,
  txCache: Map<string, ExtractedMemoInfo> = new Map(),
): Promise<ExtractedMemoInfo> {
  if (record.transaction_attr) {
    const info = extractTransactionMemo(record.transaction_attr);
    txCache.set(record.transaction_hash, info);
    return info;
  }

  const cached = txCache.get(record.transaction_hash);
  if (cached) {
    return cached;
  }

  let tx: HorizonTransactionLike | null = null;
  try {
    if (typeof record.transaction === 'function') {
      tx = await record.transaction();
    } else if (server) {
      tx = (await server.transactions().transaction(record.transaction_hash).call()) as unknown as HorizonTransactionLike;
    }
  } catch (err) {
    logger.warn(
      { err, txHash: record.transaction_hash },
      'Failed to fetch parent transaction for memo extraction',
    );
  }

  const extracted = extractTransactionMemo(tx);
  if (txCache.size >= MAX_TX_MEMO_CACHE_SIZE) {
    const oldestKey = txCache.keys().next().value;
    if (oldestKey !== undefined) {
      txCache.delete(oldestKey);
    }
  }
  txCache.set(record.transaction_hash, extracted);

  return extracted;
}

/**
 * Step 78: Normalizes a raw Horizon payment operation into a NormalizedChainPayment.
 */
export function normalizeHorizonPayment(
  record: HorizonPaymentOperationLike,
  memoInfo?: ExtractedMemoInfo,
): NormalizedChainPayment {
  const isNative = record.asset_type === 'native';
  const assetCode = isNative ? 'XLM' : (record.asset_code ?? '').trim().toUpperCase();
  const assetIssuer = isNative ? null : (record.asset_issuer ?? null);

  return {
    txHash: record.transaction_hash,
    operationIndex: extractOperationIndex(record),
    senderAddress: record.from,
    destinationAddress: record.to,
    amount: formatStellarAmount(toDecimal(record.amount)),
    assetCode,
    assetIssuer,
    memo: memoInfo ? memoInfo.memo : null,
    memoType: memoInfo ? memoInfo.memoType : null,
    ledger: memoInfo?.ledger ?? extractLedgerSequence(record),
    timestamp: new Date(record.created_at),
    pagingToken: record.paging_token,
  };
}

/**
 * Step 77: Instantiates a configured @stellar/stellar-sdk Horizon.Server client.
 */
export function createHorizonServer(
  horizonUrl: string = envConfig.HORIZON_URL,
): Horizon.Server {
  return new Horizon.Server(horizonUrl, {
    allowHttp: horizonUrl.startsWith('http://'),
  });
}

export class HorizonChainReader implements IChainReader {
  readonly driver = 'horizon' as const;
  readonly server: Horizon.Server;
  private readonly txMemoCache = new Map<string, ExtractedMemoInfo>();

  constructor(horizonUrlOrServer?: string | Horizon.Server) {
    if (!horizonUrlOrServer) {
      this.server = createHorizonServer();
    } else if (typeof horizonUrlOrServer === 'string') {
      this.server = createHorizonServer(horizonUrlOrServer);
    } else {
      this.server = horizonUrlOrServer;
    }
  }

  /**
   * Step 80: Streams incoming payments for an account over Horizon SSE.
   */
  streamPayments(
    accountAddress: string,
    cursor: string | undefined,
    onPayment: (payment: NormalizedChainPayment) => Promise<void>,
    onError: (error: Error) => void,
  ): () => void {
    assertValidStellarAddress(accountAddress, 'Horizon stream accountAddress');

    let builder = this.server
      .payments()
      .forAccount(accountAddress)
      .join('transactions');

    if (cursor && cursor.trim() !== '') {
      builder = builder.cursor(cursor.trim());
    }

    const closeStream = builder.stream({
      onmessage: async (rawRecord: unknown) => {
        try {
          const record = rawRecord as HorizonPaymentOperationLike;
          if (!isSupportedPaymentOperation(record)) {
            return;
          }

          const memoInfo = await resolveTransactionMemo(
            record,
            this.server,
            this.txMemoCache,
          );
          const normalized = normalizeHorizonPayment(record, memoInfo);
          await onPayment(normalized);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          onError(error);
        }
      },
      onerror: (rawError: unknown) => {
        const error =
          rawError instanceof Error
            ? rawError
            : new Error(`Horizon SSE stream error: ${String(rawError)}`);
        onError(error);
      },
    });

    return () => {
      if (typeof closeStream === 'function') {
        closeStream();
      }
    };
  }

  /**
   * Step 81: Fetches recent historical payments for an account in descending order
   * for missed-payment reconciliation sweeps.
   */
  async fetchRecentPayments(
    accountAddress: string,
    limit = 50,
  ): Promise<NormalizedChainPayment[]> {
    assertValidStellarAddress(accountAddress, 'Horizon fetch accountAddress');

    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
    const page = await this.server
      .payments()
      .forAccount(accountAddress)
      .join('transactions')
      .order('desc')
      .limit(safeLimit)
      .call();

    const rawRecords = (page.records ?? []) as unknown as HorizonPaymentOperationLike[];
    const normalized: NormalizedChainPayment[] = [];

    for (const record of rawRecords) {
      if (!isSupportedPaymentOperation(record)) {
        continue;
      }

      const memoInfo = await resolveTransactionMemo(
        record,
        this.server,
        this.txMemoCache,
      );
      normalized.push(normalizeHorizonPayment(record, memoInfo));
    }

    return normalized;
  }
}
