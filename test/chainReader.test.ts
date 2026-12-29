/**
 * @file test/chainReader.test.ts
 * @summary Unit tests for HorizonChainReader, RpcChainReader, memo caching, and TOID operationIndex normalization.
 */

import { describe, it, expect, vi } from 'vitest';
import { Horizon } from '@stellar/stellar-sdk';
import {
  HorizonChainReader,
  RpcChainReader,
  createHorizonServer,
  extractOperationIndex,
  extractTransactionMemo,
  getChainReader,
  isSupportedPaymentOperation,
  normalizeHorizonPayment,
  resolveTransactionMemo,
  HorizonPaymentOperationLike,
} from '../src/stellar/chainReader/index.js';
import { TESTNET_USDC_ISSUER } from '../src/config/stellar.js';

const accountAddress = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const senderAddress = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

/**
 * Helper building a 64-bit Stellar TOID paging token:
 * (ledger << 32) | (txOrder << 12) | opOrder (1-based)
 */
function buildToid(ledger: number, txOrder: number, opOrder: number): string {
  const toid = (BigInt(ledger) << 32n) | (BigInt(txOrder) << 12n) | BigInt(opOrder);
  return toid.toString();
}

describe('Step 77 & 82: Horizon.Server Initialization & ChainReader Factory', () => {
  it('should initialize Horizon.Server via createHorizonServer', () => {
    const server = createHorizonServer('https://horizon-testnet.stellar.org');
    expect(server).toBeInstanceOf(Horizon.Server);
  });

  it('should resolve horizon and rpc drivers in getChainReader factory', () => {
    const horizonReader = getChainReader('horizon', 'https://horizon-testnet.stellar.org');
    expect(horizonReader).toBeInstanceOf(HorizonChainReader);
    expect(horizonReader.driver).toBe('horizon');

    const rpcReader = getChainReader('rpc', 'https://soroban-testnet.stellar.org');
    expect(rpcReader).toBeInstanceOf(RpcChainReader);
    expect(rpcReader.driver).toBe('rpc');

    expect(() => getChainReader('invalid-driver')).toThrow(/Unsupported CHAIN_READER_DRIVER/);
  });
});

describe('Step 78 & 83: Payment Normalization & Operation Index Extraction', () => {
  it('should extract 0-based operationIndex from Stellar TOID paging_token', () => {
    const op1: HorizonPaymentOperationLike = {
      type: 'payment',
      paging_token: buildToid(512345, 2, 1),
      transaction_hash: 'a'.repeat(64),
      created_at: '2026-12-08T12:00:00Z',
      from: senderAddress,
      to: accountAddress,
      amount: '10.0000000',
      asset_type: 'native',
    };
    const op2: HorizonPaymentOperationLike = {
      ...op1,
      paging_token: buildToid(512345, 2, 2),
    };
    const op3: HorizonPaymentOperationLike = {
      ...op1,
      paging_token: buildToid(512345, 2, 3),
    };

    expect(extractOperationIndex(op1)).toBe(0);
    expect(extractOperationIndex(op2)).toBe(1);
    expect(extractOperationIndex(op3)).toBe(2);
  });

  it('should normalize native XLM and non-native USDC payment operations', () => {
    const xlmOp: HorizonPaymentOperationLike = {
      type: 'payment',
      paging_token: buildToid(500000, 1, 1),
      transaction_hash: 'b'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-08T12:00:00Z',
      from: senderAddress,
      to: accountAddress,
      amount: '42.5',
      asset_type: 'native',
    };

    const normalizedXlm = normalizeHorizonPayment(xlmOp, {
      memo: 'INV-8F3K2A',
      memoType: 'text',
      ledger: '500000',
    });

    expect(normalizedXlm).toEqual({
      txHash: 'b'.repeat(64),
      operationIndex: 0,
      senderAddress,
      destinationAddress: accountAddress,
      amount: '42.5000000',
      assetCode: 'XLM',
      assetIssuer: null,
      memo: 'INV-8F3K2A',
      memoType: 'text',
      ledger: '500000',
      timestamp: new Date('2026-12-08T12:00:00Z'),
      pagingToken: xlmOp.paging_token,
    });

    const usdcPathOp: HorizonPaymentOperationLike = {
      type: 'path_payment_strict_receive',
      paging_token: buildToid(500001, 4, 2),
      transaction_hash: 'c'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-08T12:05:00Z',
      from: senderAddress,
      to: accountAddress,
      amount: '100.1234567',
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: TESTNET_USDC_ISSUER,
    };

    const normalizedUsdc = normalizeHorizonPayment(usdcPathOp, {
      memo: 'INV-USDC99',
      memoType: 'text',
    });

    expect(normalizedUsdc.operationIndex).toBe(1);
    expect(normalizedUsdc.assetCode).toBe('USDC');
    expect(normalizedUsdc.assetIssuer).toBe(TESTNET_USDC_ISSUER);
    expect(normalizedUsdc.amount).toBe('100.1234567');
    expect(normalizedUsdc.ledger).toBe('500001');
  });

  it('should filter out non-payment operations and failed transactions', () => {
    expect(
      isSupportedPaymentOperation({
        type: 'create_account',
        paging_token: '1',
        transaction_hash: 'a'.repeat(64),
        created_at: '2026-12-08T12:00:00Z',
        from: senderAddress,
        to: accountAddress,
        amount: '10',
        asset_type: 'native',
      }),
    ).toBe(false);

    expect(
      isSupportedPaymentOperation({
        type: 'payment',
        paging_token: '1',
        transaction_hash: 'a'.repeat(64),
        transaction_successful: false,
        created_at: '2026-12-08T12:00:00Z',
        from: senderAddress,
        to: accountAddress,
        amount: '10',
        asset_type: 'native',
      }),
    ).toBe(false);
  });
});

