/**
 * @file src/stellar/chainReader/chainReader.interface.ts
 * @summary Pluggable Stellar blockchain reader interface and normalized payment model.
 * 
 * Purpose:
 *   [Step 76] Decouples raw on-chain payment ingestion from matching and settlement logic.
 *   Enables seamless interchangeability between Stellar Horizon (SSE streaming)
 *   and Stellar RPC (stateless polling) without altering downstream services.
 * 
 * Inputs:
 *   - Wallet public address (G...), paging cursor string, and stream/polling callbacks.
 * 
 * Outputs:
 *   - NormalizedChainPayment objects with transaction hashes, operation indexes, memos,
 *     SEP-0023 muxed destination metadata, assets, 7-decimal amounts, ledger sequences,
 *     and paging tokens.
 * 
 * Interacting Modules:
 *   - Implemented by horizonReader.ts and rpcReader.ts.
 *   - Consumed by stellar/listener/listener.service.ts and stellar/reconciler/reconciler.service.ts.
 */

export type ChainReaderDriver = 'horizon' | 'rpc';

export type PaymentOperationType =
  | 'payment'
  | 'path_payment_strict_receive'
  | 'path_payment_strict_send';

export interface PathPaymentHopAsset {
  assetCode: string; // 'XLM' or token code
  assetIssuer: string | null;
}

/**
 * Audit metadata capturing the source asset and swap parameters of a Stellar
 * path payment (`path_payment_strict_receive` or `path_payment_strict_send`).
 */
export interface PathPaymentSourceMetadata {
  operationType: 'path_payment_strict_receive' | 'path_payment_strict_send';
  sourceAssetCode: string; // 'XLM' or token code
  sourceAssetIssuer: string | null;
  sourceAmount: string | null; // 7-decimal string representation when present
  sourceMax?: string | null; // Strict receive upper bound on source spend
  destinationMin?: string | null; // Strict send lower bound on destination receive
  path?: PathPaymentHopAsset[];
}

export interface NormalizedChainPayment {
  txHash: string;
  operationIndex: number;
  senderAddress: string;
  destinationAddress: string;
  destinationMuxedAddress?: string | null;
  destinationMuxedId?: string | null;
  amount: string; // 7-decimal string representation (destination settlement amount)
  assetCode: string; // 'XLM' or token code (destination settlement asset)
  assetIssuer?: string | null;
  memo?: string | null;
  memoType?: string | null;
  ledger: string | bigint;
  timestamp: Date;
  pagingToken: string;
  /** Optional source asset audit metadata populated for Stellar path payments. */
  sourceAssetCode?: string | null;
  sourceAssetIssuer?: string | null;
  sourceAmount?: string | null;
  pathPayment?: PathPaymentSourceMetadata;
}

export interface IChainReader {
  readonly driver: ChainReaderDriver;

  /**
   * Streams incoming payments for an account beginning from a saved cursor.
   * Returns an unsubscribe function to close the stream cleanly.
   */
  streamPayments(
    accountAddress: string,
    cursor: string | undefined,
    onPayment: (payment: NormalizedChainPayment) => Promise<void>,
    onError: (error: Error) => void,
  ): () => void;

  /**
   * Fetches recent historical payments for reconciliation sweeps.
   */
  fetchRecentPayments(
    accountAddress: string,
    limit?: number,
  ): Promise<NormalizedChainPayment[]>;
}
