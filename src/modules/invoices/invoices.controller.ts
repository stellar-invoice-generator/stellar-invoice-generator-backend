/**
 * @file src/modules/invoices/invoices.controller.ts
 * @summary Controller handling invoice REST API and public checkout requests.
 * 
 * Purpose:
 *   [Step 59] Maps validated Express requests to invoices.service.ts calls:
 *   - POST /api/v1/invoices
 *   - GET  /api/v1/invoices
 *   - GET  /api/v1/invoices/:id
 *   - POST /api/v1/invoices/:id/cancel
 *   - GET  /api/v1/invoices/public/:reference
 * 
 * Inputs:
 *   - Express Request (authenticated merchant context or public reference param).
 * 
 * Outputs:
 *   - Express JSON response with InvoiceDTO, PaginatedResult<InvoiceDTO>, or PublicInvoiceDTO.
 * 
 * Interacting Modules:
 *   - Invokes invoices.service.ts.
 *   - Bound in invoices.routes.ts.
 */

import { NextFunction, Request, Response } from 'express';
import { resolveAuthenticatedMerchantId } from '../../middleware/auth.middleware.js';
import {
  CreateInvoiceDTO,
  InvoiceDTO,
  PaginatedResult,
  PublicInvoiceDTO,
} from '../../types/index.js';
import {
  cancelInvoice,
  createInvoice,
  getInvoiceById,
  getPublicInvoiceByReference,
  listInvoices,
  ListInvoicesFilter,
} from './invoices.service.js';
import {
  generateInvoiceReceipt,
  InvoiceReceiptResult,
} from './receipt.service.js';

export interface InvoicesServiceDeps {
  createInvoice: (merchantId: string, dto: CreateInvoiceDTO) => Promise<InvoiceDTO>;
  getInvoiceById: (merchantId: string, invoiceId: string) => Promise<InvoiceDTO>;
  listInvoices: (
    merchantId: string,
    filter?: ListInvoicesFilter,
  ) => Promise<PaginatedResult<InvoiceDTO>>;
  cancelInvoice: (merchantId: string, invoiceId: string) => Promise<InvoiceDTO>;
  getPublicInvoiceByReference: (reference: string) => Promise<PublicInvoiceDTO>;
  generateInvoiceReceipt?: (
    merchantId: string,
    invoiceId: string,
  ) => Promise<InvoiceReceiptResult>;
}

/**
 * Factory creating invoice controller handlers with injectable service dependencies.
 */
export function createInvoicesController(
  service: InvoicesServiceDeps = {
    createInvoice: (merchantId, dto) => createInvoice(merchantId, dto),
    getInvoiceById: (merchantId, invoiceId) => getInvoiceById(merchantId, invoiceId),
    listInvoices: (merchantId, filter) => listInvoices(merchantId, filter),
    cancelInvoice: (merchantId, invoiceId) => cancelInvoice(merchantId, invoiceId),
    getPublicInvoiceByReference: (reference) => getPublicInvoiceByReference(reference),
  },
) {
  async function createInvoiceHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const created = await service.createInvoice(merchantId, req.body as CreateInvoiceDTO);
      res.status(201).json({ status: 'ok', data: created });
    } catch (error) {
      next(error);
    }
  }

  async function listInvoicesHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const filter = req.query as unknown as ListInvoicesFilter;
      const result = await service.listInvoices(merchantId, filter);
      res.status(200).json({ status: 'ok', data: result });
    } catch (error) {
      next(error);
    }
  }

  async function getInvoiceHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const invoice = await service.getInvoiceById(merchantId, req.params.id);
      res.status(200).json({ status: 'ok', data: invoice });
    } catch (error) {
      next(error);
    }
  }

  async function cancelInvoiceHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const cancelled = await service.cancelInvoice(merchantId, req.params.id);
      res.status(200).json({ status: 'ok', data: cancelled });
    } catch (error) {
      next(error);
    }
  }

  async function getPublicInvoiceHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const publicInvoice = await service.getPublicInvoiceByReference(req.params.reference);
      res.status(200).json({ status: 'ok', data: publicInvoice });
    } catch (error) {
      next(error);
    }
  }

  async function getInvoiceReceiptHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const receiptFn = service.generateInvoiceReceipt ?? generateInvoiceReceipt;
      const receipt = await receiptFn(merchantId, req.params.id);

      res.setHeader('Content-Type', receipt.contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${receipt.filename}"`,
      );
      res.setHeader('Content-Length', String(receipt.buffer.length));
      res.status(200).send(receipt.buffer);
    } catch (error) {
      next(error);
    }
  }

  return {
    createInvoiceHandler,
    listInvoicesHandler,
    getInvoiceHandler,
    cancelInvoiceHandler,
    getPublicInvoiceHandler,
    getInvoiceReceiptHandler,
  };
}

const defaultController = createInvoicesController();

export const createInvoiceHandler = defaultController.createInvoiceHandler;
export const listInvoicesHandler = defaultController.listInvoicesHandler;
export const getInvoiceHandler = defaultController.getInvoiceHandler;
export const cancelInvoiceHandler = defaultController.cancelInvoiceHandler;
export const getPublicInvoiceHandler = defaultController.getPublicInvoiceHandler;
export const getInvoiceReceiptHandler = defaultController.getInvoiceReceiptHandler;
