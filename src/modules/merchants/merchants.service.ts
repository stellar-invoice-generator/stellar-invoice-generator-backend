/**
 * @file src/modules/merchants/merchants.service.ts
 * @summary Business logic for merchant account lifecycle and wallet address management.
 * 
 * Purpose:
 *   [Step 42] Implements getProfile(merchantId) to retrieve authenticated merchant profiles
 *   with strict tenant isolation.
 *   [Step 43] Implements updateWalletAddress(merchantId, newAddress) enforcing non-custodial
 *   StrKey public key validation (G... only; secret seeds S... strictly rejected).
 * 
 * Inputs:
 *   - Authenticated merchantId (UUID), Stellar receiving address (G...), and PrismaClient.
 * 
 * Outputs:
 *   - Sanitized MerchantDTO records.
 * 
 * Interacting Modules:
 *   - Prisma client from config/prisma.ts.
 *   - Address validator from utils/stellarAddress.util.ts.
 *   - Typed HTTP errors from middleware/errorHandler.middleware.ts.
 *   - Called by merchants.controller.ts and auth workflows.
 */

import { prisma } from '../../config/prisma.js';
import { BadRequestError, NotFoundError } from '../../middleware/errorHandler.middleware.js';
import { MerchantDTO } from '../../types/index.js';
import { isSecretSeed, isValidStellarAddress } from '../../utils/stellarAddress.util.js';
import { logger } from '../../utils/logger.util.js';

/**
 * Formats a Prisma Merchant record into a strict MerchantDTO.
 */
function toMerchantDTO(record: {
  id: string;
  authUserId: string;
  name: string;
  email: string;
  businessName: string;
  walletAddress: string;
  createdAt: Date;
  updatedAt: Date;
}): MerchantDTO {
  return {
    id: record.id,
    authUserId: record.authUserId,
    name: record.name,
    email: record.email,
    businessName: record.businessName,
    walletAddress: record.walletAddress,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Step 42: Retrieves a merchant's profile by their unique merchantId.
 * Throws BadRequestError if merchantId is missing, or NotFoundError if no matching
 * merchant record exists.
 * 
 * @param merchantId Authenticated merchant UUID
 * @param client Optional PrismaClient instance (defaults to singleton)
 * @returns Sanitized MerchantDTO
 */
export async function getProfile(
  merchantId: string,
  client: typeof prisma = prisma,
): Promise<MerchantDTO> {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required to fetch profile.');
  }

  const merchant = await client.merchant.findUnique({
    where: { id: merchantId.trim() },
  });

  if (!merchant) {
    throw new NotFoundError('Merchant profile not found.');
  }

  return toMerchantDTO(merchant);
}

/**
 * Step 43: Updates a merchant's receiving Stellar wallet public address.
 * Strictly validates StrKey G... checksum and rejects private secret seeds (S...).
 *
 * @param merchantId Authenticated merchant UUID
 * @param newAddress Candidate Stellar public address (G... 56 chars)
 * @param client Optional PrismaClient instance (defaults to singleton)
 * @returns Updated MerchantDTO
 */
export async function updateWalletAddress(
  merchantId: string,
  newAddress: string,
  client: typeof prisma = prisma,
): Promise<MerchantDTO> {
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new BadRequestError('Merchant ID is required to update wallet address.');
  }

  if (typeof newAddress === 'string' && (newAddress.startsWith('S') || isSecretSeed(newAddress))) {
    throw new BadRequestError(
      "Security violation: walletAddress appears to be a private secret key (starts with 'S'). StellarInvoice is strictly non-custodial and never accepts or stores private keys.",
    );
  }

  if (!isValidStellarAddress(newAddress)) {
    throw new BadRequestError(
      "Invalid walletAddress: must be a valid 56-character Stellar public key starting with 'G' and with a valid StrKey checksum.",
    );
  }

  const trimmedId = merchantId.trim();
  const existing = await client.merchant.findUnique({
    where: { id: trimmedId },
  });

  if (!existing) {
    throw new NotFoundError('Merchant profile not found.');
  }

  const updated = await client.merchant.update({
    where: { id: trimmedId },
    data: { walletAddress: newAddress },
  });

  logger.info({ merchantId: trimmedId, walletAddress: updated.walletAddress }, 'Merchant wallet address updated');

  return toMerchantDTO(updated);
}
