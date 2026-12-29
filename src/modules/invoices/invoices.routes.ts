/**
 * @file src/modules/invoices/invoices.routes.ts
 * @summary Route definitions for invoice lifecycle and public checkout endpoints.
 *
 * Purpose:
 *   [Step 60] Registers authenticated merchant invoice routes:
 *   - POST /api/v1/invoices
 *   - GET  /api/v1/invoices
 *   - GET  /api/v1/invoices/:id
 *   - POST /api/v1/invoices/:id/cancel
 *   [Step 61] Registers rate-limited public checkout endpoint:
 *   - GET  /api/v1/invoices/public/:reference
 *
 * Inputs:
 *   - HTTP requests (authenticated merchant or public checkout requester).
 *
 * Outputs:
 *   - Configured Express Router instance.
 *
 * Interacting Modules:
 *   - Uses middleware/auth.middleware.ts, middleware/validate.middleware.ts,
 *     and middleware/rateLimit.middleware.ts.
 *   - Dispatches to invoices.controller.ts.
 */

import { RequestHandler, Router } from 'express';
import { IAuthProvider } from '../auth/auth.interface.js';
import { createAuthMiddleware } from '../../middleware/auth.middleware.js';
import {
  createMerchantRateLimiter,
  createPublicRateLimiter,
} from '../../middleware/rateLimit.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../middleware/validate.middleware.js';
import {
  CreateInvoiceSchema,
  InvoiceReferenceParamSchema,
  ListInvoicesQuerySchema,
  UuidParamSchema,
} from '../../schemas/index.js';
import { createInvoicesController, InvoicesServiceDeps } from './invoices.controller.js';

export interface CreateInvoicesRouterOptions {
  authProvider?: IAuthProvider;
  invoicesService?: InvoicesServiceDeps;
  publicRateLimiter?: RequestHandler;
  merchantRateLimiter?: RequestHandler;
}

/**
 * Step 60 & 61: Factory creating the invoices Express router.
 * Mounts public checkout endpoint BEFORE parameterized /:id routes.
 */
export function createInvoicesRouter(options: CreateInvoicesRouterOptions = {}): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createInvoicesController(options.invoicesService);
  const rateLimiter = options.publicRateLimiter ?? createPublicRateLimiter();
  const merchantLimiter = options.merchantRateLimiter ?? createMerchantRateLimiter();

  // Step 61: Unauthenticated rate-limited public checkout lookup (must precede /:id)
  router.get(
    '/public/:reference',
    rateLimiter,
    validateParams(InvoiceReferenceParamSchema),
    controller.getPublicInvoiceHandler,
  );

  // Step 60: Authenticated merchant invoice management routes
  router.post(
    '/',
    merchantLimiter,
    guard,
    validateBody(CreateInvoiceSchema),
    controller.createInvoiceHandler,
  );
  router.get(
    '/',
    merchantLimiter,
    guard,
    validateQuery(ListInvoicesQuerySchema),
    controller.listInvoicesHandler,
  );
  router.get(
    '/:id',
    merchantLimiter,
    guard,
    validateParams(UuidParamSchema),
    controller.getInvoiceHandler,
  );
  router.post(
    '/:id/cancel',
    merchantLimiter,
    guard,
    validateParams(UuidParamSchema),
    controller.cancelInvoiceHandler,
  );

  return router;
}

export const invoicesRouter: Router = createInvoicesRouter();
