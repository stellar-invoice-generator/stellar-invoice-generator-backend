/**
 * @file src/modules/webhooks/webhooks.routes.ts
 * @summary Route definitions for merchant webhook management, logs, and test dispatch.
 *
 * Registers endpoints:
 *   - POST   /api/v1/webhooks
 *   - GET    /api/v1/webhooks
 *   - DELETE /api/v1/webhooks/:id
 *   - GET    /api/v1/webhooks/logs
 *   - POST   /api/v1/webhooks/test
 */

import { Router } from 'express';
import { IAuthProvider } from '../auth/auth.interface.js';
import { createAuthMiddleware } from '../../middleware/auth.middleware.js';
import { validateBody, validateParams } from '../../middleware/validate.middleware.js';
import {
  CreateWebhookSchema,
  TestWebhookSchema,
  UuidParamSchema,
} from '../../schemas/index.js';
import { createWebhooksController, WebhooksServiceDeps } from './webhooks.controller.js';

export interface CreateWebhooksRouterOptions {
  authProvider?: IAuthProvider;
  webhooksService?: WebhooksServiceDeps;
}

export function createWebhooksRouter(options: CreateWebhooksRouterOptions = {}): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createWebhooksController(options.webhooksService);

  router.use(guard);

  router.post('/', validateBody(CreateWebhookSchema), controller.createWebhook);
  router.get('/', controller.listWebhooks);
  router.get('/logs', controller.getWebhookLogs);
  router.post('/test', validateBody(TestWebhookSchema), controller.triggerTestWebhook);
  router.delete('/:id', validateParams(UuidParamSchema), controller.removeWebhook);

  return router;
}

export const webhooksRouter: Router = createWebhooksRouter();
