/**
 * @file src/modules/merchants/merchants.routes.ts
 * @summary Express route definitions for merchant management.
 * 
 * Purpose:
 *   [Step 45] Registers protected merchant endpoints:
 *   - GET /api/v1/merchants/profile
 *   - PUT /api/v1/merchants/wallet
 * 
 * Inputs:
 *   - Express HTTP requests authenticated via authMiddleware.
 * 
 * Outputs:
 *   - Configured Express Router instance.
 * 
 * Interacting Modules:
 *   - Protected by middleware/auth.middleware.ts.
 *   - Validated by middleware/validate.middleware.ts with UpdateWalletSchema.
 *   - Delegates to merchants.controller.ts.
 */

import { Router } from 'express';
import { IAuthProvider } from '../auth/auth.interface.js';
import { createAuthMiddleware } from '../../middleware/auth.middleware.js';
import { validateBody } from '../../middleware/validate.middleware.js';
import { UpdateWalletSchema } from '../../schemas/index.js';
import { createMerchantsController, MerchantsServiceDeps } from './merchants.controller.js';

export interface CreateMerchantsRouterOptions {
  authProvider?: IAuthProvider;
  merchantsService?: MerchantsServiceDeps;
}

/**
 * Step 45: Factory creating the merchants Express router guarded by authMiddleware.
 */
export function createMerchantsRouter(options: CreateMerchantsRouterOptions = {}): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createMerchantsController(options.merchantsService);

  router.use(guard);

  router.get('/profile', controller.getMerchantProfile);
  router.put('/wallet', validateBody(UpdateWalletSchema), controller.updateMerchantWallet);

  return router;
}

export const merchantsRouter: Router = createMerchantsRouter();
