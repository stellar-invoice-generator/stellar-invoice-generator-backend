/**
 * @file test/middleware.test.ts
 * @summary Unit tests for Zod validation middleware and centralized error handling middleware.
 */

import { describe, it, expect, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';
import {
  validateBody,
  validateQuery,
  validateParams,
} from '../src/middleware/validate.middleware.js';
import {
  AppError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  createErrorHandler,
  notFoundHandler,
} from '../src/middleware/errorHandler.middleware.js';

function createMockReqRes(overrides: Partial<Request> = {}) {
  const req = {
    method: 'POST',
    url: '/api/v1/test',
    originalUrl: '/api/v1/test',
    body: {},
    query: {},
    params: {},
    ...overrides,
  } as unknown as Request;

  let statusCode = 200;
  let body: unknown = null;

  const res = {
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((data: unknown) => {
      body = data;
      return res;
    }),
  } as unknown as Response;

  const next = vi.fn() as unknown as NextFunction;

  return { req, res, next, getStatus: () => statusCode, getBody: () => body };
}

describe('Step 37: Zod Validation Middleware (validateBody / validateQuery / validateParams)', () => {
  const sampleBodySchema = z.object({
    amount: z.string().regex(/^\d+(\.\d{1,7})?$/, 'Must be valid decimal'),
    assetCode: z.string().min(1).default('XLM'),
    description: z.string().trim().min(1),
  });

  it('should pass valid req.body, apply Zod defaults/transforms, and call next()', () => {
    const { req, res, next } = createMockReqRes({
      body: {
        amount: '50.0000000',
        description: '  Web Design Invoice  ',
        unexpectedExtraField: 'should-be-stripped',
      },
    });

    const middleware = validateBody(sampleBodySchema);
    middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body).toEqual({
      amount: '50.0000000',
      assetCode: 'XLM',
      description: 'Web Design Invoice',
    });
  });

  it('should return 400 Bad Request with field-level details when req.body fails validation', () => {
    const { req, res, next, getStatus, getBody } = createMockReqRes({
      body: {
        amount: 'not-a-number',
        description: '',
      },
    });

    const middleware = validateBody(sampleBodySchema);
    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(getStatus()).toBe(400);
    expect(getBody()).toMatchObject({
      status: 400,
      error: 'Bad Request',
      message: 'Request body validation failed',
      details: expect.arrayContaining([
        expect.objectContaining({
          field: 'amount',
          message: 'Must be valid decimal',
        }),
        expect.objectContaining({
          field: 'description',
        }),
      ]),
    });
  });

  it('should validate req.query and req.params cleanly using shared validator', () => {
    const querySchema = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(20),
    });
    const paramsSchema = z.object({
      id: z.string().uuid('Invalid UUID parameter'),
    });

    // Valid query coercion
    const queryMock = createMockReqRes({ query: { limit: '15' } as Request['query'] });
    validateQuery(querySchema)(queryMock.req, queryMock.res, queryMock.next);
    expect(queryMock.next).toHaveBeenCalledTimes(1);
    expect(queryMock.req.query).toEqual({ limit: 15 });

    // Invalid route param
    const paramMock = createMockReqRes({ params: { id: 'not-a-uuid' } });
    validateParams(paramsSchema)(paramMock.req, paramMock.res, paramMock.next);
    expect(paramMock.next).not.toHaveBeenCalled();
    expect(paramMock.getStatus()).toBe(400);
    expect(paramMock.getBody()).toMatchObject({
      status: 400,
      message: 'Request params validation failed',
      details: [expect.objectContaining({ field: 'id', message: 'Invalid UUID parameter' })],
    });
  });
});

