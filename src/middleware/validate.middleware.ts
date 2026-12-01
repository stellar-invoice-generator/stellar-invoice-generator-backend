/**
 * @file src/middleware/validate.middleware.ts
 * @summary Request payload validation middleware powered by Zod.
 * 
 * Purpose:
 *   [Step 37] Validates request body, query params, or route params against supplied Zod schemas.
 *   Replaces the validated request segment with parsed, type-safe data (applying defaults/transforms)
 *   or responds with a formatted HTTP 400 Bad Request payload containing field-level error details.
 * 
 * Inputs:
 *   - Zod schema and Express Request (body / query / params).
 * 
 * Outputs:
 *   - Calls next() with parsed data attached, or sends HTTP 400 JSON error response.
 * 
 * Interacting Modules:
 *   - Consumes schemas from src/schemas/index.ts.
 *   - Applied to API routes across modules (auth, merchants, customers, invoices, webhooks).
 */

import { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, ZodTypeAny } from 'zod';

export type ValidationTarget = 'body' | 'query' | 'params';

export interface ValidationErrorDetail {
  field: string;
  message: string;
  code: string;
}

/**
 * Formats a ZodError into a uniform array of field-level validation issues.
 */
export function formatZodValidationErrors(error: ZodError): ValidationErrorDetail[] {
  return error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : 'root',
    message: issue.message,
    code: issue.code,
  }));
}

/**
 * Shared factory creating Express validation middleware for a given request property.
 */
function createValidator(target: ValidationTarget, schema: ZodTypeAny): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req[target]);

    if (!result.success) {
      res.status(400).json({
        status: 400,
        error: 'Bad Request',
        message: `Request ${target} validation failed`,
        details: formatZodValidationErrors(result.error),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    (req as unknown as Record<ValidationTarget, unknown>)[target] = result.data;
    next();
  };
}

/**
 * Step 37: Validates `req.body` against the supplied Zod schema.
 */
export function validateBody(schema: ZodTypeAny): RequestHandler {
  return createValidator('body', schema);
}

/**
 * Validates `req.query` against the supplied Zod schema.
 */
export function validateQuery(schema: ZodTypeAny): RequestHandler {
  return createValidator('query', schema);
}

/**
 * Validates `req.params` against the supplied Zod schema.
 */
export function validateParams(schema: ZodTypeAny): RequestHandler {
  return createValidator('params', schema);
}
