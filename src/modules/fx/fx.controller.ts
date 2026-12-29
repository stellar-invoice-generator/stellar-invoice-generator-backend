/**
 * @file src/modules/fx/fx.controller.ts
 * @summary Express controller for live Fiat-to-Crypto FX quote endpoints.
 *
 * Purpose:
 *   Maps validated GET /api/v1/fx/quote query parameters to FxService.getQuote().
 *
 * Inputs:
 *   - Express Request with validated query params: fiat, amount, asset.
 *
 * Outputs:
 *   - 200 OK JSON response with FxConversionQuote payload.
 *
 * Interacting Modules:
 *   - Invokes modules/fx/fx.service.ts.
 *   - Bound in modules/fx/fx.routes.ts.
 */

import { NextFunction, Request, Response } from 'express';
import {
  defaultFxService,
  FiatCurrency,
  FxAssetCode,
  FxServiceDeps,
} from './fx.service.js';

export function createFxController(service: FxServiceDeps = defaultFxService) {
  async function getFxQuoteHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const query = req.query as unknown as {
        fiat: FiatCurrency;
        amount: string;
        asset: FxAssetCode;
      };

      const quote = await service.getQuote({
        fiatCurrency: query.fiat,
        fiatAmount: query.amount,
        assetCode: query.asset,
      });

      res.status(200).json({ status: 'ok', data: quote });
    } catch (error) {
      next(error);
    }
  }

  return {
    getFxQuoteHandler,
  };
}

const defaultController = createFxController();

export const getFxQuoteHandler = defaultController.getFxQuoteHandler;
