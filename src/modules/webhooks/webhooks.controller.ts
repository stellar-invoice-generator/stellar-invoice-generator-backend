/**
 * @file src/modules/webhooks/webhooks.controller.ts
 * @summary Express controller for merchant webhook endpoint CRUD, delivery logs, and test ping.
 */

import { NextFunction, Request, Response } from 'express';
import { resolveAuthenticatedMerchantId } from '../../middleware/auth.middleware.js';
import {
  CreatedWebhookEndpointDTO,
  CreateWebhookEndpointDTO,
  WebhookEndpointDTO,
  WebhookEventDTO,
  WebhookEventType,
} from '../../types/index.js';
import {
  deleteWebhookEndpoint,
  DeliverWebhookResult,
  listWebhookEndpoints,
  listWebhookLogs,
  registerWebhookEndpoint,
  sendTestWebhook,
} from './webhooks.service.js';

export interface WebhooksServiceDeps {
  registerWebhookEndpoint: (
    merchantId: string,
    input: CreateWebhookEndpointDTO,
  ) => Promise<CreatedWebhookEndpointDTO>;
  listWebhookEndpoints: (merchantId: string) => Promise<WebhookEndpointDTO[]>;
  deleteWebhookEndpoint: (
    merchantId: string,
    endpointId: string,
  ) => Promise<{ id: string; deleted: true }>;
  listWebhookLogs: (merchantId: string, limit?: number) => Promise<WebhookEventDTO[]>;
  sendTestWebhook: (
    merchantId: string,
    options?: { endpointId?: string; eventType?: WebhookEventType },
  ) => Promise<{
    endpointId: string;
    eventType: WebhookEventType;
    result: DeliverWebhookResult;
  }>;
}

export function createWebhooksController(
  service: WebhooksServiceDeps = {
    registerWebhookEndpoint: (merchantId, input) =>
      registerWebhookEndpoint(merchantId, input),
    listWebhookEndpoints: (merchantId) => listWebhookEndpoints(merchantId),
    deleteWebhookEndpoint: (merchantId, endpointId) =>
      deleteWebhookEndpoint(merchantId, endpointId),
    listWebhookLogs: (merchantId, limit) => listWebhookLogs(merchantId, limit),
    sendTestWebhook: (merchantId, options) => sendTestWebhook(merchantId, options),
  },
) {
  async function createWebhook(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const input = req.body as CreateWebhookEndpointDTO;
      const endpoint = await service.registerWebhookEndpoint(merchantId, input);

      res.status(201).json({
        status: 'ok',
        data: endpoint,
      });
    } catch (error) {
      next(error);
    }
  }

  async function listWebhooks(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const endpoints = await service.listWebhookEndpoints(merchantId);

      res.status(200).json({
        status: 'ok',
        data: endpoints,
      });
    } catch (error) {
      next(error);
    }
  }

  async function removeWebhook(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const { id } = req.params as { id: string };
      const result = await service.deleteWebhookEndpoint(merchantId, id);

      res.status(200).json({
        status: 'ok',
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }

  async function getWebhookLogs(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const rawLimit = Number(req.query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      const logs = await service.listWebhookLogs(merchantId, limit);

      res.status(200).json({
        status: 'ok',
        data: logs,
      });
    } catch (error) {
      next(error);
    }
  }

  async function triggerTestWebhook(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const body = (req.body ?? {}) as {
        endpointId?: string;
        eventType?: WebhookEventType;
      };
      const testResult = await service.sendTestWebhook(merchantId, body);

      res.status(200).json({
        status: 'ok',
        data: testResult,
      });
    } catch (error) {
      next(error);
    }
  }

  return {
    createWebhook,
    listWebhooks,
    removeWebhook,
    getWebhookLogs,
    triggerTestWebhook,
  };
}

const defaultController = createWebhooksController();

export const createWebhook = defaultController.createWebhook;
export const listWebhooks = defaultController.listWebhooks;
export const removeWebhook = defaultController.removeWebhook;
export const getWebhookLogs = defaultController.getWebhookLogs;
export const triggerTestWebhook = defaultController.triggerTestWebhook;
