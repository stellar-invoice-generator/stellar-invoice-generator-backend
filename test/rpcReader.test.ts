/**
 * @file test/rpcReader.test.ts
 * @summary Unit tests for RpcChainReader, Soroban SAC transfer event decoding,
 *          transaction memo extraction/caching, stream polling, and fetchRecentPayments.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  Account,
  Address,
  Asset,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import {
  RpcChainReader,
  RpcEventLike,
  buildDefaultKnownSacAssets,
  buildSacTransferFilters,
  createRpcServer,
  decodeSacTransferValue,
  extractMemoFromEnvelope,
  extractRpcEventIndex,
  getChainReader,
  normalizeSacTransferEvent,
  parseSacAssetString,
} from '../src/stellar/chainReader/index.js';
import { TESTNET_USDC_ISSUER } from '../src/config/stellar.js';
import { deriveMuxedAddress } from '../src/utils/muxedAccount.util.js';

const merchantAddress = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const senderAddress = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const otherAddress = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';

const xlmSacContractId = Asset.native().contractId(Networks.TESTNET);
const usdcSacContractId = new Asset('USDC', TESTNET_USDC_ISSUER).contractId(Networks.TESTNET);

function buildSacTransferEvent(overrides: {
  id?: string;
  ledger?: number;
  ledgerClosedAt?: string;
  txHash?: string;
  from?: string;
  to?: string;
  amountStroops?: bigint;
  assetName?: string | null;
  contractId?: string;
  inSuccessfulContractCall?: boolean;
  type?: rpc.Api.EventType;
  eventSymbol?: string;
  muxedId?: bigint;
}): RpcEventLike {
  const from = overrides.from ?? senderAddress;
  const to = overrides.to ?? merchantAddress;
  const topic: xdr.ScVal[] = [
    xdr.ScVal.scvSymbol(overrides.eventSymbol ?? 'transfer'),
    Address.fromString(from).toScVal(),
    Address.fromString(to).toScVal(),
  ];

  if (overrides.assetName !== null) {
    topic.push(
      xdr.ScVal.scvString(
        overrides.assetName ?? `USDC:${TESTNET_USDC_ISSUER}`,
      ),
    );
  }

  const amountStroops = overrides.amountStroops ?? 125_5000000n;
  const value =
    overrides.muxedId !== undefined
      ? nativeToScVal({
          amount: amountStroops,
          to_muxed_id: overrides.muxedId,
        })
      : nativeToScVal(amountStroops, { type: 'i128' });

  const id = overrides.id ?? '0002147483648004096-0000000000';
  return {
    id,
    pagingToken: id,
    type: overrides.type ?? 'contract',
    ledger: overrides.ledger ?? 500000,
    ledgerClosedAt: overrides.ledgerClosedAt ?? '2026-12-30T10:00:00Z',
    inSuccessfulContractCall: overrides.inSuccessfulContractCall ?? true,
    txHash: overrides.txHash ?? 'a'.repeat(64),
    contractId: overrides.contractId ?? usdcSacContractId,
    topic,
    value,
  };
}

function buildEnvelopeWithMemo(memo?: Memo): xdr.TransactionEnvelope {
  const source = new Account(senderAddress, '100');
  const builder = new TransactionBuilder(source, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: merchantAddress,
        asset: Asset.native(),
        amount: '10',
      }),
    )
    .setTimeout(30);

  if (memo) {
    builder.addMemo(memo);
  }

  return builder.build().toEnvelope();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Issue #16: RpcChainReader Initialization & Factory Wiring', () => {
  it('should create an rpc.Server client and wire CHAIN_READER_DRIVER=rpc via getChainReader', () => {
    const server = createRpcServer('https://soroban-testnet.stellar.org');
    expect(server).toBeInstanceOf(rpc.Server);

    const reader = getChainReader('rpc', 'https://soroban-testnet.stellar.org', {
      pollIntervalMs: 2500,
      lookbackLedgers: 500,
    });
    expect(reader).toBeInstanceOf(RpcChainReader);
    expect(reader.driver).toBe('rpc');
  });

  it('should build SAC transfer topic filters targeting the merchant address', () => {
    const filters = buildSacTransferFilters(merchantAddress, [usdcSacContractId]);
    expect(filters).toHaveLength(1);
    expect(filters[0].type).toBe('contract');
    expect(filters[0].contractIds).toEqual([usdcSacContractId]);

    const expectedTransferTopic = xdr.ScVal.scvSymbol('transfer').toXDR('base64');
    const expectedToTopic = Address.fromString(merchantAddress).toScVal().toXDR('base64');
    expect(filters[0].topics).toEqual([
      [expectedTransferTopic, '*', expectedToTopic, '*'],
      [expectedTransferTopic, '*', expectedToTopic],
    ]);
  });
});

describe('Issue #16: SAC Asset, Amount, Event Index & Memo Decoding', () => {
  it('should parse CAP-0046-06 SAC asset strings for native XLM and issued assets', () => {
    expect(parseSacAssetString('native')).toEqual({
      assetCode: 'XLM',
      assetIssuer: null,
    });
    expect(parseSacAssetString(`USDC:${TESTNET_USDC_ISSUER}`)).toEqual({
      assetCode: 'USDC',
      assetIssuer: TESTNET_USDC_ISSUER,
    });
    expect(parseSacAssetString('USDC:INVALID_ISSUER')).toBeNull();
    expect(parseSacAssetString('')).toBeNull();
  });

  it('should decode standard i128 and CAP-0067 muxed map SAC transfer values', () => {
    const plain = decodeSacTransferValue(nativeToScVal(42_1234567n, { type: 'i128' }));
    expect(plain).toEqual({
      amountStroops: 42_1234567n,
      amountFormatted: '42.1234567',
      destinationMuxedId: null,
    });

    const muxed = decodeSacTransferValue(
      nativeToScVal({
        amount: 10_0000000n,
        to_muxed_id: 987654321n,
      }),
    );
    expect(muxed).toEqual({
      amountStroops: 10_0000000n,
      amountFormatted: '10.0000000',
      destinationMuxedId: '987654321',
    });

    // Zero or negative amounts must be rejected
    expect(decodeSacTransferValue(nativeToScVal(0n, { type: 'i128' }))).toBeNull();
    expect(decodeSacTransferValue(nativeToScVal(-5n, { type: 'i128' }))).toBeNull();
  });

  it('should extract deterministic operationIndex from Soroban event IDs', () => {
    expect(
      extractRpcEventIndex({ id: '0002147483648004096-0000000000' }),
    ).toBe(0);
    expect(
      extractRpcEventIndex({ id: '0002147483648004096-0000000003' }),
    ).toBe(3);
  });

  it('should extract text, id, and none memos from Stellar TransactionEnvelope XDR', () => {
    const textEnv = buildEnvelopeWithMemo(Memo.text('INV-SOROBAN1'));
    expect(extractMemoFromEnvelope(textEnv)).toEqual({
      memo: 'INV-SOROBAN1',
      memoType: 'text',
    });

    const idEnv = buildEnvelopeWithMemo(Memo.id('123456789'));
    expect(extractMemoFromEnvelope(idEnv)).toEqual({
      memo: '123456789',
      memoType: 'id',
    });

    const noneEnv = buildEnvelopeWithMemo();
    expect(extractMemoFromEnvelope(noneEnv)).toEqual({
      memo: null,
      memoType: 'none',
    });
  });
});

describe('Issue #16: normalizeSacTransferEvent', () => {
  it('should normalize a 4-topic USDC SAC transfer event', () => {
    const event = buildSacTransferEvent({
      id: '0002147483648004096-0000000002',
      ledger: 512000,
      txHash: 'b'.repeat(64),
      amountStroops: 250_0000000n,
      assetName: `USDC:${TESTNET_USDC_ISSUER}`,
    });

    const payment = normalizeSacTransferEvent(event, {
      expectedDestination: merchantAddress,
      memoInfo: { memo: 'INV-USDC01', memoType: 'text' },
    });

    expect(payment).toEqual({
      txHash: 'b'.repeat(64),
      operationIndex: 2,
      senderAddress,
      destinationAddress: merchantAddress,
      amount: '250.0000000',
      assetCode: 'USDC',
      assetIssuer: TESTNET_USDC_ISSUER,
      memo: 'INV-USDC01',
      memoType: 'text',
      ledger: '512000',
      timestamp: new Date('2026-12-30T10:00:00Z'),
      pagingToken: '0002147483648004096-0000000002',
    });
  });

  it('should normalize a 3-topic native XLM SAC transfer via knownContractAssets fallback', () => {
    const event = buildSacTransferEvent({
      txHash: 'c'.repeat(64),
      amountStroops: 15_5000000n,
      assetName: null,
      contractId: xlmSacContractId,
    });

    const knownContractAssets = buildDefaultKnownSacAssets(Networks.TESTNET);
    const payment = normalizeSacTransferEvent(event, {
      expectedDestination: merchantAddress,
      knownContractAssets,
    });

    expect(payment).toMatchObject({
      txHash: 'c'.repeat(64),
      assetCode: 'XLM',
      assetIssuer: null,
      amount: '15.5000000',
      destinationAddress: merchantAddress,
    });
  });

  it('should derive destinationMuxedAddress for CAP-0067 muxed SAC transfers', () => {
    const event = buildSacTransferEvent({
      txHash: 'd'.repeat(64),
      amountStroops: 50_0000000n,
      muxedId: 424242n,
    });

    const payment = normalizeSacTransferEvent(event, {
      expectedDestination: merchantAddress,
    });

    expect(payment).toMatchObject({
      txHash: 'd'.repeat(64),
      amount: '50.0000000',
      destinationMuxedId: '424242',
      destinationMuxedAddress: deriveMuxedAddress(merchantAddress, '424242'),
    });
  });

  it('should filter out failed contract calls, non-transfer events, and unrelated recipients', () => {
    expect(
      normalizeSacTransferEvent(
        buildSacTransferEvent({ inSuccessfulContractCall: false }),
        { expectedDestination: merchantAddress },
      ),
    ).toBeNull();

    expect(
      normalizeSacTransferEvent(
        buildSacTransferEvent({ eventSymbol: 'mint' }),
        { expectedDestination: merchantAddress },
      ),
    ).toBeNull();

    expect(
      normalizeSacTransferEvent(
        buildSacTransferEvent({ to: otherAddress }),
        { expectedDestination: merchantAddress },
      ),
    ).toBeNull();
  });
});

describe('Issue #16: RpcChainReader fetchRecentPayments & streamPayments', () => {
  it('should fetch recent SAC payments, cache transaction memo lookups, and sort descending', async () => {
    const sharedTxHash = 'e'.repeat(64);
    const envelope = buildEnvelopeWithMemo(Memo.text('INV-RPC-BATCH'));

    const getLatestLedger = vi.fn().mockResolvedValue({ sequence: 600000 });
    const getEvents = vi.fn().mockResolvedValue({
      latestLedger: 600000,
      events: [
        buildSacTransferEvent({
          id: '0002576980377604096-0000000000',
          ledger: 599900,
          txHash: sharedTxHash,
          amountStroops: 10_0000000n,
        }),
        buildSacTransferEvent({
          id: '0002576980377604096-0000000001',
          ledger: 599900,
          txHash: sharedTxHash,
          amountStroops: 20_0000000n,
        }),
        buildSacTransferEvent({
          id: '0002576984672571392-0000000000',
          ledger: 599950,
          txHash: 'f'.repeat(64),
          amountStroops: 75_0000000n,
          assetName: 'native',
          contractId: xlmSacContractId,
        }),
      ],
    });
    const getTransaction = vi.fn().mockImplementation(async (hash: string) => ({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      envelopeXdr: hash === sharedTxHash ? envelope : buildEnvelopeWithMemo(Memo.text('INV-XLM99')),
    }));

    const mockServer = {
      getLatestLedger,
      getEvents,
      getTransaction,
    } as unknown as rpc.Server;

    const reader = new RpcChainReader(mockServer, {
      lookbackLedgers: 200,
      networkPassphrase: Networks.TESTNET,
    });

    const payments = await reader.fetchRecentPayments(merchantAddress, 10);

    expect(getLatestLedger).toHaveBeenCalledTimes(1);
    expect(getEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        startLedger: 599800,
      }),
    );
    // Only 2 getTransaction calls for 3 events because 2 events share sharedTxHash
    expect(getTransaction).toHaveBeenCalledTimes(2);
    expect(payments).toHaveLength(3);
    // Sorted descending by ledger then operationIndex
    expect(payments[0]).toMatchObject({
      ledger: '599950',
      assetCode: 'XLM',
      amount: '75.0000000',
      memo: 'INV-XLM99',
    });
    expect(payments[1]).toMatchObject({
      ledger: '599900',
      operationIndex: 1,
      amount: '20.0000000',
      memo: 'INV-RPC-BATCH',
    });
    expect(payments[2]).toMatchObject({
      ledger: '599900',
      operationIndex: 0,
      amount: '10.0000000',
      memo: 'INV-RPC-BATCH',
    });
  });

  it('should stream SAC events via polling, advance cursor, deduplicate, forward errors, and unsubscribe', async () => {
    vi.useFakeTimers();

    const event1 = buildSacTransferEvent({
      id: '0002576980377604096-0000000000',
      ledger: 600001,
      txHash: '1'.repeat(64),
      amountStroops: 30_0000000n,
    });
    const event2 = buildSacTransferEvent({
      id: '0002576984672571392-0000000000',
      ledger: 600002,
      txHash: '2'.repeat(64),
      amountStroops: 45_0000000n,
    });

    const getEvents = vi
      .fn()
      .mockResolvedValueOnce({ latestLedger: 600001, events: [event1] })
      .mockResolvedValueOnce({ latestLedger: 600002, events: [event1, event2] })
      .mockRejectedValueOnce(new Error('RPC temporary outage'));

    const mockServer = {
      getLatestLedger: vi.fn().mockResolvedValue({ sequence: 600001 }),
      getEvents,
      getTransaction: vi.fn().mockResolvedValue({
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      }),
    } as unknown as rpc.Server;

    const reader = new RpcChainReader(mockServer, {
      pollIntervalMs: 1000,
      networkPassphrase: Networks.TESTNET,
    });

    const received: Array<{ txHash: string; amount: string }> = [];
    const errors: Error[] = [];

    const unsubscribe = reader.streamPayments(
      merchantAddress,
      '600000',
      async (payment) => {
        received.push({ txHash: payment.txHash, amount: payment.amount });
      },
      (err) => {
        errors.push(err);
      },
    );

    // Flush initial poll
    await vi.advanceTimersByTimeAsync(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ txHash: '1'.repeat(64), amount: '30.0000000' });

    // Second poll advances cursor and deduplicates event1
    await vi.advanceTimersByTimeAsync(1000);
    expect(getEvents).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cursor: event1.id,
      }),
    );
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ txHash: '2'.repeat(64), amount: '45.0000000' });

    // Third poll surfaces RPC error to onError
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('RPC temporary outage');

    // Unsubscribe halts further polls
    unsubscribe();
    await vi.advanceTimersByTimeAsync(5000);
    expect(getEvents).toHaveBeenCalledTimes(3);
  });
});
