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

import { envConfig } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import {
  EmailService,
  getEmailService,
} from '../../modules/notifications/email.service.js';
import { InvoiceStatus } from '../../types/index.js';
import { formatStellarAmount } from '../../utils/amount.util.js';
import { deriveMuxedAddress, isValidMuxedId } from '../../utils/muxedAccount.util.js';
import { isValidStellarAddress } from '../../utils/stellarAddress.util.js';
import { logger } from '../../utils/logger.util.js';
import { getChainReader } from '../chainReader/index.js';
import { IChainReader, NormalizedChainPayment } from '../chainReader/chainReader.interface.js';
import { evaluatePayment } from '../matcher/matcher.service.js';
import {
  MatcherEvaluationResult,
  MatcherInvoiceCandidate,
  MatcherPaymentInput,
} from '../matcher/matcher.types.js';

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

/**
 * Step 86: Resolves the candidate Invoice by SEP-0023 muxed destination first
 * (when destinationMuxedId is present), falling back to memo reference lookup,
 * and wires the normalized on-chain payment into the pure MatcherService evaluatePayment().
 */
export async function evaluateIncomingPayment(
  payment: NormalizedChainPayment,
  client: Pick<typeof prisma, 'invoice'> = prisma,
): Promise<MatcherEvaluationResult> {
  const normalizedMemo = payment.memo?.trim() ?? '';
  const normalizedMuxedId = payment.destinationMuxedId?.trim() ?? '';
  let candidate: MatcherInvoiceCandidate | null = null;

  const invoiceSelect = {
    id: true,
    reference: true,
    amount: true,
    amountPaid: true,
    assetCode: true,
    assetIssuer: true,
    status: true,
    dueDate: true,
  } as const;

  // Priority 1: Resolve candidate invoice by SEP-0023 muxed destination address
  if (
    normalizedMuxedId !== '' &&
    isValidMuxedId(normalizedMuxedId) &&
    typeof client.invoice.findFirst === 'function'
  ) {
    let muxedAddress = payment.destinationMuxedAddress?.trim() ?? '';
    if (!muxedAddress && isValidStellarAddress(payment.destinationAddress)) {
      muxedAddress = deriveMuxedAddress(payment.destinationAddress, normalizedMuxedId);
    }

    if (muxedAddress) {
      const muxedInvoice = await client.invoice.findFirst({
        where: {
          paymentLink: {
            contains: `destination=${muxedAddress}`,
          },
        },
        select: invoiceSelect,
      });

      if (muxedInvoice) {
        candidate = {
          id: muxedInvoice.id,
          reference: muxedInvoice.reference,
          muxedId: normalizedMuxedId,
          amount: formatStellarAmount(muxedInvoice.amount.toString()),
          amountPaid: formatStellarAmount(muxedInvoice.amountPaid.toString()),
          assetCode: muxedInvoice.assetCode,
          assetIssuer: muxedInvoice.assetIssuer,
          status: muxedInvoice.status as InvoiceStatus,
          dueDate: muxedInvoice.dueDate,
        };
      }
    }
  }

  // Priority 2: Fall back to invoice reference lookup via transaction memo
  if (!candidate && normalizedMemo !== '') {
    const invoiceRecord = await client.invoice.findUnique({
      where: { reference: normalizedMemo.toUpperCase() },
      select: invoiceSelect,
    });

    if (invoiceRecord) {
      candidate = {
        id: invoiceRecord.id,
        reference: invoiceRecord.reference,
        amount: formatStellarAmount(invoiceRecord.amount.toString()),
        amountPaid: formatStellarAmount(invoiceRecord.amountPaid.toString()),
        assetCode: invoiceRecord.assetCode,
        assetIssuer: invoiceRecord.assetIssuer,
        status: invoiceRecord.status as InvoiceStatus,
        dueDate: invoiceRecord.dueDate,
      };
    }
  }

  const matcherInput: MatcherPaymentInput = {
    txHash: payment.txHash,
    operationIndex: payment.operationIndex,
    senderAddress: payment.senderAddress,
    amount: payment.amount,
    assetCode: payment.assetCode,
    assetIssuer: payment.assetIssuer ?? null,
    memoReceived: payment.memo ?? null,
    muxedIdReceived: normalizedMuxedId !== '' ? normalizedMuxedId : null,
    timestamp: payment.timestamp,
  };

  return evaluatePayment(candidate, matcherInput);
}

