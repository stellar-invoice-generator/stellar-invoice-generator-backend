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
import {
  IChainReader,
  NormalizedChainPayment,
} from './chainReader.interface.js';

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

  constructor(horizonUrlOrServer?: string | Horizon.Server) {
    if (!horizonUrlOrServer) {
      this.server = createHorizonServer();
    } else if (typeof horizonUrlOrServer === 'string') {
      this.server = createHorizonServer(horizonUrlOrServer);
    } else {
      this.server = horizonUrlOrServer;
    }
  }

  streamPayments(
    _accountAddress: string,
    _cursor: string | undefined,
    _onPayment: (payment: NormalizedChainPayment) => Promise<void>,
    _onError: (error: Error) => void,
  ): () => void {
    return () => {};
  }

  async fetchRecentPayments(
    _accountAddress: string,
    _limit = 50,
  ): Promise<NormalizedChainPayment[]> {
    return [];
  }
}
