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
  exportPaymentsCsv,
  PaymentCsvExportFilter,
} from './payments.service.js';

export interface PaymentsServiceDeps {
  assignPaymentToInvoice: (
    merchantId: string,
    paymentId: string,
    targetInvoiceId: string,
  ) => Promise<AssignPaymentResultDTO>;
  exportPaymentsCsv?: (
    merchantId: string,
    filter?: PaymentCsvExportFilter,
  ) => Promise<string>;
}

export function createPaymentsController(
  service: PaymentsServiceDeps = {
    assignPaymentToInvoice: (merchantId, paymentId, targetInvoiceId) =>
      assignPaymentToInvoice(merchantId, paymentId, targetInvoiceId),
    exportPaymentsCsv: (merchantId, filter) => exportPaymentsCsv(merchantId, filter),
  },
) {
  const runExportPaymentsCsv =
    service.exportPaymentsCsv ??
    ((merchantId: string, filter?: PaymentCsvExportFilter) =>
      exportPaymentsCsv(merchantId, filter));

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

  async function exportPaymentsCsvHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const query = req.query as PaymentCsvExportFilter;
      const filter: PaymentCsvExportFilter = {};
      if (query.from) filter.from = query.from;
      if (query.to) filter.to = query.to;
      if (query.assetCode) filter.assetCode = query.assetCode;
      if (query.matchResult) filter.matchResult = query.matchResult;

      const csv = await runExportPaymentsCsv(merchantId, filter);

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="payments-export.csv"');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(csv);
    } catch (error) {
      next(error);
    }
  }

  return {
    assignPaymentHandler,
    exportPaymentsCsvHandler,
  };
}

const defaultController = createPaymentsController();
export const assignPaymentHandler = defaultController.assignPaymentHandler;
export const exportPaymentsCsvHandler = defaultController.exportPaymentsCsvHandler;
