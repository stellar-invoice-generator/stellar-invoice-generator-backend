/**
 * @file src/modules/subscriptions/subscriptions.controller.ts
 * @summary Controller handling recurring subscription REST API requests.
 *
 * Purpose:
 *   Maps validated Express requests to subscriptions.service.ts calls:
 *   - POST /api/v1/subscriptions
 *   - GET  /api/v1/subscriptions
 *   - GET  /api/v1/subscriptions/:id
 *   - POST /api/v1/subscriptions/:id/pause
 *   - POST /api/v1/subscriptions/:id/resume
 *   - POST /api/v1/subscriptions/:id/cancel
 */

import { NextFunction, Request, Response } from 'express';
import { resolveAuthenticatedMerchantId } from '../../middleware/auth.middleware.js';
import {
  CreateSubscriptionDTO,
  PaginatedResult,
  SubscriptionDTO,
} from '../../types/index.js';
import {
  cancelSubscription,
  createSubscription,
  getSubscriptionById,
  listSubscriptions,
  ListSubscriptionsFilter,
  pauseSubscription,
  resumeSubscription,
} from './subscriptions.service.js';

export interface SubscriptionsServiceDeps {
  createSubscription: (
    merchantId: string,
    dto: CreateSubscriptionDTO,
  ) => Promise<SubscriptionDTO>;
  listSubscriptions: (
    merchantId: string,
    filter?: ListSubscriptionsFilter,
  ) => Promise<PaginatedResult<SubscriptionDTO>>;
  getSubscriptionById: (
    merchantId: string,
    subscriptionId: string,
  ) => Promise<SubscriptionDTO>;
  pauseSubscription: (
    merchantId: string,
    subscriptionId: string,
  ) => Promise<SubscriptionDTO>;
  resumeSubscription: (
    merchantId: string,
    subscriptionId: string,
  ) => Promise<SubscriptionDTO>;
  cancelSubscription: (
    merchantId: string,
    subscriptionId: string,
  ) => Promise<SubscriptionDTO>;
}

/**
 * Factory creating subscription controller handlers with injectable service dependencies.
 */
export function createSubscriptionsController(
  service: SubscriptionsServiceDeps = {
    createSubscription: (merchantId, dto) => createSubscription(merchantId, dto),
    listSubscriptions: (merchantId, filter) => listSubscriptions(merchantId, filter),
    getSubscriptionById: (merchantId, subscriptionId) =>
      getSubscriptionById(merchantId, subscriptionId),
    pauseSubscription: (merchantId, subscriptionId) =>
      pauseSubscription(merchantId, subscriptionId),
    resumeSubscription: (merchantId, subscriptionId) =>
      resumeSubscription(merchantId, subscriptionId),
    cancelSubscription: (merchantId, subscriptionId) =>
      cancelSubscription(merchantId, subscriptionId),
  },
) {
  async function createSubscriptionHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const created = await service.createSubscription(
        merchantId,
        req.body as CreateSubscriptionDTO,
      );
      res.status(201).json({ status: 'ok', data: created });
    } catch (error) {
      next(error);
    }
  }

  async function listSubscriptionsHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const filter = req.query as unknown as ListSubscriptionsFilter;
      const result = await service.listSubscriptions(merchantId, filter);
      res.status(200).json({ status: 'ok', data: result });
    } catch (error) {
      next(error);
    }
  }

  async function getSubscriptionHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const subscription = await service.getSubscriptionById(
        merchantId,
        req.params.id,
      );
      res.status(200).json({ status: 'ok', data: subscription });
    } catch (error) {
      next(error);
    }
  }

  async function pauseSubscriptionHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const paused = await service.pauseSubscription(merchantId, req.params.id);
      res.status(200).json({ status: 'ok', data: paused });
    } catch (error) {
      next(error);
    }
  }

  async function resumeSubscriptionHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const resumed = await service.resumeSubscription(merchantId, req.params.id);
      res.status(200).json({ status: 'ok', data: resumed });
    } catch (error) {
      next(error);
    }
  }

  async function cancelSubscriptionHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const cancelled = await service.cancelSubscription(
        merchantId,
        req.params.id,
      );
      res.status(200).json({ status: 'ok', data: cancelled });
    } catch (error) {
      next(error);
    }
  }

  return {
    createSubscriptionHandler,
    listSubscriptionsHandler,
    getSubscriptionHandler,
    pauseSubscriptionHandler,
    resumeSubscriptionHandler,
    cancelSubscriptionHandler,
  };
}

const defaultController = createSubscriptionsController();

export const createSubscriptionHandler =
  defaultController.createSubscriptionHandler;
export const listSubscriptionsHandler =
  defaultController.listSubscriptionsHandler;
export const getSubscriptionHandler = defaultController.getSubscriptionHandler;
export const pauseSubscriptionHandler =
  defaultController.pauseSubscriptionHandler;
export const resumeSubscriptionHandler =
  defaultController.resumeSubscriptionHandler;
export const cancelSubscriptionHandler =
  defaultController.cancelSubscriptionHandler;
