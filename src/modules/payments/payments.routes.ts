/**
 * @file src/modules/payments/payments.routes.ts
 * @summary Route definitions for manual payment assignment.
 * 
 * Purpose:
 *   [Step 99] Registers POST /api/v1/payments/:id/assign protected by authMiddleware
 *   and validated via UuidParamSchema and AssignPaymentSchema.
 * 
 * Inputs:
 *   - Authenticated HTTP requests.
 * 
 * Outputs:
 *   - Configured Express Router instance.
 * 
 * Interacting Modules:
 *   - Protected by middleware/auth.middleware.ts.
 *   - Validated by middleware/validate.middleware.ts.
 *   - Dispatches to payments.controller.ts.
 */

import { Router } from 'express';
import { IAuthProvider } from '../auth/auth.interface.js';
import { createAuthMiddleware } from '../../middleware/auth.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../middleware/validate.middleware.js';
import {
  AssignPaymentSchema,
  ExportPaymentsCsvQuerySchema,
  UuidParamSchema,
} from '../../schemas/index.js';
import {
  createPaymentsController,
  PaymentsServiceDeps,
} from './payments.controller.js';

export interface CreatePaymentsRouterOptions {
  authProvider?: IAuthProvider;
  paymentsService?: PaymentsServiceDeps;
}

/**
 * Step 99: Factory creating the payments Express router guarded by authMiddleware.
 */
export function createPaymentsRouter(options: CreatePaymentsRouterOptions = {}): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createPaymentsController(options.paymentsService);

  router.use(guard);

  router.get(
    '/export/csv',
    validateQuery(ExportPaymentsCsvQuerySchema),
    controller.exportPaymentsCsvHandler,
  );

  router.post(
    '/:id/assign',
    validateParams(UuidParamSchema),
    validateBody(AssignPaymentSchema),
    controller.assignPaymentHandler,
  );

  return router;
}

export const paymentsRouter: Router = createPaymentsRouter();
