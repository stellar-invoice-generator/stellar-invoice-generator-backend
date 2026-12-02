/**
 * @file src/modules/auth/auth.routes.ts
 * @summary Route definitions for merchant authentication endpoints.
 * 
 * Purpose:
 *   Registers Express router endpoints for auth operations:
 *   - GET /api/v1/auth/me (protected by authMiddleware)
 * 
 * Inputs:
 *   - HTTP requests mapped from src/server.ts.
 * 
 * Outputs:
 *   - Configured Express Router instance.
 * 
 * Interacting Modules:
 *   - Uses middleware/auth.middleware.ts and auth.controller.ts.
 */

import { Router } from 'express';
import { IAuthProvider } from './auth.interface.js';
import { createAuthMiddleware } from '../../middleware/auth.middleware.js';
import { getMe } from './auth.controller.js';

/**
 * Factory creating the auth router with optional custom IAuthProvider (for testing).
 */
export function createAuthRouter(authProvider?: IAuthProvider): Router {
  const router = Router();
  const guard = createAuthMiddleware(authProvider);

  router.get('/me', guard, getMe);

  return router;
}

export const authRouter: Router = createAuthRouter();
