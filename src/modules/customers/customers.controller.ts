/**
 * @file src/modules/customers/customers.controller.ts
 * @summary Controller handling customer directory HTTP requests.
 * 
 * Purpose:
 *   [Step 49] Handles customer creation, paginated listing, single lookup, and updates
 *   for authenticated merchants.
 * 
 * Inputs:
 *   - Express Request with authenticated merchant context (`req.user`).
 * 
 * Outputs:
 *   - Express JSON response with CustomerDTO or PaginatedResult<CustomerDTO>.
 * 
 * Interacting Modules:
 *   - Invokes customers.service.ts.
 *   - Bound in customers.routes.ts.
 */

import { NextFunction, Request, Response } from 'express';
import { resolveAuthenticatedMerchantId } from '../../middleware/auth.middleware.js';
import {
  CreateCustomerDTO,
  CustomerDTO,
  PaginatedResult,
} from '../../types/index.js';
import {
  createCustomer,
  getCustomerById,
  listCustomers,
  ListCustomersOptions,
  updateCustomer,
} from './customers.service.js';

export interface CustomersServiceDeps {
  createCustomer: (merchantId: string, data: CreateCustomerDTO) => Promise<CustomerDTO>;
  listCustomers: (
    merchantId: string,
    options?: ListCustomersOptions,
  ) => Promise<PaginatedResult<CustomerDTO>>;
  getCustomerById: (merchantId: string, customerId: string) => Promise<CustomerDTO>;
  updateCustomer: (
    merchantId: string,
    customerId: string,
    data: Partial<CreateCustomerDTO>,
  ) => Promise<CustomerDTO>;
}

/**
 * Factory creating customer controller handlers with injectable service dependencies.
 */
export function createCustomersController(
  service: CustomersServiceDeps = {
    createCustomer: (merchantId, data) => createCustomer(merchantId, data),
    listCustomers: (merchantId, options) => listCustomers(merchantId, options),
    getCustomerById: (merchantId, customerId) => getCustomerById(merchantId, customerId),
    updateCustomer: (merchantId, customerId, data) => updateCustomer(merchantId, customerId, data),
  },
) {
  async function createCustomerHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const created = await service.createCustomer(merchantId, req.body as CreateCustomerDTO);
      res.status(201).json({ status: 'ok', data: created });
    } catch (error) {
      next(error);
    }
  }

  async function listCustomersHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const { page, limit } = req.query as unknown as ListCustomersOptions;
      const result = await service.listCustomers(merchantId, { page, limit });
      res.status(200).json({ status: 'ok', data: result });
    } catch (error) {
      next(error);
    }
  }

  async function getCustomerHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const customer = await service.getCustomerById(merchantId, req.params.id);
      res.status(200).json({ status: 'ok', data: customer });
    } catch (error) {
      next(error);
    }
  }

  async function updateCustomerHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const updated = await service.updateCustomer(
        merchantId,
        req.params.id,
        req.body as Partial<CreateCustomerDTO>,
      );
      res.status(200).json({ status: 'ok', data: updated });
    } catch (error) {
      next(error);
    }
  }

  return {
    createCustomerHandler,
    listCustomersHandler,
    getCustomerHandler,
    updateCustomerHandler,
  };
}

const defaultController = createCustomersController();

export const createCustomerHandler = defaultController.createCustomerHandler;
export const listCustomersHandler = defaultController.listCustomersHandler;
export const getCustomerHandler = defaultController.getCustomerHandler;
export const updateCustomerHandler = defaultController.updateCustomerHandler;
