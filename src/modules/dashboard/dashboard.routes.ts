/**
 * @file src/modules/dashboard/dashboard.routes.ts
 * @summary Route definitions for merchant dashboard statistics.
 * 
 * Purpose:
 *   [Step 98] Exposes GET /api/v1/dashboard/stats protected by authMiddleware.
 * 
 * Inputs:
 *   - Authenticated HTTP requests.
 * 
 * Outputs:
 *   - Configured Express Router instance.
 * 
 * Interacting Modules:
 *   - Protected by middleware/auth.middleware.ts.
 *   - Dispatches to dashboard.controller.ts.
 */

import { Router } from 'express';
import { IAuthProvider } from '../auth/auth.interface.js';
import { createAuthMiddleware } from '../../middleware/auth.middleware.js';
import {
  createDashboardController,
  DashboardServiceDeps,
} from './dashboard.controller.js';

export interface CreateDashboardRouterOptions {
  authProvider?: IAuthProvider;
  dashboardService?: DashboardServiceDeps;
}

/**
 * Step 98: Factory creating the dashboard Express router guarded by authMiddleware.
 */
export function createDashboardRouter(options: CreateDashboardRouterOptions = {}): Router {
  const router = Router();
  const guard = createAuthMiddleware(options.authProvider);
  const controller = createDashboardController(options.dashboardService);

  router.use(guard);
  router.get('/stats', controller.getDashboardStatsHandler);

  return router;
}

export const dashboardRouter: Router = createDashboardRouter();
