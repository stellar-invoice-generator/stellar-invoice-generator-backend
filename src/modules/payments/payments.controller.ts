/**
 * @file src/modules/payments/payments.controller.ts
 * @summary Controller handling manual payment assignment requests.
 * 
 * Purpose:
 *   [Step 99] Handles POST /api/v1/payments/:id/assign allowing authenticated merchants
 *   to manually link an unmatched payment to one of their unpaid invoices.
 * 
 * Inputs:
 *   - Express Request (authenticated req.user, params.id, body.invoiceId).
 * 
 * Outputs:
 *   - Express JSON response with AssignPaymentResultDTO.
 * 
 * Interacting Modules:
 *   - Invokes payments.service.ts.
 *   - Bound in payments.routes.ts.
 */

import { NextFunction, Request, Response } from 'express';
import { resolveAuthenticatedMerchantId } from '../../middleware/auth.middleware.js';
import {
  AssignPaymentResultDTO,
  assignPaymentToInvoice,
} from './payments.service.js';

export interface PaymentsServiceDeps {
  assignPaymentToInvoice: (
    merchantId: string,
    paymentId: string,
    targetInvoiceId: string,
  ) => Promise<AssignPaymentResultDTO>;
}

export function createPaymentsController(
  service: PaymentsServiceDeps = {
    assignPaymentToInvoice: (merchantId, paymentId, targetInvoiceId) =>
      assignPaymentToInvoice(merchantId, paymentId, targetInvoiceId),
  },
) {
  async function assignPaymentHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const { invoiceId } = req.body as { invoiceId: string };
      const result = await service.assignPaymentToInvoice(
        merchantId,
        req.params.id,
        invoiceId,
      );
      res.status(200).json({ status: 'ok', data: result });
    } catch (error) {
      next(error);
    }
  }

  return {
    assignPaymentHandler,
  };
}

const defaultController = createPaymentsController();
export const assignPaymentHandler = defaultController.assignPaymentHandler;
