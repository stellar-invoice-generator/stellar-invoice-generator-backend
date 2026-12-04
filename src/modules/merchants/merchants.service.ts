/**
 * @file src/modules/merchants/merchants.service.ts
 * @summary Business logic for merchant account lifecycle and wallet address management.
 * 
 * Purpose:
 *   [Step 42] Implements getProfile(merchantId) to retrieve authenticated merchant profiles
 *   with strict tenant isolation.
 *   Manages merchant profile operations and Stellar receiving wallet updates.
 * 
 * Inputs:
 *   - Authenticated merchantId (UUID) and PrismaClient dependency (optional for testing).
 * 
 * Outputs:
 *   - Sanitized MerchantDTO records.
 * 
 * Interacting Modules:
 *   - Prisma client from config/prisma.ts.
 *   - Typed HTTP errors from middleware/errorHandler.middleware.ts.
 *   - Called by merchants.controller.ts and auth workflows.
 */

import { prisma } from '../../config/prisma.js';
import { BadRequestError, NotFoundError } from '../../middleware/errorHandler.middleware.js';
import { MerchantDTO } from '../../types/index.js';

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
