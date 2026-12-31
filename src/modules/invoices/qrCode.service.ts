/**
 * @file src/modules/invoices/qrCode.service.ts
 * @summary Dynamic SEP-7 QR code generator (SVG & PNG) for public invoice checkout.
 *
 * Purpose:
 *   Renders scannable QR codes encoding an invoice's exact `web+stellar:pay` SEP-7 URI
 *   at error correction level `M` for mobile Stellar wallets (LOBSTR, Freighter, xBull).
 *
 * Inputs:
 *   - PublicInvoiceDTO and target output format (`svg` | `png`).
 *
 * Outputs:
 *   - Rendered QR payload with matching `Content-Type` header.
 *
 * Interacting Modules:
 *   - Uses `qrcode` and `stellar/paymentUri/paymentUri.service.ts`.
 *   - Invoked by `modules/invoices/invoices.controller.ts`.
 */

import QRCode from 'qrcode';
import { BadRequestError, GoneError } from '../../middleware/errorHandler.middleware.js';
import { buildPaymentUri, SEP7_PAY_PREFIX } from '../../stellar/paymentUri/paymentUri.service.js';
import { InvoiceStatus, PublicInvoiceDTO } from '../../types/index.js';

export type QrFormat = 'svg' | 'png';

export const QR_ERROR_CORRECTION_LEVEL = 'M' as const;
export const QR_CACHE_CONTROL = 'public, max-age=3600';

const GONE_STATUSES: ReadonlySet<InvoiceStatus> = new Set<InvoiceStatus>([
  'CANCELLED',
  'EXPIRED',
]);

export interface RenderedQrCode {
  format: QrFormat;
  contentType: string;
  body: string | Buffer;
  uri: string;
}

/**
 * Resolves the invoice's exact SEP-7 `web+stellar:pay` URI, falling back to
 * constructing it deterministically if `paymentLink` was not persisted.
 */
export function resolveInvoiceSep7Uri(invoice: PublicInvoiceDTO): string {
  if (GONE_STATUSES.has(invoice.status)) {
    throw new GoneError(
      `Invoice ${invoice.reference} is ${invoice.status.toLowerCase()} and can no longer be paid.`,
    );
  }

  const stored = invoice.paymentLink?.trim();
  if (stored) {
    if (!stored.startsWith(SEP7_PAY_PREFIX)) {
      throw new BadRequestError('Invoice payment link is not a valid SEP-7 URI.');
    }
    return stored;
  }

  return buildPaymentUri({
    destination: invoice.merchant.walletAddress,
    amount: invoice.amount,
    assetCode: invoice.assetCode,
    assetIssuer: invoice.assetIssuer,
    memo: invoice.reference,
  });
}

/**
 * Renders a SEP-7 payment URI as an SVG string or PNG Buffer using error correction level M.
 */
export async function renderSep7QrCode(
  uri: string,
  format: QrFormat = 'svg',
): Promise<RenderedQrCode> {
  const normalizedUri = uri?.trim();
  if (!normalizedUri || !normalizedUri.startsWith(SEP7_PAY_PREFIX)) {
    throw new BadRequestError('A valid SEP-7 payment URI is required to generate a QR code.');
  }

  if (format === 'png') {
    const pngBuffer = await QRCode.toBuffer(normalizedUri, {
      type: 'png',
      errorCorrectionLevel: QR_ERROR_CORRECTION_LEVEL,
      margin: 2,
      width: 300,
    });
    return {
      format: 'png',
      contentType: 'image/png',
      body: pngBuffer,
      uri: normalizedUri,
    };
  }

  const svgMarkup = await QRCode.toString(normalizedUri, {
    type: 'svg',
    errorCorrectionLevel: QR_ERROR_CORRECTION_LEVEL,
    margin: 2,
  });
  return {
    format: 'svg',
    contentType: 'image/svg+xml; charset=utf-8',
    body: svgMarkup,
    uri: normalizedUri,
  };
}
