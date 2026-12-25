/**
 * @file src/utils/muxedAccount.util.ts
 * @summary SEP-0023 Stellar Muxed Account (M...) derivation, validation, and decoding utilities.
 *
 * Purpose:
 *   Enables multi-merchant and per-invoice routing by encoding a unique 64-bit unsigned
 *   integer ID directly inside a SEP-0023 Stellar muxed destination address (M..., 69 chars).
 *   Eliminates memo-omission errors and frees Stellar transaction memos for customer notes.
 *
 * Inputs:
 *   - Base Stellar ed25519 public key (G..., 56 chars) and 64-bit unsigned integer routing ID.
 *   - Candidate SEP-0023 muxed address (M..., 69 chars) for validation or decoding.
 *   - Invoice reference string for deterministic 64-bit muxed ID derivation.
 *
 * Outputs:
 *   - Validated 69-char M... muxed addresses and decoded { baseAddress, muxedId, muxedAddress }.
 *
 * Interacting Modules:
 *   - Used by src/stellar/paymentUri/paymentUri.service.ts for optional muxed SEP-7 destinations.
 *   - Used by src/stellar/chainReader/horizonReader.ts for to_muxed / to_muxed_id extraction.
 *   - Used by src/stellar/matcher/matcher.service.ts and src/stellar/listener/listener.service.ts
 *     for muxed-ID-first payment routing with memo fallback.
 */

import crypto from 'node:crypto';
import { Account, MuxedAccount, StrKey } from '@stellar/stellar-sdk';
import { assertValidStellarAddress, isSecretSeed } from './stellarAddress.util.js';

export const MIN_MUXED_ID = 0n;
export const MAX_MUXED_ID = 18446744073709551615n; // 2^64 - 1 (uint64 max)
export const MUXED_ADDRESS_LENGTH = 69;

export type MuxedIdInput = string | number | bigint;

export interface DecodedMuxedAccount {
  baseAddress: string;
  muxedId: string;
  muxedAddress: string;
}

/**
 * Validates and normalizes a 64-bit unsigned integer muxed account ID into its canonical
 * base-10 string representation (no leading zeros except for "0").
 *
 * Rejects negative numbers, non-integers, unsafe JS numbers (> Number.MAX_SAFE_INTEGER),
 * values exceeding uint64 max (2^64 - 1), and malformed strings.
 */
export function normalizeMuxedId(muxedId: MuxedIdInput): string {
  let value: bigint;

  if (typeof muxedId === 'bigint') {
    value = muxedId;
  } else if (typeof muxedId === 'number') {
    if (!Number.isFinite(muxedId) || !Number.isInteger(muxedId)) {
      throw new Error(
        `Invalid Stellar muxed ID: "${muxedId}". Muxed ID must be a 64-bit unsigned integer.`,
      );
    }
    if (muxedId < 0) {
      throw new Error(
        `Invalid Stellar muxed ID: "${muxedId}". Muxed ID cannot be negative.`,
      );
    }
    if (!Number.isSafeInteger(muxedId)) {
      throw new Error(
        `Unsafe JavaScript number for Stellar muxed ID: "${muxedId}". Pass values above Number.MAX_SAFE_INTEGER as a string or bigint to avoid precision loss.`,
      );
    }
    value = BigInt(muxedId);
  } else if (typeof muxedId === 'string') {
    const trimmed = muxedId.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid Stellar muxed ID: "${muxedId}". Muxed ID must be a canonical unsigned 64-bit integer string.`,
      );
    }
    value = BigInt(trimmed);
  } else {
    throw new Error('Invalid Stellar muxed ID: expected a string, safe integer number, or bigint.');
  }

  if (value < MIN_MUXED_ID || value > MAX_MUXED_ID) {
    throw new Error(
      `Stellar muxed ID out of range: "${value.toString()}". Must be between 0 and ${MAX_MUXED_ID.toString()} (uint64).`,
    );
  }

  return value.toString();
}

/**
 * Safe predicate checking whether a value is a valid 64-bit unsigned integer muxed ID.
 */
export function isValidMuxedId(muxedId: unknown): muxedId is MuxedIdInput {
  if (typeof muxedId !== 'string' && typeof muxedId !== 'number' && typeof muxedId !== 'bigint') {
    return false;
  }
  try {
    normalizeMuxedId(muxedId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates that an address is a valid SEP-0023 Stellar muxed account address (M..., 69 chars)
 * with valid StrKey version byte, zeroed unused padding bits, and verified CRC16 checksum.
 *
 * Strictly rejects standard G... public keys, S... secret seeds, C... contracts, and corrupted checksums.
 */
export function isValidMuxedAddress(address: unknown): address is string {
  if (typeof address !== 'string') {
    return false;
  }

  if (address.length !== MUXED_ADDRESS_LENGTH || !address.startsWith('M')) {
    return false;
  }

  try {
    return StrKey.isValidMed25519PublicKey(address);
  } catch {
    return false;
  }
}

/**
 * Asserts that the candidate string is a valid SEP-0023 muxed account address (M...).
 * Explicitly detects and rejects Stellar secret seeds (S...) to preserve non-custodial safety.
 */
export function assertValidMuxedAddress(
  address: unknown,
  fieldName = 'Stellar muxed address',
): asserts address is string {
  if (typeof address === 'string' && (address.startsWith('S') || isSecretSeed(address))) {
    throw new Error(
      `Security violation: ${fieldName} appears to be a Stellar secret seed (S...). This service is strictly non-custodial and never accepts private keys.`,
    );
  }

  if (!isValidMuxedAddress(address)) {
    throw new Error(
      `Invalid ${fieldName}: expected a valid 69-character SEP-0023 Stellar muxed address starting with 'M'.`,
    );
  }
}

/**
 * Derives a SEP-0023 Stellar muxed account address (M...) from a base ed25519 public key (G...)
 * and a 64-bit unsigned integer routing ID using @stellar/stellar-sdk MuxedAccount.
 */
export function deriveMuxedAddress(baseAddress: string, muxedId: MuxedIdInput): string {
  assertValidStellarAddress(baseAddress, 'Muxed base address');
  const normalizedId = normalizeMuxedId(muxedId);

  const baseAccount = new Account(baseAddress, '0');
  const muxedAccount = new MuxedAccount(baseAccount, normalizedId);
  return muxedAccount.accountId();
}

/**
 * Decodes a SEP-0023 muxed account address (M...) into its underlying base ed25519 public key (G...)
 * and 64-bit unsigned integer routing ID using @stellar/stellar-sdk MuxedAccount.
 */
export function decodeMuxedAddress(muxedAddress: string): DecodedMuxedAccount {
  assertValidMuxedAddress(muxedAddress, 'Muxed address');

  const muxedAccount = MuxedAccount.fromAddress(muxedAddress, '0');
  return {
    baseAddress: muxedAccount.baseAccount().accountId(),
    muxedId: muxedAccount.id(),
    muxedAddress,
  };
}

/**
 * Deterministically derives a 64-bit unsigned integer routing ID from an invoice reference
 * (case-insensitive, trimmed) via the first 8 bytes of SHA-256.
 *
 * Useful when mapping alphanumeric invoice references (e.g. "INV-8F3K2A") into SEP-0023
 * numeric muxed IDs without requiring an additional sequence generator.
 */
export function deriveMuxedIdFromReference(reference: string): string {
  const normalized = reference.trim().toUpperCase();
  if (normalized === '') {
    throw new Error('Cannot derive muxed ID from an empty invoice reference.');
  }

  const digest = crypto.createHash('sha256').update(normalized, 'utf8').digest();
  return digest.readBigUInt64BE(0).toString();
}
