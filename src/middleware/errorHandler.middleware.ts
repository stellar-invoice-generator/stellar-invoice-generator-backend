/**
 * @file src/middleware/errorHandler.middleware.ts
 * @summary Centralized Express error-handling middleware and typed HTTP error classes.
 * 
 * Purpose:
 *   [Step 38] Catches unhandled errors thrown or forwarded via next(err) across all routes and middleware.
 *   - Formats uniform JSON error responses ({ status, error, message, details?, timestamp }).
 *   - Maps ZodError, malformed JSON SyntaxError, AppError, and Prisma client errors to proper HTTP codes.
 *   - Logs full error details server-side via pino while sanitizing stack traces and internal database
 *     details in production to prevent sensitive information disclosure.
 * 
 * Inputs:
 *   - Error object, Express Request, Response, NextFunction.
 * 
 * Outputs:
 *   - Standardized HTTP JSON error responses (400, 401, 403, 404, 409, 500).
 * 
 * Interacting Modules:
 *   - Uses utils/logger.util.ts and middleware/validate.middleware.ts.
 *   - Mounted as the final error-handling middleware in src/server.ts.
 */

import { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../utils/logger.util.js';
import { formatZodValidationErrors, ValidationErrorDetail } from './validate.middleware.js';

export interface ErrorResponsePayload {
  status: number;
  error: string;
  message: string;
  details?: ValidationErrorDetail[] | Record<string, unknown>;
  stack?: string;
  timestamp: string;
}

export interface ErrorHandlerOptions {
  isProduction?: boolean;
  log?: Pick<typeof logger, 'error' | 'warn'>;
}

const HTTP_ERROR_LABELS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

/**
 * Base application HTTP error carrying status code and optional safe public details.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly isOperational: boolean;
  readonly details?: ValidationErrorDetail[] | Record<string, unknown>;

  constructor(
    statusCode: number,
    message: string,
    details?: ValidationErrorDetail[] | Record<string, unknown>,
    isOperational = true,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.details = details;
    this.isOperational = isOperational;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request', details?: ValidationErrorDetail[] | Record<string, unknown>) {
    super(400, message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized') {
    super(401, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden') {
    super(403, message);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(404, message);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', details?: Record<string, unknown>) {
    super(409, message, details);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service unavailable', details?: Record<string, unknown>) {
    super(503, message, details);
  }
}

interface PrismaLikeError extends Error {
  code?: string;
  meta?: Record<string, unknown>;
  clientVersion?: string;
}

function isPrismaError(err: unknown): err is PrismaLikeError {
  if (!(err instanceof Error)) {
    return false;
  }
  const maybePrisma = err as PrismaLikeError;
  return (
    err.name.startsWith('PrismaClient') ||
    (typeof maybePrisma.code === 'string' && /^P\d{4}$/.test(maybePrisma.code))
  );
}

function isMalformedJsonError(err: unknown): err is SyntaxError & { status: number } {
  return (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status?: number }).status === 400 &&
    'body' in err
  );
}

interface NormalizedErrorResult {
  status: number;
  message: string;
  details?: ValidationErrorDetail[] | Record<string, unknown>;
  isInternal: boolean;
}

function normalizeError(err: unknown): NormalizedErrorResult {
  if (err instanceof AppError) {
    return {
      status: err.statusCode,
      message: err.message,
      details: err.details,
      isInternal: err.statusCode >= 500,
    };
  }

  if (err instanceof ZodError) {
    return {
      status: 400,
      message: 'Validation failed',
      details: formatZodValidationErrors(err),
      isInternal: false,
    };
  }

  if (isMalformedJsonError(err)) {
    return {
      status: 400,
      message: 'Malformed JSON request body',
      isInternal: false,
    };
  }

  if (isPrismaError(err)) {
    switch (err.code) {
      case 'P2002':
        return {
          status: 409,
          message: 'A record with this unique value already exists.',
          isInternal: false,
        };
      case 'P2025':
        return {
          status: 404,
          message: 'Requested record was not found.',
          isInternal: false,
        };
      case 'P2003':
        return {
          status: 400,
          message: 'Invalid reference to a related resource.',
          isInternal: false,
        };
      default:
        // Never expose raw Prisma schema/query errors to API consumers
        return {
          status: 500,
          message: 'A database error occurred while processing the request.',
          isInternal: true,
        };
    }
  }

  if (err instanceof Error) {
    return {
      status: 500,
      message: err.message || 'Internal server error',
      isInternal: true,
    };
  }

  return {
    status: 500,
    message: 'Internal server error',
    isInternal: true,
  };
}

/**
 * Step 38: Factory creating the centralized Express error handler middleware.
 * Supports dependency injection of environment mode and logger for testing.
 */
export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorRequestHandler {
  const isProduction = options.isProduction ?? process.env.NODE_ENV === 'production';
  const log = options.log ?? logger;

  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const normalized = normalizeError(err);
    const { status, isInternal } = normalized;

    const logPayload = {
      err,
      statusCode: status,
      method: req.method,
      path: req.originalUrl || req.url,
    };

    if (status >= 500) {
      log.error(logPayload, 'Unhandled server error');
    } else {
      log.warn(logPayload, 'Client request error');
    }

    // Mask internal/database messages and stack traces in production
    const publicMessage =
      isProduction && isInternal
        ? 'An unexpected internal server error occurred.'
        : normalized.message;

    const payload: ErrorResponsePayload = {
      status,
      error: HTTP_ERROR_LABELS[status] || (status >= 500 ? 'Internal Server Error' : 'Error'),
      message: publicMessage,
      timestamp: new Date().toISOString(),
    };

    if (normalized.details) {
      payload.details = normalized.details;
    }

    if (!isProduction && err instanceof Error && err.stack) {
      payload.stack = err.stack;
    }

    res.status(status).json(payload);
  };
}

/**
 * Catch-all middleware for unmatched API routes.
 */
export const notFoundHandler: RequestHandler = (req: Request, _res: Response, next: NextFunction): void => {
  next(new NotFoundError(`Route not found: ${req.method} ${req.originalUrl || req.url}`));
};

/**
 * Default centralized Express error-handling middleware.
 */
export const errorHandler: ErrorRequestHandler = createErrorHandler();
