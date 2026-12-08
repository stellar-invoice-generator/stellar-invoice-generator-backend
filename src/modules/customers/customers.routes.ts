/**
 * @file src/modules/customers/customers.routes.ts
 * @summary Route definitions for customer directory management.
 * 
 * Purpose:
 *   [Step 49] Registers protected customer endpoints:
 *   - GET  /api/v1/customers
 *   - POST /api/v1/customers
 *   - GET  /api/v1/customers/:id
 *   - PUT  /api/v1/customers/:id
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
 *   - Dispatches to customers.controller.ts.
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
  CreateCustomerSchema,
  PaginationQuerySchema,
  UpdateCustomerSchema,
  UuidParamSchema,
} from '../../schemas/index.js';
import {
  createCustomersController,
  CustomersServiceDeps,
} from './customers.controller.js';

export interface CreateCustomersRouterOptions {
  authProvider?: IAuthProvider;
  customersService?: CustomersServiceDeps;
}

/**
 * Step 49: Factory creating the customers Express router guarded by authMiddleware.
 */
export function createCustomersRouter(options: CreateCustomersRouterOptions = {}): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createCustomersController(options.customersService);

  router.use(guard);

  router.get('/', validateQuery(PaginationQuerySchema), controller.listCustomersHandler);
  router.post('/', validateBody(CreateCustomerSchema), controller.createCustomerHandler);
  router.get('/:id', validateParams(UuidParamSchema), controller.getCustomerHandler);
  router.put(
    '/:id',
    validateParams(UuidParamSchema),
    validateBody(UpdateCustomerSchema),
    controller.updateCustomerHandler,
  );

  return router;
}

export const customersRouter: Router = createCustomersRouter();
