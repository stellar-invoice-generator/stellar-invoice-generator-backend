/**
 * @file src/stellar/paymentUri/paymentUri.service.ts
 * @summary SEP-7 compliant Stellar payment URI builder (`web+stellar:pay?...`).
 * 
 * Purpose:
 *   [Step 28] Builds standardized, wallet-compatible SEP-7 payment URIs for native XLM
 *   (supported by Freighter, LOBSTR, xBull, and Stellar ecosystem wallets).
 *   [Step 29] Supports non-native assets (`asset_code` and `asset_issuer`), with strict
 *   validation of asset codes (1-12 alphanumeric characters) and issuer public keys.
 *   Supports optional SEP-0023 muxed account destinations (M...) via `muxedId` or direct
 *   muxed address input, freeing transaction memos for customer notes.
 * 
 * Inputs:
 *   - BuildPaymentUriParams: destination, amount, muxedId, memo, assetCode, assetIssuer, msg, networkPassphrase.
 * 
 * Outputs:
 *   - Formatted SEP-7 URI string: `web+stellar:pay?destination=G...|M...&amount=...&memo=...&memo_type=MEMO_TEXT`.
 *   - Parsed SEP-7 URI object for inspection and verification.
 * 
 * Interacting Modules:
 *   - Used during invoice creation in modules/invoices/invoices.service.ts.
 *   - Displayed on merchant checkout pages and QR code payment widgets.
 */

import { assertValidStellarAddress } from '../../utils/stellarAddress.util.js';
import {
  decodeMuxedAddress,
  deriveMuxedAddress,
  isValidMuxedAddress,
  MuxedIdInput,
} from '../../utils/muxedAccount.util.js';
import { formatStellarAmount, toDecimal } from '../../utils/amount.util.js';
import { STELLAR_MAX_MEMO_BYTES } from '../../utils/reference.util.js';
import { getOfficialUsdcIssuer } from '../../config/stellar.js';

export interface BuildPaymentUriParams {
  destination: string;
  amount: string | number;
  muxedId?: MuxedIdInput;
  memo?: string;
  memoType?: 'MEMO_TEXT' | 'MEMO_ID' | 'MEMO_HASH' | 'MEMO_RETURN';
  assetCode?: string;
  assetIssuer?: string | null;
  msg?: string;
  networkPassphrase?: string;
}

export interface ParsedPaymentUri {
  operation: 'pay';
  destination: string;
  baseDestination?: string;
  muxedId?: string;
  amount?: string;
  assetCode: string;
  assetIssuer?: string | null;
  memo?: string;
  memoType?: string;
  msg?: string;
  networkPassphrase?: string;
}

export const SEP7_PAY_PREFIX = 'web+stellar:pay';

/**
 * Step 28: Builds a SEP-7 compliant payment URI for native XLM payments.
 * For native XLM, asset_code and asset_issuer are omitted per SEP-7 specification.
 * 
 * @param params Destination, amount, and optional muxedId/memo/msg
 * @returns Fully formatted SEP-7 URI string
 */
export function buildNativePaymentUri(params: {
  destination: string;
  amount: string | number;
  muxedId?: MuxedIdInput;
  memo?: string;
  msg?: string;
  networkPassphrase?: string;
}): string {
  return buildPaymentUri({
    ...params,
    assetCode: 'XLM',
    assetIssuer: null,
  });
}

/**
 * Step 29: Builds a SEP-7 compliant payment URI for non-native assets (e.g. USDC, EURC).
 * Enforces that asset_code is 1-12 alphanumeric characters and asset_issuer is a valid G... address.
 * 
 * @param params Destination, amount, assetCode, assetIssuer, and optional muxedId/memo/msg
 * @returns Fully formatted SEP-7 URI string with asset_code and asset_issuer query params
 */
export function buildAssetPaymentUri(params: {
  destination: string;
  amount: string | number;
  assetCode: string;
  assetIssuer: string;
  muxedId?: MuxedIdInput;
  memo?: string;
  memoType?: 'MEMO_TEXT' | 'MEMO_ID' | 'MEMO_HASH' | 'MEMO_RETURN';
  msg?: string;
  networkPassphrase?: string;
}): string {
  return buildPaymentUri(params);
}

/**
 * Step 29: Helper to build an official USDC payment URI for the active or requested network.
 * Automatically resolves the official Circle USDC issuer address.
 * 
 * @param params Destination, amount, optional muxedId, memo, msg, and network
 * @returns Formatted SEP-7 URI for official USDC payment
 */
export function buildUsdcPaymentUri(params: {
  destination: string;
  amount: string | number;
  muxedId?: MuxedIdInput;
  memo?: string;
  msg?: string;
  network?: string;
  networkPassphrase?: string;
}): string {
  const issuer = getOfficialUsdcIssuer(params.network);
  return buildPaymentUri({
    ...params,
    assetCode: 'USDC',
    assetIssuer: issuer,
  });
}

/**
 * Builds a standardized SEP-7 payment URI with rigorous validation.
 * 
 * Rules enforced:
 * 1. destination must be a valid 56-char Stellar public key (G...) or a valid 69-char SEP-0023
 *    muxed account address (M...); secret seeds are always rejected.
 * 2. When muxedId is provided alongside a G... destination, derives the corresponding M... address.
 * 3. amount must be strictly positive and formatted to at most 7 decimal places.
 * 4. memo must not exceed 28 bytes UTF-8 when memoType is MEMO_TEXT.
 * 5. asset_code and asset_issuer are omitted for native XLM.
 * 6. For non-native assets, asset_code must be 1-12 alphanumeric chars and asset_issuer must be valid G... key.
 * 
 * @param params Payment URI parameters
 * @returns Formatted `web+stellar:pay?...` URI string
 */