describe('Step 79 & 83: Transaction Memo Extraction & Multi-Operation Caching', () => {
  it('should normalize memo_type none to null memo', () => {
    expect(extractTransactionMemo({ memo_type: 'none', ledger_attr: 12345 })).toEqual({
      memo: null,
      memoType: 'none',
      ledger: '12345',
    });

    expect(
      extractTransactionMemo({ memo_type: 'text', memo: '  INV-998877  ', ledger_attr: 12346 }),
    ).toEqual({
      memo: 'INV-998877',
      memoType: 'text',
      ledger: '12346',
    });
  });

  it('should cache transaction memo lookups across multi-operation transactions', async () => {
    const sharedTxHash = 'd'.repeat(64);
    const txCallMock = vi.fn().mockResolvedValue({
      hash: sharedTxHash,
      memo: 'INV-MULTI1',
      memo_type: 'text',
      ledger_attr: 777001,
    });
    const mockServer = {
      transactions: () => ({
        transaction: () => ({ call: txCallMock }),
      }),
    } as unknown as Horizon.Server;

    const cache = new Map();
    const op1: HorizonPaymentOperationLike = {
      type: 'payment',
      paging_token: buildToid(777001, 1, 1),
      transaction_hash: sharedTxHash,
      created_at: '2026-12-08T12:00:00Z',
      from: senderAddress,
      to: accountAddress,
      amount: '25.0000000',
      asset_type: 'native',
    };
    const op2: HorizonPaymentOperationLike = {
      ...op1,
      paging_token: buildToid(777001, 1, 2),
      amount: '75.0000000',
    };

    const memo1 = await resolveTransactionMemo(op1, mockServer, cache);
    const memo2 = await resolveTransactionMemo(op2, mockServer, cache);

    expect(memo1.memo).toBe('INV-MULTI1');
    expect(memo2.memo).toBe('INV-MULTI1');
    // Only 1 network fetch for both operations sharing the same transaction_hash
    expect(txCallMock).toHaveBeenCalledTimes(1);
  });
});

