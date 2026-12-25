/**
 * @file test/muxedAccount.test.ts
 * @summary Unit and integration tests for SEP-0023 Stellar Muxed Account routing,
 *   SEP-7 muxed payment URIs, Horizon to_muxed_id extraction, and muxed-first payment matching.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  MIN_MUXED_ID,
  MAX_MUXED_ID,
  MUXED_ADDRESS_LENGTH,
  normalizeMuxedId,
  isValidMuxedId,
  isValidMuxedAddress,
  assertValidMuxedAddress,
  deriveMuxedAddress,
  decodeMuxedAddress,
  deriveMuxedIdFromReference,
} from '../src/utils/muxedAccount.util.js';
import {
  buildPaymentUri,
  buildNativePaymentUri,
  buildAssetPaymentUri,
  buildUsdcPaymentUri,
  parsePaymentUri,
} from '../src/stellar/paymentUri/paymentUri.service.js';
import {
  extractDestinationMuxedInfo,
  normalizeHorizonPayment,
  HorizonPaymentOperationLike,
} from '../src/stellar/chainReader/horizonReader.js';
import { evaluatePayment } from '../src/stellar/matcher/matcher.service.js';
import {
  MatcherInvoiceCandidate,
  MatcherPaymentInput,
} from '../src/stellar/matcher/matcher.types.js';
import { evaluateIncomingPayment } from '../src/stellar/listener/listener.service.js';
import { NormalizedChainPayment } from '../src/stellar/chainReader/chainReader.interface.js';
import { prisma } from '../src/config/prisma.js';

// Official SEP-0023 StrKey test vectors
// Base ed25519 public key: GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ
const SEP23_BASE_G = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const SEP23_VECTORS = [
  {
    label: 'ID 0 (minimum uint64)',
    id: '0',
    muxedAddress: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ',
  },
  {
    label: 'ID 420',
    id: '420',
    muxedAddress: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAABUTGI4',
  },
  {
    label: 'ID 9223372036854775808 (2^63)',
    id: '9223372036854775808',
    muxedAddress: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK',
  },
  {
    label: 'ID 18446744073709551615 (2^64 - 1, uint64 max)',
    id: '18446744073709551615',
    muxedAddress: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJV7777777777775ZO4',
  },
] as const;

const SAMPLE_SECRET_SEED = 'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const SAMPLE_SENDER_G = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const SAMPLE_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

describe('SEP-0023 Muxed Account Utilities (muxedAccount.util.ts)', () => {
  it.each(SEP23_VECTORS)(
    'should derive and decode official SEP-0023 test vector: $label',
    ({ id, muxedAddress }) => {
      const derived = deriveMuxedAddress(SEP23_BASE_G, id);
      expect(derived).toBe(muxedAddress);
      expect(derived).toHaveLength(MUXED_ADDRESS_LENGTH);
      expect(isValidMuxedAddress(derived)).toBe(true);

      const decoded = decodeMuxedAddress(muxedAddress);
      expect(decoded).toEqual({
        baseAddress: SEP23_BASE_G,
        muxedId: id,
        muxedAddress,
      });
    },
  );

  it('should accept number, bigint, and canonical string muxed IDs', () => {
    expect(deriveMuxedAddress(SEP23_BASE_G, 0)).toBe(SEP23_VECTORS[0].muxedAddress);
    expect(deriveMuxedAddress(SEP23_BASE_G, 0n)).toBe(SEP23_VECTORS[0].muxedAddress);
    expect(deriveMuxedAddress(SEP23_BASE_G, 420)).toBe(SEP23_VECTORS[1].muxedAddress);
    expect(deriveMuxedAddress(SEP23_BASE_G, '000420')).toBe(SEP23_VECTORS[1].muxedAddress);
    expect(deriveMuxedAddress(SEP23_BASE_G, 9223372036854775808n)).toBe(
      SEP23_VECTORS[2].muxedAddress,
    );
    expect(deriveMuxedAddress(SEP23_BASE_G, MAX_MUXED_ID)).toBe(SEP23_VECTORS[3].muxedAddress);
    expect(MIN_MUXED_ID).toBe(0n);
  });

  it('should reject invalid SEP-0023 muxed addresses (bad checksum, padding bits, wrong prefix)', () => {
    const invalidAddresses = [
      // Corrupted checksum
      'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUR',
      // Non-zero unused trailing padding bits
      'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUO',
      // Standard G... public key (not M...)
      SEP23_BASE_G,
      // Secret seed S...
      SAMPLE_SECRET_SEED,
      // Truncated / empty / non-string
      SEP23_VECTORS[0].muxedAddress.slice(0, 68),
      '',
      null,
      undefined,
      12345,
    ];

    for (const candidate of invalidAddresses) {
      expect(isValidMuxedAddress(candidate)).toBe(false);
    }

    expect(() => assertValidMuxedAddress(SAMPLE_SECRET_SEED)).toThrow(/Security violation/i);
    expect(() => decodeMuxedAddress(SEP23_BASE_G)).toThrow(/Invalid Muxed address/i);
  });

  it('should reject out-of-range, negative, non-integer, or unsafe JS number muxed IDs', () => {
    expect(isValidMuxedId('0')).toBe(true);
    expect(isValidMuxedId(MAX_MUXED_ID)).toBe(true);

    const invalidIds: unknown[] = [
      -1,
      -1n,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_MUXED_ID + 1n,
      '18446744073709551616',
      '-42',
      '12.34',
      'abc',
      '',
      '   ',
      null,
      undefined,
    ];

    for (const badId of invalidIds) {
      expect(isValidMuxedId(badId)).toBe(false);
    }

    expect(() => normalizeMuxedId(MAX_MUXED_ID + 1n)).toThrow(/out of range/i);
    expect(() => normalizeMuxedId(Number.MAX_SAFE_INTEGER + 1)).toThrow(/Unsafe JavaScript number/i);
  });

  it('should deterministically derive 64-bit muxed IDs from invoice references', () => {
    const id1 = deriveMuxedIdFromReference('INV-8F3K2A');
    const id2 = deriveMuxedIdFromReference('  inv-8f3k2a  ');
    const id3 = deriveMuxedIdFromReference('INV-9G4L3B');

    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(isValidMuxedId(id1)).toBe(true);
    expect(() => deriveMuxedIdFromReference('   ')).toThrow(/empty invoice reference/i);
  });
});

describe('SEP-7 Payment URI Muxed Destination Support (paymentUri.service.ts)', () => {
  it('should derive an M... destination when muxedId is provided with a G... address', () => {
    const uri = buildNativePaymentUri({
      destination: SEP23_BASE_G,
      amount: '42.5',
      muxedId: '420',
    });

    expect(uri).toBe(
      `web+stellar:pay?destination=${SEP23_VECTORS[1].muxedAddress}&amount=42.5000000`,
    );

    const parsed = parsePaymentUri(uri);
    expect(parsed.destination).toBe(SEP23_VECTORS[1].muxedAddress);
    expect(parsed.baseDestination).toBe(SEP23_BASE_G);
    expect(parsed.muxedId).toBe('420');
    expect(parsed.memo).toBeUndefined();
  });

  it('should support muxedId for non-native assets and official USDC URIs with optional customer memo', () => {
    const assetUri = buildAssetPaymentUri({
      destination: SEP23_BASE_G,
      amount: '150',
      assetCode: 'EURC',
      assetIssuer: SAMPLE_USDC_ISSUER,
      muxedId: 9223372036854775808n,
      memo: 'Thanks!',
    });

    const parsedAsset = parsePaymentUri(assetUri);
    expect(parsedAsset.destination).toBe(SEP23_VECTORS[2].muxedAddress);
    expect(parsedAsset.baseDestination).toBe(SEP23_BASE_G);
    expect(parsedAsset.muxedId).toBe('9223372036854775808');
    expect(parsedAsset.assetCode).toBe('EURC');
    expect(parsedAsset.memo).toBe('Thanks!');

    const usdcUri = buildUsdcPaymentUri({
      destination: SEP23_BASE_G,
      amount: '25.00',
      muxedId: 0,
      network: 'TESTNET',
    });
    const parsedUsdc = parsePaymentUri(usdcUri);
    expect(parsedUsdc.destination).toBe(SEP23_VECTORS[0].muxedAddress);
    expect(parsedUsdc.assetCode).toBe('USDC');
  });

  it('should accept a pre-encoded M... destination directly and reject ambiguous M... + muxedId', () => {
    const uri = buildPaymentUri({
      destination: SEP23_VECTORS[3].muxedAddress,
      amount: '10',
    });
    const parsed = parsePaymentUri(uri);
    expect(parsed.destination).toBe(SEP23_VECTORS[3].muxedAddress);
    expect(parsed.baseDestination).toBe(SEP23_BASE_G);
    expect(parsed.muxedId).toBe('18446744073709551615');

    expect(() =>
      buildPaymentUri({
        destination: SEP23_VECTORS[0].muxedAddress,
        amount: '10',
        muxedId: '420',
      }),
    ).toThrow(/already a SEP-0023 muxed address/i);

    expect(() =>
      buildPaymentUri({
        destination: SAMPLE_SECRET_SEED,
        amount: '10',
        muxedId: '420',
      }),
    ).toThrow(/Security violation.*private secret key/i);
  });
});

describe('Horizon ChainReader Muxed Destination Extraction (horizonReader.ts)', () => {
  const baseHorizonOp: HorizonPaymentOperationLike = {
    type: 'payment',
    paging_token: '4294967296001',
    transaction_hash: 'c'.repeat(64),
    transaction_successful: true,
    created_at: '2026-12-26T00:00:00Z',
    from: SAMPLE_SENDER_G,
    to: SEP23_BASE_G,
    amount: '75.0000000',
    asset_type: 'native',
  };

  it('should extract to_muxed_id and to_muxed into NormalizedChainPayment', () => {
    const normalized = normalizeHorizonPayment(
      {
        ...baseHorizonOp,
        to_muxed: SEP23_VECTORS[1].muxedAddress,
        to_muxed_id: '420',
      },
      { memo: null, memoType: 'none', ledger: '1000' },
    );

    expect(normalized.destinationAddress).toBe(SEP23_BASE_G);
    expect(normalized.destinationMuxedAddress).toBe(SEP23_VECTORS[1].muxedAddress);
    expect(normalized.destinationMuxedId).toBe('420');
    expect(normalized.memo).toBeNull();
  });

  it('should derive destinationMuxedAddress when Horizon provides to_muxed_id without to_muxed', () => {
    const info = extractDestinationMuxedInfo({
      ...baseHorizonOp,
      to_muxed_id: '9223372036854775808',
    });

    expect(info.baseDestinationAddress).toBe(SEP23_BASE_G);
    expect(info.destinationMuxedId).toBe('9223372036854775808');
    expect(info.destinationMuxedAddress).toBe(SEP23_VECTORS[2].muxedAddress);
  });

  it('should decode destinationMuxedId when Horizon provides to_muxed without to_muxed_id', () => {
    const info = extractDestinationMuxedInfo({
      ...baseHorizonOp,
      to_muxed: SEP23_VECTORS[3].muxedAddress,
    });

    expect(info.baseDestinationAddress).toBe(SEP23_BASE_G);
    expect(info.destinationMuxedId).toBe('18446744073709551615');
    expect(info.destinationMuxedAddress).toBe(SEP23_VECTORS[3].muxedAddress);
  });

  it('should handle malformed to_muxed_id safely without crashing and omit muxed fields on standard payments', () => {
    const malformed = normalizeHorizonPayment({
      ...baseHorizonOp,
      to_muxed_id: 'not-a-uint64',
    });
    expect(malformed.destinationMuxedId).toBeUndefined();
    expect(malformed.destinationMuxedAddress).toBeUndefined();

    const standard = normalizeHorizonPayment(baseHorizonOp);
    expect(standard.destinationMuxedId).toBeUndefined();
    expect(standard.destinationMuxedAddress).toBeUndefined();
  });
});

describe('Muxed-ID-First Payment Matching & Listener Routing', () => {
  const baseInvoice: MatcherInvoiceCandidate = {
    id: 'inv-muxed-1',
    reference: 'INV-MUX001',
    muxedId: '420',
    amount: '100.0000000',
    amountPaid: '0.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    status: 'PENDING',
    dueDate: new Date('2027-01-01T00:00:00Z'),
  };

  const basePayment: MatcherPaymentInput = {
    txHash: 'd'.repeat(64),
    operationIndex: 0,
    senderAddress: SAMPLE_SENDER_G,
    amount: '100.0000000',
    assetCode: 'XLM',
    assetIssuer: null,
    memoReceived: null,
    muxedIdReceived: '420',
    timestamp: new Date('2026-12-26T01:00:00Z'),
  };

  it('should match by muxed ID with NO memo (eliminating memo-omission errors)', () => {
    const result = evaluatePayment(baseInvoice, basePayment);

    expect(result.matchResult).toBe('MATCHED');
    expect(result.matchedBy).toBe('muxed_id');
    expect(result.invoiceId).toBe('inv-muxed-1');
    expect(result.newInvoiceStatus).toBe('PAID');
    expect(result.requiresManualReview).toBe(false);
  });

  it('should match by muxed ID even when memo holds a free-form customer note', () => {
    const result = evaluatePayment(baseInvoice, {
      ...basePayment,
      memoReceived: 'Happy holidays! Great work',
    });

    expect(result.matchResult).toBe('MATCHED');
    expect(result.matchedBy).toBe('muxed_id');
    expect(result.newInvoiceStatus).toBe('PAID');
  });

  it('should match via deterministic reference-derived muxed ID when invoice.muxedId is omitted', () => {
    const invoiceWithoutExplicitMuxedId: MatcherInvoiceCandidate = {
      ...baseInvoice,
      muxedId: undefined,
    };
    const derivedId = deriveMuxedIdFromReference(invoiceWithoutExplicitMuxedId.reference);

    const result = evaluatePayment(invoiceWithoutExplicitMuxedId, {
      ...basePayment,
      muxedIdReceived: derivedId,
      memoReceived: null,
    });

    expect(result.matchResult).toBe('MATCHED');
    expect(result.matchedBy).toBe('muxed_id');
    expect(result.newInvoiceStatus).toBe('PAID');
  });

  it('should fall back to memo reference when muxed ID does not match', () => {
    const result = evaluatePayment(baseInvoice, {
      ...basePayment,
      muxedIdReceived: '999999',
      memoReceived: 'inv-mux001',
    });

    expect(result.matchResult).toBe('MATCHED');
    expect(result.matchedBy).toBe('memo');
    expect(result.newInvoiceStatus).toBe('PAID');
  });

  it('should enforce asset validation and partial/overpayment rules for muxed-matched payments', () => {
    const wrongAsset = evaluatePayment(baseInvoice, {
      ...basePayment,
      assetCode: 'USDC',
      assetIssuer: SAMPLE_USDC_ISSUER,
    });
    expect(wrongAsset.matchResult).toBe('WRONG_ASSET');
    expect(wrongAsset.matchedBy).toBe('muxed_id');

    const partial = evaluatePayment(baseInvoice, {
      ...basePayment,
      amount: '40.0000000',
    });
    expect(partial.matchResult).toBe('UNDERPAID');
    expect(partial.matchedBy).toBe('muxed_id');
    expect(partial.newInvoiceStatus).toBe('PARTIALLY_PAID');
    expect(partial.remainingBalance).toBe('60.0000000');

    const unknownMuxed = evaluatePayment(baseInvoice, {
      ...basePayment,
      muxedIdReceived: '777777',
      memoReceived: null,
    });
    expect(unknownMuxed.matchResult).toBe('UNKNOWN');
    expect(unknownMuxed.requiresManualReview).toBe(true);
  });

  it('should route listener evaluateIncomingPayment by muxed destination first and fall back to memo', async () => {
    const invoiceRecord = {
      id: 'inv-listener-muxed-1',
      reference: 'INV-MUX001',
      amount: '100.0000000',
      amountPaid: '0.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      status: 'PENDING',
      dueDate: new Date('2027-01-01T00:00:00Z'),
    };

    const findFirst = vi.fn().mockResolvedValueOnce(invoiceRecord).mockResolvedValueOnce(null);
    const findUnique = vi.fn().mockResolvedValue(invoiceRecord);
    const mockPrisma = { invoice: { findFirst, findUnique } } as unknown as typeof prisma;

    // 1. Muxed-first routing with no memo
    const muxedPayment: NormalizedChainPayment = {
      txHash: 'e'.repeat(64),
      operationIndex: 0,
      senderAddress: SAMPLE_SENDER_G,
      destinationAddress: SEP23_BASE_G,
      destinationMuxedAddress: SEP23_VECTORS[1].muxedAddress,
      destinationMuxedId: '420',
      amount: '100.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      memo: null,
      memoType: 'none',
      ledger: '600001',
      timestamp: new Date('2026-12-26T02:00:00Z'),
      pagingToken: '4294967296002',
    };

    const muxedEval = await evaluateIncomingPayment(muxedPayment, mockPrisma);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          paymentLink: {
            contains: `destination=${SEP23_VECTORS[1].muxedAddress}`,
          },
        },
      }),
    );
    expect(findUnique).not.toHaveBeenCalled();
    expect(muxedEval.matchResult).toBe('MATCHED');
    expect(muxedEval.matchedBy).toBe('muxed_id');
    expect(muxedEval.newInvoiceStatus).toBe('PAID');

    // 2. Fallback to memo when muxed lookup returns null
    const fallbackPayment: NormalizedChainPayment = {
      ...muxedPayment,
      txHash: 'f'.repeat(64),
      destinationMuxedId: '999999',
      destinationMuxedAddress: deriveMuxedAddress(SEP23_BASE_G, '999999'),
      memo: 'INV-MUX001',
      memoType: 'text',
    };

    const fallbackEval = await evaluateIncomingPayment(fallbackPayment, mockPrisma);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { reference: 'INV-MUX001' },
      }),
    );
    expect(fallbackEval.matchResult).toBe('MATCHED');
    expect(fallbackEval.matchedBy).toBe('memo');
    expect(fallbackEval.newInvoiceStatus).toBe('PAID');
  });
});