export function buildPaymentUri(params: BuildPaymentUriParams): string {
  const {
    destination,
    amount,
    muxedId,
    memo,
    memoType = 'MEMO_TEXT',
    assetCode,
    assetIssuer,
    msg,
    networkPassphrase,
  } = params;

  // 1. Validate destination address (supports G... base accounts and SEP-0023 M... muxed accounts)
  let resolvedDestination: string;
  if (isValidMuxedAddress(destination)) {
    if (muxedId !== undefined) {
      throw new Error(
        'Cannot specify muxedId when destination is already a SEP-0023 muxed address (M...).',
      );
    }
    resolvedDestination = destination;
  } else {
    assertValidStellarAddress(destination, 'Payment destination');
    resolvedDestination =
      muxedId !== undefined ? deriveMuxedAddress(destination, muxedId) : destination;
  }

  // 2. Validate and format amount
  const decAmount = toDecimal(amount);
  if (decAmount.isNegative() || decAmount.isZero()) {
    throw new Error(`Invalid payment amount: "${amount}". Amount must be strictly greater than 0.`);
  }
  const formattedAmount = formatStellarAmount(decAmount);

  // 3. Validate memo length and format
  if (memo !== undefined && memo !== '') {
    if (memoType === 'MEMO_TEXT') {
      const memoBytes = Buffer.byteLength(memo, 'utf8');
      if (memoBytes > STELLAR_MAX_MEMO_BYTES) {
        throw new Error(
          `Invoice reference memo exceeds Stellar ${STELLAR_MAX_MEMO_BYTES}-byte text memo limit: "${memo}" is ${memoBytes} bytes.`,
        );
      }
    } else if (memoType === 'MEMO_ID') {
      if (!/^\d+$/.test(memo)) {
        throw new Error(`Invalid MEMO_ID: "${memo}". MEMO_ID must be a 64-bit unsigned integer string.`);
      }
    }
  }

  // 4. Build query parameters in canonical order
  const queryParts: string[] = [];

  queryParts.push(`destination=${encodeURIComponent(resolvedDestination)}`);
  queryParts.push(`amount=${encodeURIComponent(formattedAmount)}`);

  // Step 29: Non-native asset encoding and validation
  if (assetCode !== undefined && assetCode !== null && assetCode.trim() === '') {
    throw new Error('Invalid Stellar asset code: assetCode cannot be empty.');
  }

  const isNative = !assetCode || assetCode.toUpperCase() === 'XLM' || assetCode.toUpperCase() === 'NATIVE';
  if (!isNative) {
    const trimmedCode = assetCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(trimmedCode)) {
      throw new Error(
        `Invalid Stellar asset code: "${assetCode}". Asset code must be 1-12 alphanumeric characters.`,
      );
    }
    if (!assetIssuer) {
      throw new Error(
        `Missing required asset issuer for non-native Stellar asset: "${trimmedCode}". Non-native assets require a valid issuer public key.`,
      );
    }
    assertValidStellarAddress(assetIssuer, `Asset issuer for ${trimmedCode}`);

    queryParts.push(`asset_code=${encodeURIComponent(trimmedCode)}`);
    queryParts.push(`asset_issuer=${encodeURIComponent(assetIssuer)}`);
  }

  if (memo !== undefined && memo !== '') {
    queryParts.push(`memo=${encodeURIComponent(memo)}`);
    queryParts.push(`memo_type=${encodeURIComponent(memoType)}`);
  }

  if (msg) {
    queryParts.push(`msg=${encodeURIComponent(msg.slice(0, 300))}`);
  }

  if (networkPassphrase) {
    queryParts.push(`network_passphrase=${encodeURIComponent(networkPassphrase)}`);
  }

  return `${SEP7_PAY_PREFIX}?${queryParts.join('&')}`;
}

/**
 * Parses a SEP-7 URI string into structured fields for validation and testing.
 * When destination is a SEP-0023 muxed address (M...), also populates baseDestination and muxedId.
 * 
 * @param uri Candidate SEP-7 URI string
 * @returns ParsedPaymentUri object
 */
export function parsePaymentUri(uri: string): ParsedPaymentUri {
  if (!uri.startsWith(`${SEP7_PAY_PREFIX}?`)) {
    throw new Error(`Invalid SEP-7 URI prefix: Expected to start with "${SEP7_PAY_PREFIX}?". Received: "${uri}"`);
  }

  const queryString = uri.slice(`${SEP7_PAY_PREFIX}?`.length);
  const searchParams = new URLSearchParams(queryString);

  const destination = searchParams.get('destination');
  if (!destination) {
    throw new Error('SEP-7 pay URI missing required parameter: "destination"');
  }

  const rawAssetCode = searchParams.get('asset_code');
  const assetIssuer = searchParams.get('asset_issuer');

  const parsed: ParsedPaymentUri = {
    operation: 'pay',
    destination,
    amount: searchParams.get('amount') ?? undefined,
    assetCode: rawAssetCode ? rawAssetCode.toUpperCase() : 'XLM',
    assetIssuer: assetIssuer ?? null,
    memo: searchParams.get('memo') ?? undefined,
    memoType: searchParams.get('memo_type') ?? undefined,
    msg: searchParams.get('msg') ?? undefined,
    networkPassphrase: searchParams.get('network_passphrase') ?? undefined,
  };

  if (isValidMuxedAddress(destination)) {
    const decoded = decodeMuxedAddress(destination);
    parsed.baseDestination = decoded.baseAddress;
    parsed.muxedId = decoded.muxedId;
  }

  return parsed;
}