describe('Step 80, 81 & 83: HorizonChainReader streamPayments & fetchRecentPayments', () => {
  it('should stream payments from cursor, normalize embedded memos, and unsubscribe cleanly', async () => {
    let capturedHandlers: {
      onmessage?: (rec: unknown) => Promise<void>;
      onerror?: (err: unknown) => void;
    } = {};
    const closeMock = vi.fn();
    const cursorSpy = vi.fn();

    const builder = {
      forAccount: vi.fn(() => builder),
      join: vi.fn(() => builder),
      cursor: vi.fn((c: string) => {
        cursorSpy(c);
        return builder;
      }),
      stream: vi.fn((handlers: typeof capturedHandlers) => {
        capturedHandlers = handlers;
        return closeMock;
      }),
    };

    const mockServer = {
      payments: () => builder,
    } as unknown as Horizon.Server;

    const reader = new HorizonChainReader(mockServer);
    const received: unknown[] = [];
    const errors: Error[] = [];

    const unsubscribe = reader.streamPayments(
      accountAddress,
      '123456',
      async (payment) => {
        received.push(payment);
      },
      (err) => {
        errors.push(err);
      },
    );

    expect(cursorSpy).toHaveBeenCalledWith('123456');

    // Emit a non-payment operation (should be ignored)
    await capturedHandlers.onmessage?.({
      type: 'create_account',
      paging_token: buildToid(100, 1, 1),
      transaction_hash: 'e'.repeat(64),
      created_at: '2026-12-08T12:00:00Z',
    });
    expect(received).toHaveLength(0);

    // Emit a valid joined payment operation
    await capturedHandlers.onmessage?.({
      type: 'payment',
      paging_token: buildToid(100, 2, 2),
      transaction_hash: 'f'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-08T12:01:00Z',
      from: senderAddress,
      to: accountAddress,
      amount: '55.0000000',
      asset_type: 'native',
      transaction_attr: {
        memo_type: 'text',
        memo: 'INV-STREAM',
        ledger_attr: 100,
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      txHash: 'f'.repeat(64),
      operationIndex: 1,
      amount: '55.0000000',
      assetCode: 'XLM',
      memo: 'INV-STREAM',
      ledger: '100',
    });

    // Forward stream error
    capturedHandlers.onerror?.(new Error('SSE disconnect'));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('SSE disconnect');

    unsubscribe();
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it('should fetch recent historical payments via fetchRecentPayments', async () => {
    const limitSpy = vi.fn();
    const orderSpy = vi.fn();

    const builder = {
      forAccount: vi.fn(() => builder),
      join: vi.fn(() => builder),
      order: vi.fn((o: string) => {
        orderSpy(o);
        return builder;
      }),
      limit: vi.fn((l: number) => {
        limitSpy(l);
        return builder;
      }),
      call: vi.fn().mockResolvedValue({
        records: [
          {
            type: 'payment',
            paging_token: buildToid(200, 1, 1),
            transaction_hash: '1'.repeat(64),
            transaction_successful: true,
            created_at: '2026-12-08T12:10:00Z',
            from: senderAddress,
            to: accountAddress,
            amount: '12.0000000',
            asset_type: 'credit_alphanum4',
            asset_code: 'USDC',
            asset_issuer: TESTNET_USDC_ISSUER,
            transaction_attr: {
              memo_type: 'text',
              memo: 'INV-HIST01',
              ledger_attr: 200,
            },
          },
          {
            type: 'manage_data',
            paging_token: buildToid(200, 2, 1),
            transaction_hash: '2'.repeat(64),
            created_at: '2026-12-08T12:11:00Z',
          },
        ],
      }),
    };

    const mockServer = {
      payments: () => builder,
    } as unknown as Horizon.Server;

    const reader = new HorizonChainReader(mockServer);
    const payments = await reader.fetchRecentPayments(accountAddress, 25);

    expect(orderSpy).toHaveBeenCalledWith('desc');
    expect(limitSpy).toHaveBeenCalledWith(25);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      txHash: '1'.repeat(64),
      operationIndex: 0,
      assetCode: 'USDC',
      assetIssuer: TESTNET_USDC_ISSUER,
      memo: 'INV-HIST01',
    });
  });
});

describe('Issue #14: Stellar Path Payments (Strict Receive & Strict Send)', () => {
  const eurcIssuer = 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2';

  it('normalizes path_payment_strict_receive using dest_asset_* and dest_amount with native XLM source metadata', () => {
    const strictReceiveOp: HorizonPaymentOperationLike = {
      type: 'path_payment_strict_receive',
      paging_token: buildToid(610000, 3, 2),
      transaction_hash: '7'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-28T01:00:00Z',
      from: senderAddress,
      to: accountAddress,
      dest_asset_type: 'credit_alphanum4',
      dest_asset_code: 'usdc',
      dest_asset_issuer: TESTNET_USDC_ISSUER,
      dest_amount: '150.25',
      source_asset_type: 'native',
      source_amount: '1245.5',
      source_max: '1300',
      path: [
        {
          asset_type: 'credit_alphanum4',
          asset_code: 'EURC',
          asset_issuer: eurcIssuer,
        },
      ],
    };

    expect(isSupportedPaymentOperation(strictReceiveOp)).toBe(true);

    const normalized = normalizeHorizonPayment(strictReceiveOp, {
      memo: 'INV-PATH01',
      memoType: 'text',
      ledger: '610000',
    });

    expect(normalized.amount).toBe('150.2500000');
    expect(normalized.assetCode).toBe('USDC');
    expect(normalized.assetIssuer).toBe(TESTNET_USDC_ISSUER);
    expect(normalized.operationIndex).toBe(1);
    expect(normalized.sourceAssetCode).toBe('XLM');
    expect(normalized.sourceAssetIssuer).toBeNull();
    expect(normalized.sourceAmount).toBe('1245.5000000');
    expect(normalized.pathPayment).toEqual({
      operationType: 'path_payment_strict_receive',
      sourceAssetCode: 'XLM',
      sourceAssetIssuer: null,
      sourceAmount: '1245.5000000',
      sourceMax: '1300.0000000',
      path: [
        {
          assetCode: 'EURC',
          assetIssuer: eurcIssuer,
        },
      ],
    });
  });

  it('normalizes path_payment_strict_send using Horizon asset_*/amount fields and credit source asset', () => {
    const strictSendOp: HorizonPaymentOperationLike = {
      type: 'path_payment_strict_send',
      paging_token: buildToid(610001, 2, 1),
      transaction_hash: '8'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-28T01:05:00Z',
      from: senderAddress,
      to: accountAddress,
      amount: '99.9500000',
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: TESTNET_USDC_ISSUER,
      source_asset_type: 'credit_alphanum4',
      source_asset_code: 'eurc',
      source_asset_issuer: eurcIssuer,
      source_amount: '92.1',
      destination_min: '95.0',
      path: [{ asset_type: 'native' }],
    };

    expect(isSupportedPaymentOperation(strictSendOp)).toBe(true);

    const normalized = normalizeHorizonPayment(strictSendOp, {
      memo: 'INV-PATH02',
      memoType: 'text',
      ledger: '610001',
    });

    expect(normalized.amount).toBe('99.9500000');
    expect(normalized.assetCode).toBe('USDC');
    expect(normalized.assetIssuer).toBe(TESTNET_USDC_ISSUER);
    expect(normalized.sourceAssetCode).toBe('EURC');
    expect(normalized.sourceAssetIssuer).toBe(eurcIssuer);
    expect(normalized.sourceAmount).toBe('92.1000000');
    expect(normalized.pathPayment).toEqual({
      operationType: 'path_payment_strict_send',
      sourceAssetCode: 'EURC',
      sourceAssetIssuer: eurcIssuer,
      sourceAmount: '92.1000000',
      destinationMin: '95.0000000',
      path: [{ assetCode: 'XLM', assetIssuer: null }],
    });
  });

  it('normalizes path payment settling into native XLM from a non-native source asset', () => {
    const nativeDestPathOp: HorizonPaymentOperationLike = {
      type: 'path_payment_strict_receive',
      paging_token: buildToid(610002, 1, 1),
      transaction_hash: '9'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-28T01:10:00Z',
      from: senderAddress,
      to: accountAddress,
      dest_asset_type: 'native',
      dest_amount: '250',
      source_asset_type: 'credit_alphanum4',
      source_asset_code: 'USDC',
      source_asset_issuer: TESTNET_USDC_ISSUER,
      source_amount: '30.5',
    };

    const normalized = normalizeHorizonPayment(nativeDestPathOp, {
      memo: 'INV-XLM01',
      memoType: 'text',
    });

    expect(normalized.assetCode).toBe('XLM');
    expect(normalized.assetIssuer).toBeNull();
    expect(normalized.amount).toBe('250.0000000');
    expect(normalized.sourceAssetCode).toBe('USDC');
    expect(normalized.sourceAssetIssuer).toBe(TESTNET_USDC_ISSUER);
    expect(normalized.sourceAmount).toBe('30.5000000');
  });

  it('rejects malformed path payments missing destination amount or non-native asset code', () => {
    expect(
      isSupportedPaymentOperation({
        type: 'path_payment_strict_receive',
        paging_token: buildToid(610003, 1, 1),
        transaction_hash: 'a'.repeat(64),
        transaction_successful: true,
        created_at: '2026-12-28T01:12:00Z',
        from: senderAddress,
        to: accountAddress,
        dest_asset_type: 'native',
      }),
    ).toBe(false);

    expect(
      isSupportedPaymentOperation({
        type: 'path_payment_strict_send',
        paging_token: buildToid(610003, 1, 2),
        transaction_hash: 'a'.repeat(64),
        transaction_successful: true,
        created_at: '2026-12-28T01:12:00Z',
        from: senderAddress,
        to: accountAddress,
        dest_asset_type: 'credit_alphanum4',
        dest_amount: '10.0000000',
      }),
    ).toBe(false);
  });

  it('streams path_payment_strict_receive and path_payment_strict_send through HorizonChainReader', async () => {
    let capturedHandlers: {
      onmessage?: (rec: unknown) => Promise<void>;
      onerror?: (err: unknown) => void;
    } = {};

    const builder = {
      forAccount: vi.fn(() => builder),
      join: vi.fn(() => builder),
      cursor: vi.fn(() => builder),
      stream: vi.fn((handlers: typeof capturedHandlers) => {
        capturedHandlers = handlers;
        return vi.fn();
      }),
    };

    const reader = new HorizonChainReader({
      payments: () => builder,
    } as unknown as Horizon.Server);

    const received: unknown[] = [];
    reader.streamPayments(
      accountAddress,
      undefined,
      async (p) => {
        received.push(p);
      },
      () => {},
    );

    await capturedHandlers.onmessage?.({
      type: 'path_payment_strict_receive',
      paging_token: buildToid(610010, 1, 1),
      transaction_hash: 'c'.repeat(64),
      transaction_successful: true,
      created_at: '2026-12-28T01:15:00Z',
      from: senderAddress,
      to: accountAddress,
      dest_asset_type: 'credit_alphanum4',
      dest_asset_code: 'USDC',
      dest_asset_issuer: TESTNET_USDC_ISSUER,
      dest_amount: '75.0000000',
      source_asset_type: 'native',
      source_amount: '612.3456789',
      transaction_attr: {
        memo_type: 'text',
        memo: 'INV-PATHSTREAM',
        ledger_attr: 610010,
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      txHash: 'c'.repeat(64),
      amount: '75.0000000',
      assetCode: 'USDC',
      assetIssuer: TESTNET_USDC_ISSUER,
      memo: 'INV-PATHSTREAM',
      sourceAssetCode: 'XLM',
      sourceAssetIssuer: null,
      sourceAmount: '612.3456789',
      pathPayment: {
        operationType: 'path_payment_strict_receive',
        sourceAssetCode: 'XLM',
        sourceAssetIssuer: null,
        sourceAmount: '612.3456789',
      },
    });
  });
});
