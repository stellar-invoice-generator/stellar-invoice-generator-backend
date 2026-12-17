/**
 * @file src/stellar/listener/listener.service.ts
 * @summary Real-time Stellar payment stream listener and atomic settlement orchestrator.
 * 
 * Purpose:
 *   - [Step 84] Loads the last saved cursor from ListenerState to resume without gaps.
 *   - Performs idempotency checks on (txHash, operationIndex).
 *   - Evaluates normalized payments via matcher.service.ts.
 *   - Persists Payment, Invoice status updates, and ListenerState cursor atomically.
 *   - Implements exponential reconnection backoff on SSE stream disconnects.
 * 
 * Inputs:
 *   - Stream events from IChainReader, database state from config/prisma.ts.
 * 
 * Outputs:
 *   - Persisted Payment records, updated Invoice records, and updated ListenerState.
 * 
 * Interacting Modules:
 *   - Consumes stellar/chainReader/chainReader.interface.ts.
 *   - Invokes stellar/matcher/matcher.service.ts.
 *   - Started by worker.ts and inspected by GET /health/listener in server.ts.
 */

import { prisma } from '../../config/prisma.js';

export const DEFAULT_STREAM_NAME = 'horizon_payments_stream';

/**
 * Step 84: Retrieves the last persisted Stellar paging cursor for a named stream
 * from the ListenerState table. Returns undefined when starting fresh.
 */
export async function getLastCursor(
  streamName: string = DEFAULT_STREAM_NAME,
  client: typeof prisma = prisma,
): Promise<string | undefined> {
  const state = await client.listenerState.findUnique({
    where: { streamName },
    select: { lastCursor: true },
  });

  if (!state || !state.lastCursor || state.lastCursor.trim() === '') {
    return undefined;
  }

  return state.lastCursor;
}

/**
 * Step 85: Idempotency pre-check querying Payment by its composite unique key
 * (txHash, operationIndex). Prevents reprocessing already-settled operations.
 */
export async function isPaymentAlreadyProcessed(
  txHash: string,
  operationIndex: number,
  client: Pick<typeof prisma, 'payment'> = prisma,
): Promise<boolean> {
  const existing = await client.payment.findUnique({
    where: {
      txHash_operationIndex: {
        txHash,
        operationIndex,
      },
    },
    select: { id: true },
  });

  return Boolean(existing);
}
