/**
 * @file src/modules/subscriptions/subscriptions.routes.ts
 * @summary Route definitions for recurring subscription CRUD endpoints.
 *
 * Purpose:
 *   Registers authenticated merchant subscription routes:
 *   - POST /api/v1/subscriptions
 *   - GET  /api/v1/subscriptions
 *   - GET  /api/v1/subscriptions/:id
 *   - POST /api/v1/subscriptions/:id/pause
 *   - POST /api/v1/subscriptions/:id/resume
 *   - POST /api/v1/subscriptions/:id/cancel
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
  CreateSubscriptionSchema,
  ListSubscriptionsQuerySchema,
  UuidParamSchema,
} from '../../schemas/index.js';
import {
  createSubscriptionsController,
  SubscriptionsServiceDeps,
} from './subscriptions.controller.js';

export interface CreateSubscriptionsRouterOptions {
  authProvider?: IAuthProvider;
  subscriptionsService?: SubscriptionsServiceDeps;
}

export function createSubscriptionsRouter(
  options: CreateSubscriptionsRouterOptions = {},
): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createSubscriptionsController(options.subscriptionsService);

  router.post(
    '/',
    guard,
    validateBody(CreateSubscriptionSchema),
    controller.createSubscriptionHandler,
  );
  router.get(
    '/',
    guard,
    validateQuery(ListSubscriptionsQuerySchema),
    controller.listSubscriptionsHandler,
  );
  router.get(
    '/:id',
    guard,
    validateParams(UuidParamSchema),
    controller.getSubscriptionHandler,
  );
  router.post(
    '/:id/pause',
    guard,
    validateParams(UuidParamSchema),
    controller.pauseSubscriptionHandler,
  );
  router.post(
    '/:id/resume',
    guard,
    validateParams(UuidParamSchema),
    controller.resumeSubscriptionHandler,
  );
  router.post(
    '/:id/cancel',
    guard,
    validateParams(UuidParamSchema),
    controller.cancelSubscriptionHandler,
  );

  return router;
}

export const subscriptionsRouter: Router = createSubscriptionsRouter();