export interface ProcessPaymentOutcome {
  status: 'settled' | 'duplicate';
  skipped: boolean;
  evaluation?: MatcherEvaluationResult;
}

/**
 * Checks whether an error is a Prisma unique constraint violation (P2002).
 */
export function isPrismaUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  return (error as { code?: string }).code === 'P2002';
}

async function advanceStreamCursor(
  streamName: string,
  pagingToken: string,
  client: Pick<typeof prisma, 'listenerState'>,
): Promise<void> {
  if (!pagingToken) {
    return;
  }
  await client.listenerState.upsert({
    where: { streamName },
    update: { lastCursor: pagingToken },
    create: { streamName, lastCursor: pagingToken },
  });
}

/**
 * Dispatches a payment confirmation email strictly outside the settlement DB transaction.
 * Any lookup or provider failure is caught and logged so settlement is never rolled back.
 */
async function dispatchSettlementEmailSafely(
  payment: NormalizedChainPayment,
  evaluation: MatcherEvaluationResult,
  client: typeof prisma,
  emailService?: Pick<EmailService, 'sendInvoicePaidNotification'>,
): Promise<void> {
  if (
    !evaluation.invoiceId ||
    (evaluation.newInvoiceStatus !== 'PAID' && evaluation.newInvoiceStatus !== 'OVERPAID')
  ) {
    return;
  }

  if (!client.invoice || typeof client.invoice.findUnique !== 'function') {
    return;
  }

  try {
    const invoice = await client.invoice.findUnique({
      where: { id: evaluation.invoiceId },
      select: {
        id: true,
        reference: true,
        amount: true,
        amountPaid: true,
        assetCode: true,
        paidDate: true,
        customer: { select: { name: true, email: true } },
        merchant: { select: { businessName: true, email: true } },
      },
    });

    const recipientEmail = invoice?.customer?.email ?? invoice?.merchant?.email;
    if (!invoice || !recipientEmail) {
      return;
    }

    const notifier = emailService ?? getEmailService();
    await notifier.sendInvoicePaidNotification({
      to: recipientEmail,
      invoiceId: invoice.id,
      reference: invoice.reference,
      merchantBusinessName: invoice.merchant?.businessName ?? 'StellarInvoice Merchant',
      customerName: invoice.customer?.name ?? null,
      amount: formatStellarAmount(invoice.amount.toString()),
      amountPaid: formatStellarAmount(
        (evaluation.newTotalPaid ?? invoice.amountPaid).toString(),
      ),
      assetCode: invoice.assetCode,
      status: evaluation.newInvoiceStatus,
      txHash: payment.txHash,
      paidAt: evaluation.paidDate ?? invoice.paidDate ?? payment.timestamp,
      network: envConfig.STELLAR_NETWORK,
    });
  } catch (error) {
    logger.error(
      {
        invoiceId: evaluation.invoiceId,
        txHash: payment.txHash,
        err: error instanceof Error ? error.message : String(error),
      },
      'Post-settlement payment confirmation email failed; settlement remains committed',
    );
  }
}

/**
 * Step 87 & 88: Atomically persists an incoming payment, updates the matched Invoice
 * (amountPaid, status, paidDate), and advances ListenerState.lastCursor inside
 * a single Prisma database transaction. Gracefully handles P2002 duplicate constraint
 * races without crashing the stream.
 */
