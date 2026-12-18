/**
 * @file src/modules/dashboard/dashboard.controller.ts
 * @summary Controller handling merchant analytics and dashboard metrics endpoints.
 * 
 * Purpose:
 *   [Step 98] Handles GET /api/v1/dashboard/stats and returns aggregated financial totals
 *   scoped strictly to the authenticated merchantId.
 * 
 * Inputs:
 *   - Express Request with authenticated merchant context (`req.user`).
 * 
 * Outputs:
 *   - Express JSON response with DashboardStatsDTO.
 * 
 * Interacting Modules:
 *   - Invokes dashboard.service.ts.
 *   - Bound in dashboard.routes.ts.
 */

import { NextFunction, Request, Response } from 'express';
import { resolveAuthenticatedMerchantId } from '../../middleware/auth.middleware.js';
import { DashboardStatsDTO, getDashboardStats } from './dashboard.service.js';

export interface DashboardServiceDeps {
  getDashboardStats: (merchantId: string) => Promise<DashboardStatsDTO>;
}

export function createDashboardController(
  service: DashboardServiceDeps = {
    getDashboardStats: (merchantId) => getDashboardStats(merchantId),
  },
) {
  async function getDashboardStatsHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const merchantId = resolveAuthenticatedMerchantId(req);
      const stats = await service.getDashboardStats(merchantId);
      res.status(200).json({ status: 'ok', data: stats });
    } catch (error) {
      next(error);
    }
  }

  return {
    getDashboardStatsHandler,
  };
}

const defaultController = createDashboardController();
export const getDashboardStatsHandler = defaultController.getDashboardStatsHandler;