describe('Step 38: Centralized Error Handling Middleware', () => {
  const createSilentLogger = () => ({
    error: vi.fn(),
    warn: vi.fn(),
  });

  it('should handle typed AppError subclasses with matching HTTP status codes', () => {
    const log = createSilentLogger();
    const handler = createErrorHandler({ isProduction: false, log });

    const cases = [
      { err: new BadRequestError('Invalid parameter'), expectedStatus: 400, label: 'Bad Request' },
      { err: new UnauthorizedError('Auth required'), expectedStatus: 401, label: 'Unauthorized' },
      { err: new ForbiddenError('Tenant access denied'), expectedStatus: 403, label: 'Forbidden' },
      { err: new NotFoundError('Invoice not found'), expectedStatus: 404, label: 'Not Found' },
      { err: new ConflictError('Duplicate reference'), expectedStatus: 409, label: 'Conflict' },
    ];

    for (const tc of cases) {
      const { req, res, next, getStatus, getBody } = createMockReqRes();
      handler(tc.err, req, res, next);

      expect(getStatus()).toBe(tc.expectedStatus);
      expect(getBody()).toMatchObject({
        status: tc.expectedStatus,
        error: tc.label,
        message: tc.err.message,
      });
    }

    expect(log.warn).toHaveBeenCalledTimes(cases.length);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('should map ZodError forwarded to next(err) to HTTP 400 with formatted details', () => {
    const log = createSilentLogger();
    const handler = createErrorHandler({ isProduction: true, log });
    const { req, res, next, getStatus, getBody } = createMockReqRes();

    let zodErr: ZodError | null = null;
    try {
      z.object({ email: z.string().email() }).parse({ email: 'bad' });
    } catch (e) {
      zodErr = e as ZodError;
    }

    handler(zodErr, req, res, next);

    expect(getStatus()).toBe(400);
    expect(getBody()).toMatchObject({
      status: 400,
      error: 'Bad Request',
      message: 'Validation failed',
      details: [expect.objectContaining({ field: 'email' })],
    });
  });

  it('should map malformed JSON SyntaxError to HTTP 400', () => {
    const log = createSilentLogger();
    const handler = createErrorHandler({ isProduction: true, log });
    const { req, res, next, getStatus, getBody } = createMockReqRes();

    const jsonErr = Object.assign(new SyntaxError('Unexpected token } in JSON'), {
      status: 400,
      body: '{bad}',
    });

    handler(jsonErr, req, res, next);

    expect(getStatus()).toBe(400);
    expect(getBody()).toMatchObject({
      status: 400,
      error: 'Bad Request',
      message: 'Malformed JSON request body',
    });
  });

  it('should map Prisma error codes cleanly without exposing raw SQL details', () => {
    const log = createSilentLogger();
    const handler = createErrorHandler({ isProduction: true, log });

    // P2002 Unique constraint -> 409
    const p2002 = Object.assign(new Error('Unique constraint failed on the fields: (`reference`)'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
    });
    const mock1 = createMockReqRes();
    handler(p2002, mock1.req, mock1.res, mock1.next);
    expect(mock1.getStatus()).toBe(409);
    expect((mock1.getBody() as { message: string }).message).not.toContain('reference');

    // P2025 Record not found -> 404
    const p2025 = Object.assign(new Error('Record to update not found.'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2025',
    });
    const mock2 = createMockReqRes();
    handler(p2025, mock2.req, mock2.res, mock2.next);
    expect(mock2.getStatus()).toBe(404);

    // P2003 Foreign key failure -> 400
    const p2003 = Object.assign(new Error('Foreign key constraint failed'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2003',
    });
    const mock3 = createMockReqRes();
    handler(p2003, mock3.req, mock3.res, mock3.next);
    expect(mock3.getStatus()).toBe(400);

    // Unknown DB initialization / connection error -> 500 sanitized
    const dbConnErr = Object.assign(
      new Error('Can\'t reach database server at postgresql://user:secret@localhost:5432/db'),
      { name: 'PrismaClientInitializationError' },
    );
    const mock4 = createMockReqRes();
    handler(dbConnErr, mock4.req, mock4.res, mock4.next);
    expect(mock4.getStatus()).toBe(500);
    expect(mock4.getBody()).toMatchObject({
      status: 500,
      error: 'Internal Server Error',
      message: 'An unexpected internal server error occurred.',
    });
    expect(JSON.stringify(mock4.getBody())).not.toContain('secret');
    expect(JSON.stringify(mock4.getBody())).not.toContain('stack');
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('should sanitize stack traces and internal error messages in production mode while preserving them in development', () => {
    const internalErr = new AppError(500, 'postgres://admin:password@db:5432 failed');

    // Production mode: mask message and omit stack
    const prodLog = createSilentLogger();
    const prodHandler = createErrorHandler({ isProduction: true, log: prodLog });
    const prodMock = createMockReqRes();
    prodHandler(internalErr, prodMock.req, prodMock.res, prodMock.next);

    const prodBody = prodMock.getBody() as Record<string, unknown>;
    expect(prodMock.getStatus()).toBe(500);
    expect(prodBody.message).toBe('An unexpected internal server error occurred.');
    expect(prodBody.stack).toBeUndefined();
    expect(prodLog.error).toHaveBeenCalledTimes(1);

    // Development mode: include detailed message & stack for debugging
    const devLog = createSilentLogger();
    const devHandler = createErrorHandler({ isProduction: false, log: devLog });
    const devMock = createMockReqRes();
    devHandler(internalErr, devMock.req, devMock.res, devMock.next);

    const devBody = devMock.getBody() as Record<string, unknown>;
    expect(devMock.getStatus()).toBe(500);
    expect(devBody.message).toBe('postgres://admin:password@db:5432 failed');
    expect(typeof devBody.stack).toBe('string');
  });

  it('should forward NotFoundError from notFoundHandler to next()', () => {
    const { req, res, next } = createMockReqRes({
      method: 'GET',
      originalUrl: '/api/v1/non-existent',
    });

    notFoundHandler(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    const forwardedErr = (next as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(forwardedErr).toBeInstanceOf(NotFoundError);
    expect((forwardedErr as NotFoundError).statusCode).toBe(404);
    expect((forwardedErr as NotFoundError).message).toContain('GET /api/v1/non-existent');
  });
});
