/**
 * @file src/modules/auth/auth.controller.ts
 * @summary HTTP request handlers for merchant authentication and active session inspection.
 * 
 * Purpose:
 *   Returns the authenticated merchant context attached by authMiddleware on protected routes.
 * 
 * Inputs:
 *   - Express Request (with populated req.user).
 * 
 * Outputs:
 *   - JSON response containing authenticated merchant identity details.
 * 
 * Interacting Modules:
 *   - Bound to endpoints in auth.routes.ts.
 */

import { Request, Response } from 'express';
import { UnauthorizedError } from '../../middleware/errorHandler.middleware.js';

/**
 * GET /api/v1/auth/me
 * Returns the currently authenticated merchant/user context attached by authMiddleware.
 */
export function getMe(req: Request, res: Response): void {
  if (!req.user) {
    throw new UnauthorizedError('Authentication context missing from request.');
  }

  res.status(200).json({
    status: 'ok',
    user: req.user,
  });
}
