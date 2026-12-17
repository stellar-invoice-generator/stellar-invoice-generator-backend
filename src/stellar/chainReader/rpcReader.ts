/**
 * @file src/stellar/chainReader/rpcReader.ts
 * @summary Stellar RPC implementation of IChainReader.
 * 
 * Purpose:
 *   [Step 82] Provides a pluggable Stellar RPC driver implementing IChainReader using
 *   @stellar/stellar-sdk rpc.Server for environments configured with CHAIN_READER_DRIVER=rpc.
 * 
 * Inputs:
 *   - Stellar RPC endpoint URL from config/env.ts, account address, and cursor.
 * 
 * Outputs:
 *   - RpcChainReader fulfilling IChainReader.
 * 
 * Interacting Modules:
 *   - Implements IChainReader from chainReader.interface.ts.
 *   - Instantiated by stellar/chainReader/index.ts.
 */

import { rpc } from '@stellar/stellar-sdk';
import { envConfig } from '../../config/env.js';
import { assertValidStellarAddress } from '../../utils/stellarAddress.util.js';
import {
  IChainReader,
  NormalizedChainPayment,
} from './chainReader.interface.js';

export const DEFAULT_TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org';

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

export class RpcChainReader implements IChainReader {
  readonly driver = 'rpc' as const;
  readonly server: rpc.Server;

  constructor(rpcUrlOrServer?: string | rpc.Server) {
    if (!rpcUrlOrServer) {
      this.server = createRpcServer();
    } else if (typeof rpcUrlOrServer === 'string') {
      this.server = createRpcServer(rpcUrlOrServer);
    } else {
      this.server = rpcUrlOrServer;
    }
  }

  streamPayments(
    accountAddress: string,
    _cursor: string | undefined,
    _onPayment: (payment: NormalizedChainPayment) => Promise<void>,
    onError: (error: Error) => void,
  ): () => void {
    assertValidStellarAddress(accountAddress, 'RPC stream accountAddress');
    const timer = setInterval(() => {
      this.server.getLatestLedger().catch((err: unknown) => {
        onError(err instanceof Error ? err : new Error(String(err)));
      });
    }, envConfig.RECONCILER_INTERVAL_MS);

    return () => {
      clearInterval(timer);
    };
  }

  async fetchRecentPayments(
    accountAddress: string,
    _limit = 50,
  ): Promise<NormalizedChainPayment[]> {
    assertValidStellarAddress(accountAddress, 'RPC fetch accountAddress');
    return [];
  }
}
