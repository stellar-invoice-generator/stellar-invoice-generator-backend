/**
 * @file src/modules/merchants/merchants.controller.ts
 * @summary Controller handling HTTP requests for merchant profile and wallet settings.
 * 
 * Purpose:
 *   [Step 44] Handles endpoints for fetching authenticated merchant profile
 *   (GET /api/v1/merchants/profile) and updating receiving Stellar public keys
 *   (PUT /api/v1/merchants/wallet).
 * 
 * Inputs:
 *   - Express Request with authenticated merchant context (`req.user`) and body.
 * 
 * Outputs:
 *   - Express JSON response with sanitized MerchantDTO, or forwards errors to errorHandler.
 * 
 * Interacting Modules:
 *   - Invokes merchants.service.ts.
 *   - Bound in merchants.routes.ts.
 */

import { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../middleware/errorHandler.middleware.js';
import { getProfile, updateWalletAddress } from './merchants.service.js';
import { MerchantDTO } from '../../types/index.js';

export interface MerchantsServiceDeps {
  getProfile: (merchantId: string) => Promise<MerchantDTO>;
  updateWalletAddress: (merchantId: string, newAddress: string) => Promise<MerchantDTO>;
}

/**
 * Extracts and asserts the authenticated merchantId from Express req.user.
 */
function resolveAuthenticatedMerchantId(req: Request): string {
  const merchantId = req.user?.merchantId;
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new UnauthorizedError('Authenticated merchant profile is required.');
  }
  return merchantId;
}

/**
 * Factory creating merchant route controller handlers with injectable service dependencies.
 */
export function createMerchantsController(
  service: MerchantsServiceDeps = {
    getProfile: (merchantId) => getProfile(merchantId),
    updateWalletAddress: (merchantId, newAddress) => updateWalletAddress(merchantId, newAddress),
  },
) {
  /**
   * GET /api/v1/merchants/profile
   * Returns the authenticated merchant's profile.
   */
  async function getMerchantProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const profile = await service.getProfile(merchantId);

      res.status(200).json({
        status: 'ok',
        data: profile,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/v1/merchants/wallet
   * Updates the authenticated merchant's receiving Stellar public wallet address.
   */
  async function updateMerchantWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const { walletAddress } = req.body as { walletAddress: string };
      const updated = await service.updateWalletAddress(merchantId, walletAddress);

      res.status(200).json({
        status: 'ok',
        data: updated,
      });
    } catch (error) {
      next(error);
    }
  }

  return {
    getMerchantProfile,
    updateMerchantWallet,
  };
}

const defaultController = createMerchantsController();

export const getMerchantProfile = defaultController.getMerchantProfile;
export const updateMerchantWallet = defaultController.updateMerchantWallet;
