/**
 * @file src/modules/fx/fx.routes.ts
 * @summary Express router for Fiat-to-Crypto FX quote endpoints.
 *
 * Purpose:
 *   Exposes rate-limited public FX quote endpoint:
 *   - GET /api/v1/fx/quote?fiat=USD&amount=100&asset=XLM
 *
 * Interacting Modules:
 *   - Uses middleware/rateLimit.middleware.ts and middleware/validate.middleware.ts.
 *   - Dispatches to modules/fx/fx.controller.ts.
 */

import { RequestHandler, Router } from 'express';
import { createRateLimiter } from '../../middleware/rateLimit.middleware.js';
import { validateQuery } from '../../middleware/validate.middleware.js';
import { FxQuoteQuerySchema } from '../../schemas/index.js';
import { createFxController } from './fx.controller.js';
import { FxServiceDeps } from './fx.service.js';

export interface CreateFxRouterOptions {
  fxService?: FxServiceDeps;
  publicRateLimiter?: RequestHandler;
}

export function createFxRouter(options: CreateFxRouterOptions = {}): Router {
  const router = Router();
  const controller = createFxController(options.fxService);
  const rateLimiter = options.publicRateLimiter ?? createRateLimiter();

  router.get(
    '/quote',
    rateLimiter,
    validateQuery(FxQuoteQuerySchema),
    controller.getFxQuoteHandler,
  );

  return router;
}

export const fxRouter: Router = createFxRouter();