export async function processIncomingPayment(
  payment: NormalizedChainPayment,
  streamName: string = DEFAULT_STREAM_NAME,
  client: typeof prisma = prisma,
  emailService?: Pick<EmailService, 'sendInvoicePaidNotification'>,
): Promise<ProcessPaymentOutcome> {
  // Fast pre-check before opening a transaction
  const alreadyProcessed = await isPaymentAlreadyProcessed(
    payment.txHash,
    payment.operationIndex,
    client,
  );
  if (alreadyProcessed) {
    await advanceStreamCursor(streamName, payment.pagingToken, client);
    return { status: 'duplicate', skipped: true };
  }

  let outcome: ProcessPaymentOutcome;
  try {
    outcome = await client.$transaction(async (tx) => {
      const evaluation = await evaluateIncomingPayment(payment, tx);

      await tx.payment.create({
        data: {
          invoiceId: evaluation.invoiceId ?? null,
          txHash: payment.txHash,
          operationIndex: payment.operationIndex,
          senderAddress: payment.senderAddress,
          amount: payment.amount,
          assetCode: payment.assetCode,
          assetIssuer: payment.assetIssuer ?? null,
          memoReceived: payment.memo ?? null,
          matchResult: evaluation.matchResult,
          ledger: BigInt(payment.ledger),
          timestamp: payment.timestamp,
        },
      });

      // Only mutate Invoice when matcher produced an updated total/status (e.g. skips CANCELLED)
      if (
        evaluation.invoiceId &&
        evaluation.newInvoiceStatus &&
        evaluation.newTotalPaid !== undefined
      ) {
        await tx.invoice.update({
          where: { id: evaluation.invoiceId },
          data: {
            amountPaid: evaluation.newTotalPaid,
            status: evaluation.newInvoiceStatus,
            ...(evaluation.paidDate ? { paidDate: evaluation.paidDate } : {}),
          },
        });
      }

      await advanceStreamCursor(streamName, payment.pagingToken, tx);

      logger.info(
        {
          txHash: payment.txHash,
          operationIndex: payment.operationIndex,
          matchResult: evaluation.matchResult,
          invoiceId: evaluation.invoiceId,
          newStatus: evaluation.newInvoiceStatus,
        },
        'Settled incoming Stellar payment atomically',
      );

      return { status: 'settled', skipped: false, evaluation };
    });
  } catch (error) {
    // Step 88: Gracefully swallow P2002 race condition without crashing listener stream
    if (isPrismaUniqueConstraintError(error)) {
      logger.warn(
        { txHash: payment.txHash, operationIndex: payment.operationIndex },
        'Duplicate payment insertion (P2002) caught safely; skipping',
      );
      await advanceStreamCursor(streamName, payment.pagingToken, client);
      return { status: 'duplicate', skipped: true };
    }
    throw error;
  }

  // Dispatch confirmation email strictly after the DB transaction has committed
  if (outcome.status === 'settled' && outcome.evaluation) {
    await dispatchSettlementEmailSafely(payment, outcome.evaluation, client, emailService);
  }

  return outcome;
}

export const DEFAULT_MAX_RECONNECT_DELAY_MS = 60_000;

/**
 * Step 89: Computes exponential backoff delay (in ms) capped at maxDelayMs.
 * Attempt 1 -> baseDelayMs, Attempt 2 -> 2 * baseDelayMs, Attempt 3 -> 4 * baseDelayMs, etc.
 */
export function computeBackoffDelay(
  attempt: number,
  baseDelayMs: number = envConfig.LISTENER_RECONNECT_DELAY_MS,
  maxDelayMs: number = DEFAULT_MAX_RECONNECT_DELAY_MS,
): number {
  const safeAttempt = Math.max(1, Math.trunc(attempt));
  return Math.min(baseDelayMs * Math.pow(2, safeAttempt - 1), maxDelayMs);
}

export type ListenerStreamStatus = 'stopped' | 'streaming' | 'reconnecting';

export interface ListenerHealthSnapshot {
  status: ListenerStreamStatus;
  streamName: string;
  accountAddress: string;
  activeCursor: string | null;
  reconnectAttempts: number;
  lastError: string | null;
}

export interface StellarPaymentListenerOptions {
  chainReader?: IChainReader;
  prismaClient?: typeof prisma;
  accountAddress?: string;
  streamName?: string;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

/**
 * Step 89: Persistent Stellar payment listener orchestrator with exponential
 * backoff reconnection on SSE stream disconnects.
 */
export class StellarPaymentListener {
  private readonly chainReader: IChainReader;
  private readonly client: typeof prisma;
  private readonly accountAddress: string;
  private readonly streamName: string;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;

  private unsubscribe: (() => void) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;
  private status: ListenerStreamStatus = 'stopped';
  private activeCursor: string | null = null;
  private reconnectAttempts = 0;
  private lastError: string | null = null;

