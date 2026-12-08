/**
 * @file src/middleware/rateLimit.middleware.ts
 * @summary Rate limiting middleware for public checkout and API endpoints.
 * 
 * Purpose:
 *   [Step 61] Protects unauthenticated endpoints (such as public invoice reference lookups)
 *   and merchant API routes against brute-force reference enumeration, DDoS, and scraping.
 * 
 * Inputs:
 *   - Client IP address and endpoint route.
 * 
 * Outputs:
 *   - Next middleware execution or HTTP 429 Too Many Requests response with RateLimit headers.
 * 
 * Interacting Modules:
 *   - Utilizes express-rate-limit configured via environment settings or test overrides.
 *   - Applied in modules/invoices/invoices.routes.ts and server.ts.
 */

import { RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';

export interface RateLimiterOptions {
  windowMs?: number;
  max?: number;
  message?: string;
}

/**
 * Factory creating a rate-limiting Express middleware with configurable window and limit.
 */
export function createRateLimiter(options: RateLimiterOptions = {}): RequestHandler {
  const windowMs = options.windowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
  const max = options.max ?? Number(process.env.RATE_LIMIT_MAX_REQUESTS || 100);
  const message =
    options.message ?? 'Too many requests from this IP, please try again later.';

  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      status: 429,
      error: 'Too Many Requests',
      message,
    },
  }) as unknown as RequestHandler;
}

/**
 * Default rate limiter for public checkout endpoints (GET /api/v1/invoices/public/:reference).
 */
export const publicCheckoutRateLimiter: RequestHandler = createRateLimiter();
