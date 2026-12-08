/**
 * @file src/middleware/auth.middleware.ts
 * @summary Authentication and tenant authorization Express middleware.
 * 
 * Purpose:
 *   [Step 35] Extracts Bearer tokens (`Authorization`) or API keys (`X-API-Key`) from request headers.
 *   Delegates credential verification to the pluggable IAuthProvider.
 *   [Step 36] Attaches authenticated merchant identity context to `req.user`.
 *   Rejects unauthenticated or invalid requests with HTTP 401 Unauthorized.
 * 
 * Inputs:
 *   - Express Request (Authorization or X-API-Key headers).
 * 
 * Outputs:
 *   - Calls next() with populated req.user or yields 401 response.
 * 
 * Interacting Modules:
 *   - Uses getAuthProvider() from modules/auth/auth.service.ts.
 *   - Applied across all protected merchant routes.
 */

import { Request, Response, NextFunction, RequestHandler } from 'express';
import { AuthCredentials, IAuthProvider } from '../modules/auth/auth.interface.js';
import { getAuthProvider } from '../modules/auth/auth.service.js';
import { UnauthorizedError } from './errorHandler.middleware.js';
import { logger } from '../utils/logger.util.js';

/**
 * Extracts and asserts the authenticated merchantId from Express req.user.
 * Throws UnauthorizedError (401) when no authenticated merchant context is present.
 */
export function resolveAuthenticatedMerchantId(req: Request): string {
  const merchantId = req.user?.merchantId;
  if (!merchantId || typeof merchantId !== 'string' || merchantId.trim() === '') {
    throw new UnauthorizedError('Authenticated merchant profile is required.');
  }
  return merchantId;
}

/**
 * Extracts authentication credentials (token or API key) from incoming request headers.
 * Supports:
 * - Authorization: Bearer <token>
 * - Authorization: <token>
 * - X-API-Key: <key>
 * - X-Apikey: <key>
 */
export function extractCredentials(req: Request): AuthCredentials {
  let token: string | undefined;
  let apiKey: string | undefined;

  // Extract from Authorization header
  const authHeader = req.headers.authorization || req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.trim() !== '') {
    const trimmed = authHeader.trim();
    if (trimmed.toLowerCase().startsWith('bearer ')) {
      token = trimmed.slice(7).trim();
    } else {
      token = trimmed;
    }
  }

  // Extract from X-API-Key header
  const rawApiKey = req.headers['x-api-key'] || req.headers['x-apikey'];
  if (typeof rawApiKey === 'string' && rawApiKey.trim() !== '') {
    apiKey = rawApiKey.trim();
  } else if (Array.isArray(rawApiKey) && rawApiKey.length > 0 && typeof rawApiKey[0] === 'string') {
    apiKey = rawApiKey[0].trim();
  }

  return { token, apiKey };
}

/**
 * Factory function creating an Express authentication middleware.
 * Allows dependency injection of a custom IAuthProvider for unit and integration testing.
 * 
 * @param customProvider Optional IAuthProvider instance
 * @returns Express RequestHandler
 */
export function createAuthMiddleware(customProvider?: IAuthProvider): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const credentials = extractCredentials(req);

      // Step 35: Reject if neither token nor apiKey is provided
      if (!credentials.token && !credentials.apiKey) {
        res.status(401).json({
          error: 'Unauthorized',
          message: 'Missing authentication credentials. Provide a Bearer token in the Authorization header or an API key in the X-API-Key header.',
        });
        return;
      }

      const provider = customProvider || getAuthProvider();
      const authContext = await provider.authenticate(credentials);

      // Reject if credentials failed verification
      if (!authContext) {
        res.status(401).json({
          error: 'Unauthorized',
          message: 'Invalid or expired authentication credentials.',
        });
        return;
      }

      // Step 36: Attach authenticated context to Express req.user
      req.user = authContext;

      next();
    } catch (error) {
      logger.error({ error }, 'Unexpected error in authMiddleware');
      res.status(500).json({
        error: 'Internal Server Error',
        message: 'An error occurred during authentication processing.',
      });
    }
  };
}

/**
 * Default singleton instance of authMiddleware using the configured auth provider.
 */
export const authMiddleware: RequestHandler = createAuthMiddleware();