  constructor(options: StellarPaymentListenerOptions = {}) {
    this.chainReader = options.chainReader ?? getChainReader();
    this.client = options.prismaClient ?? prisma;
    this.accountAddress = options.accountAddress ?? envConfig.PLATFORM_WALLET_PUBLIC_ADDRESS;
    this.streamName = options.streamName ?? DEFAULT_STREAM_NAME;
    this.baseReconnectDelayMs =
      options.baseReconnectDelayMs ?? envConfig.LISTENER_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs =
      options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      return;
    }
    this.isRunning = true;
    this.reconnectAttempts = 0;
    await this.connectStream();
  }

  private async connectStream(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    const savedCursor = await getLastCursor(this.streamName, this.client);
    if (savedCursor) {
      this.activeCursor = savedCursor;
    }

    this.status = 'streaming';
    logger.info(
      {
        streamName: this.streamName,
        accountAddress: this.accountAddress,
        cursor: this.activeCursor ?? 'now',
      },
      'Starting Stellar payment stream listener',
    );

    this.unsubscribe = this.chainReader.streamPayments(
      this.accountAddress,
      this.activeCursor ?? undefined,
      async (payment) => {
        await processIncomingPayment(payment, this.streamName, this.client);
        this.reconnectAttempts = 0;
        this.lastError = null;
        if (payment.pagingToken) {
          this.activeCursor = payment.pagingToken;
        }
      },
      (error) => {
        this.handleStreamDisconnect(error);
      },
    );
  }

  private handleStreamDisconnect(error: Error): void {
    if (!this.isRunning) {
      return;
    }

    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    // Avoid scheduling duplicate reconnect timers
    if (this.reconnectTimer) {
      return;
    }

    this.reconnectAttempts += 1;
    this.status = 'reconnecting';
    this.lastError = error.message;

    const delayMs = computeBackoffDelay(
      this.reconnectAttempts,
      this.baseReconnectDelayMs,
      this.maxReconnectDelayMs,
    );

    logger.warn(
      {
        streamName: this.streamName,
        attempt: this.reconnectAttempts,
        delayMs,
        error: error.message,
      },
      'Stellar payment stream disconnected; scheduling exponential backoff reconnect',
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectStream().catch((err: unknown) => {
        const reconnectErr = err instanceof Error ? err : new Error(String(err));
        this.handleStreamDisconnect(reconnectErr);
      });
    }, delayMs);
  }

  stop(): void {
    this.isRunning = false;
    this.status = 'stopped';

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    logger.info({ streamName: this.streamName }, 'Stellar payment listener stopped');
  }

  getStatus(): ListenerHealthSnapshot {
    return {
      status: this.status,
      streamName: this.streamName,
      accountAddress: this.accountAddress,
      activeCursor: this.activeCursor,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
    };
  }
}

export interface ListenerHealthReport {
  status: 'active' | 'idle' | 'degraded';
  streamName: string;
  driver: string;
  network: string;
  lastCursor: string | null;
  updatedAt: string | null;
  timestamp: string;
}

/**
 * Step 90: Queries ListenerState to report the active stream cursor and status
 * for GET /health/listener.
 */
export async function getListenerHealthStatus(
  streamName: string = DEFAULT_STREAM_NAME,
  client: Pick<typeof prisma, 'listenerState'> = prisma,
): Promise<ListenerHealthReport> {
  const nowIso = new Date().toISOString();
  try {
    const state = await client.listenerState.findUnique({
      where: { streamName },
      select: { lastCursor: true, updatedAt: true },
    });

    return {
      status: state ? 'active' : 'idle',
      streamName,
      driver: envConfig.CHAIN_READER_DRIVER,
      network: envConfig.STELLAR_NETWORK,
      lastCursor: state?.lastCursor ?? null,
      updatedAt: state?.updatedAt ? state.updatedAt.toISOString() : null,
      timestamp: nowIso,
    };
  } catch (err) {
    logger.warn({ err, streamName }, 'Failed to query ListenerState for health endpoint');
    return {
      status: 'degraded',
      streamName,
      driver: envConfig.CHAIN_READER_DRIVER,
      network: envConfig.STELLAR_NETWORK,
      lastCursor: null,
      updatedAt: null,
      timestamp: nowIso,
    };
  }
}
