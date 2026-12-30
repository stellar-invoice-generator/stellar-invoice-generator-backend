/**
 * @file src/stellar/chainReader/index.ts
 * @summary Chain reader driver factory and barrel export.
 * 
 * Purpose:
 *   [Step 82] Instantiates the configured IChainReader driver ('horizon' or 'rpc')
 *   based on envConfig.CHAIN_READER_DRIVER or explicit driver override.
 * 
 * Inputs:
 *   - Optional driver override ('horizon' | 'rpc') and endpoint URL.
 * 
 * Outputs:
 *   - getChainReader() factory returning an IChainReader instance.
 * 
 * Interacting Modules:
 *   - Used by stellar/listener/listener.service.ts and stellar/reconciler/reconciler.service.ts.
 */

import { envConfig } from '../../config/env.js';
import { IChainReader } from './chainReader.interface.js';
import { HorizonChainReader } from './horizonReader.js';
import { RpcChainReader, RpcChainReaderOptions } from './rpcReader.js';

export * from './chainReader.interface.js';
export * from './horizonReader.js';
export * from './rpcReader.js';

/**
 * Step 82: Resolves and instantiates the configured IChainReader implementation.
 */
export function getChainReader(
  driver: string = envConfig.CHAIN_READER_DRIVER,
  endpointUrl?: string,
  rpcOptions?: RpcChainReaderOptions,
): IChainReader {
  const normalized = driver.trim().toLowerCase();

  switch (normalized) {
    case 'horizon':
      return new HorizonChainReader(endpointUrl);
    case 'rpc':
      return new RpcChainReader(endpointUrl, rpcOptions);
    default:
      throw new Error(
        `Unsupported CHAIN_READER_DRIVER: "${driver}". Expected "horizon" or "rpc".`,
      );
  }
}
