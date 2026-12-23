/**
 * @file test/auth.test.ts
 * @summary Unit and integration tests for merchant tenant isolation and auth drivers.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request, Response, NextFunction } from 'express';
import {
  ApiKeyAuthProvider,
  SupabaseAuthProvider,
  getAuthProvider,
  createTestJwt,
  DEV_AUTH_USER_ID,
  DEV_MERCHANT_EMAIL,
} from '../src/modules/auth/auth.service.js';
import { IAuthProvider, AuthContext } from '../src/modules/auth/auth.interface.js';
import { envConfig } from '../src/config/env.js';
import { prisma } from '../src/config/prisma.js';
import {
  extractCredentials,
  createAuthMiddleware,
  authMiddleware,
} from '../src/middleware/auth.middleware.js';
import { createApp } from '../src/server.js';

describe('Step 31: Pluggable IAuthProvider Interface & AuthContext', () => {
  it('should verify ApiKeyAuthProvider implements IAuthProvider contract', () => {
    const provider: IAuthProvider = new ApiKeyAuthProvider();
    expect(provider.mode).toBe('api_key');
    expect(typeof provider.authenticate).toBe('function');
    expect(typeof provider.verifyApiKey).toBe('function');
    expect(typeof provider.verifyToken).toBe('function');
  });

  it('should type-check AuthContext structure', () => {
    const context: AuthContext = {
      authUserId: 'user-123',
      email: 'merchant@example.com',
      merchantId: 'merchant-456',
      role: 'merchant',
    };

    expect(context.authUserId).toBe('user-123');
    expect(context.email).toBe('merchant@example.com');
    expect(context.merchantId).toBe('merchant-456');
    expect(context.role).toBe('merchant');
  });
});

describe('Step 32: ApiKeyAuthProvider Implementation', () => {
  const mockPrisma = {
    merchant: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as unknown as typeof prisma;

  const provider = new ApiKeyAuthProvider(mockPrisma);

  it('should authenticate valid DEV_API_KEY returning dev context instantly without database dependency', async () => {
    const devKey = envConfig.DEV_API_KEY;
    expect(devKey).toBeDefined();

    const result = await provider.verifyApiKey(devKey!);
    expect(result).not.toBeNull();
    expect(result?.authUserId).toBe(DEV_AUTH_USER_ID);
    expect(result?.email).toBe(DEV_MERCHANT_EMAIL);
    expect(result?.role).toBe('merchant');
  });

  it('should authenticate via universal authenticate() method using apiKey or token', async () => {
    const devKey = envConfig.DEV_API_KEY!;

    // Passing apiKey property
    const res1 = await provider.authenticate({ apiKey: devKey });
    expect(res1?.authUserId).toBe(DEV_AUTH_USER_ID);

    // Passing token property (Bearer token containing API key)
    const res2 = await provider.authenticate({ token: devKey });
    expect(res2?.authUserId).toBe(DEV_AUTH_USER_ID);

    // Empty credentials return null
    const res3 = await provider.authenticate({});
    expect(res3).toBeNull();
  });

  it('should reject invalid, malformed, or empty API keys', async () => {
    expect(await provider.verifyApiKey('wrong-key')).toBeNull();
    expect(await provider.verifyApiKey('')).toBeNull();
    expect(await provider.verifyApiKey('   ')).toBeNull();
    // @ts-expect-error Testing non-string input
    expect(await provider.verifyApiKey(null)).toBeNull();
    // @ts-expect-error Testing non-string input
    expect(await provider.verifyApiKey(undefined)).toBeNull();
  });

  it('should resolve registered merchant by authUserId when present in database', async () => {
    const mockMerchant = {
      id: 'm-uuid-12345',
      authUserId: 'custom-merchant-api-key-99',
      name: 'Custom Merchant LLC',
      email: 'custom@merchant.com',
      businessName: 'Custom Merchant LLC',
      walletAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const customPrisma = {
      merchant: {
        findUnique: vi.fn().mockResolvedValue(mockMerchant),
      },
    } as unknown as typeof prisma;

    const customProvider = new ApiKeyAuthProvider(customPrisma);
    const result = await customProvider.verifyApiKey('custom-merchant-api-key-99');

    expect(result).not.toBeNull();
    expect(result?.authUserId).toBe('custom-merchant-api-key-99');
    expect(result?.merchantId).toBe('m-uuid-12345');
    expect(result?.email).toBe('custom@merchant.com');
  });
});

describe('Step 33: SupabaseAuthProvider JWT Verification', () => {
  const jwtSecret = 'test-supabase-jwt-secret-at-least-32-chars';
  const mockPrisma = {
    merchant: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as unknown as typeof prisma;

  const provider = new SupabaseAuthProvider({ jwtSecret }, mockPrisma);

  it('should verify a valid HS256 Supabase JWT and extract claims', async () => {
    const token = createTestJwt(
      {
        sub: 'supa-user-uuid-123',
        email: 'alice@supabase.io',
        role: 'authenticated',
        exp: Math.floor(Date.now() / 1000) + 3600, // 1 hour in the future
      },
      jwtSecret,
    );

    const result = await provider.verifyToken(token);
    expect(result).not.toBeNull();
    expect(result?.authUserId).toBe('supa-user-uuid-123');
    expect(result?.email).toBe('alice@supabase.io');
    expect(result?.role).toBe('authenticated');
  });

  it('should support Authorization header with Bearer prefix', async () => {
    const token = createTestJwt(
      {
        sub: 'supa-bearer-user',
        email: 'bearer@supabase.io',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      jwtSecret,
    );

    const result = await provider.authenticate({ token: `Bearer ${token}` });
    expect(result).not.toBeNull();
    expect(result?.authUserId).toBe('supa-bearer-user');
  });

  it('should reject expired tokens', async () => {
    const expiredToken = createTestJwt(
      {
        sub: 'expired-user',
        email: 'expired@supabase.io',
        exp: Math.floor(Date.now() / 1000) - 120, // 2 minutes ago
      },
      jwtSecret,
    );

    const result = await provider.verifyToken(expiredToken);
    expect(result).toBeNull();
  });

  it('should reject tokens signed with a different secret', async () => {
    const wrongSecretToken = createTestJwt(
      {
        sub: 'tampered-user',
        email: 'tampered@supabase.io',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      'attacker-different-secret-key-1234',
    );

    const result = await provider.verifyToken(wrongSecretToken);
    expect(result).toBeNull();
  });

  it('should reject malformed or non-JWT tokens', async () => {
    expect(await provider.verifyToken('not.a.valid.jwt.signature')).toBeNull();
    expect(await provider.verifyToken('only-one-part')).toBeNull();
    expect(await provider.verifyToken('')).toBeNull();
  });

  it('should link merchantId when database merchant exists with matching authUserId', async () => {
    const mockMerchant = {
      id: 'merchant-db-id-777',
      authUserId: 'supa-merchant-sub',
      email: 'merchant@domain.com',
      name: 'Registered Merchant',
      businessName: 'Registered LLC',
      walletAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const customPrisma = {
      merchant: {
        findUnique: vi.fn().mockResolvedValue(mockMerchant),
      },
    } as unknown as typeof prisma;

    const customProvider = new SupabaseAuthProvider({ jwtSecret }, customPrisma);
    const token = createTestJwt(
      {
        sub: 'supa-merchant-sub',
        email: 'merchant@domain.com',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      jwtSecret,
    );

    const result = await customProvider.verifyToken(token);
    expect(result?.merchantId).toBe('merchant-db-id-777');
  });
});

describe('Step 34: Authentication Provider Factory (getAuthProvider)', () => {
  const mockPrisma = {
    merchant: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as unknown as typeof prisma;

  it('should instantiate ApiKeyAuthProvider when mode is "api_key" (case-insensitive)', () => {
    const provider1 = getAuthProvider('api_key', mockPrisma);
    expect(provider1).toBeInstanceOf(ApiKeyAuthProvider);
    expect(provider1.mode).toBe('api_key');

    const provider2 = getAuthProvider('API_KEY', mockPrisma);
    expect(provider2).toBeInstanceOf(ApiKeyAuthProvider);
  });

  it('should instantiate SupabaseAuthProvider when mode is "supabase"', () => {
    const provider = getAuthProvider('supabase', mockPrisma, { jwtSecret: 'test-secret' });
    expect(provider).toBeInstanceOf(SupabaseAuthProvider);
    expect(provider.mode).toBe('supabase');
  });

  it('should default to envConfig.AUTH_MODE when called without mode argument', () => {
    const defaultProvider = getAuthProvider(undefined, mockPrisma);
    expect(defaultProvider.mode).toBe(envConfig.AUTH_MODE);
  });

  it('should throw an error for unsupported AUTH_MODE', () => {
    expect(() => getAuthProvider('oauth2', mockPrisma)).toThrow(
      /Unsupported AUTH_MODE: "oauth2"/,
    );
  });
});

describe('Step 35: Credential Extraction & authMiddleware 401 Rejections', () => {
  function createMockReqRes(headers: Record<string, string | string[] | undefined> = {}) {
    const req = {
      headers: { ...headers },
      user: undefined,
    } as unknown as Request;

    let statusCode = 200;
    let responseBody: unknown = null;

    const res = {
      status: vi.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      json: vi.fn((data: unknown) => {
        responseBody = data;
        return res;
      }),
    } as unknown as Response;

    const next = vi.fn() as unknown as NextFunction;

    return { req, res, next, getStatus: () => statusCode, getBody: () => responseBody };
  }

  it('should extract Bearer token and X-API-Key from request headers', () => {
    // Bearer token
    const req1 = { headers: { authorization: 'Bearer my-jwt-token' } } as Request;
    expect(extractCredentials(req1)).toEqual({ token: 'my-jwt-token', apiKey: undefined });

    // Raw Authorization token
    const req2 = { headers: { authorization: 'raw-token-123' } } as Request;
    expect(extractCredentials(req2)).toEqual({ token: 'raw-token-123', apiKey: undefined });

    // X-API-Key header
    const req3 = { headers: { 'x-api-key': 'merchant-key-xyz' } } as Request;
    expect(extractCredentials(req3)).toEqual({ token: undefined, apiKey: 'merchant-key-xyz' });

    // Array header value
    const req4 = { headers: { 'x-api-key': ['key-from-array'] } } as Request;
    expect(extractCredentials(req4)).toEqual({ token: undefined, apiKey: 'key-from-array' });

    // Missing headers
    const req5 = { headers: {} } as Request;
    expect(extractCredentials(req5)).toEqual({ token: undefined, apiKey: undefined });
  });

  it('should reject requests with 401 Unauthorized when auth headers are completely missing', async () => {
    const { req, res, next, getStatus, getBody } = createMockReqRes({});
    const middleware = createAuthMiddleware();

    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(getStatus()).toBe(401);
    expect(getBody()).toMatchObject({
      error: 'Unauthorized',
      message: expect.stringContaining('Missing authentication credentials'),
    });
  });

  it('should reject requests with 401 Unauthorized when credentials fail verification', async () => {
    const mockProvider: IAuthProvider = {
      mode: 'api_key',
      authenticate: vi.fn().mockResolvedValue(null),
      verifyApiKey: vi.fn().mockResolvedValue(null),
      verifyToken: vi.fn().mockResolvedValue(null),
    };

    const { req, res, next, getStatus, getBody } = createMockReqRes({
      'x-api-key': 'invalid-secret-key',
    });

    const middleware = createAuthMiddleware(mockProvider);
    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(getStatus()).toBe(401);
    expect(getBody()).toMatchObject({
      error: 'Unauthorized',
      message: 'Invalid or expired authentication credentials.',
    });
  });
});

describe('Step 36: Context Attachment to req.user & Identity Forwarding', () => {
  function createMockReqRes(headers: Record<string, string | string[] | undefined> = {}) {
    const req = {
      headers: { ...headers },
      user: undefined,
    } as unknown as Request;

    let statusCode = 200;
    let responseBody: unknown = null;

    const res = {
      status: vi.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      json: vi.fn((data: unknown) => {
        responseBody = data;
        return res;
      }),
    } as unknown as Response;

    const next = vi.fn() as unknown as NextFunction;

    return { req, res, next, getStatus: () => statusCode, getBody: () => responseBody };
  }

  it('should attach authenticated context to req.user and call next() on successful API key auth', async () => {
    const expectedContext: AuthContext = {
      authUserId: DEV_AUTH_USER_ID,
      email: DEV_MERCHANT_EMAIL,
      merchantId: 'merchant-test-id',
      role: 'merchant',
    };

    const mockProvider: IAuthProvider = {
      mode: 'api_key',
      authenticate: vi.fn().mockResolvedValue(expectedContext),
      verifyApiKey: vi.fn().mockResolvedValue(expectedContext),
      verifyToken: vi.fn().mockResolvedValue(expectedContext),
    };

    const { req, res, next } = createMockReqRes({
      'x-api-key': envConfig.DEV_API_KEY,
    });

    const middleware = createAuthMiddleware(mockProvider);
    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toBeDefined();
    expect(req.user?.authUserId).toBe(DEV_AUTH_USER_ID);
    expect(req.user?.email).toBe(DEV_MERCHANT_EMAIL);
    expect(req.user?.merchantId).toBe('merchant-test-id');
    expect(req.user?.role).toBe('merchant');
  });

  it('should attach authenticated context to req.user on successful Supabase Bearer token auth', async () => {
    const jwtContext: AuthContext = {
      authUserId: 'supa-user-uuid-999',
      email: 'merchant@supabase.test',
      merchantId: 'db-merchant-999',
      role: 'authenticated',
    };

    const mockProvider: IAuthProvider = {
      mode: 'supabase',
      authenticate: vi.fn().mockResolvedValue(jwtContext),
      verifyApiKey: vi.fn().mockResolvedValue(jwtContext),
      verifyToken: vi.fn().mockResolvedValue(jwtContext),
    };

    const { req, res, next } = createMockReqRes({
      authorization: 'Bearer valid.jwt.token',
    });

    const middleware = createAuthMiddleware(mockProvider);
    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toEqual(jwtContext);
  });
});

describe('Step 39 & 40: Global Express Middleware & Protected Endpoint HTTP Integration', () => {
  const mockPrisma = {
    merchant: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as unknown as typeof prisma;

  let server: http.Server;
  let baseUrl: string;

  let supabaseServer: http.Server;
  let supabaseBaseUrl: string;
  const jwtSecret = 'integration-test-jwt-secret-min-32-chars';

  beforeAll(async () => {
    // 1. Start default API-key mode Express server
    const apiApp = createApp({
      authProvider: new ApiKeyAuthProvider(mockPrisma),
      registerRoutes: (app) => {
        app.get('/api/v1/test-error', () => {
          throw new Error('Simulated unhandled crash');
        });
      },
    });

    await new Promise<void>((resolve) => {
      server = apiApp.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // 2. Start Supabase JWT mode Express server
    const supaApp = createApp({
      authProvider: new SupabaseAuthProvider({ jwtSecret }, mockPrisma),
    });

    await new Promise<void>((resolve) => {
      supabaseServer = supaApp.listen(0, '127.0.0.1', () => {
        const addr = supabaseServer.address() as AddressInfo;
        supabaseBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => supabaseServer.close(() => resolve())),
    ]);
  });

  it('should mount helmet security headers, CORS headers, and expose GET /health (Step 39)', async () => {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { Origin: envConfig.CORS_ORIGIN },
    });

    expect(res.status).toBe(200);
    // Helmet headers
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    // CORS header
    expect(res.headers.get('access-control-allow-origin')).toBe(envConfig.CORS_ORIGIN);

    const data = (await res.json()) as Record<string, unknown>;
    expect(data).toMatchObject({
      status: 'ok',
      service: 'stellar-invoice-api',
      network: envConfig.STELLAR_NETWORK,
      authMode: envConfig.AUTH_MODE,
    });
  });

  it('should route unknown endpoints through notFoundHandler and errorHandler with 404/500 JSON (Step 39)', async () => {
    const notFoundRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    expect(notFoundRes.status).toBe(404);
    const notFoundJson = (await notFoundRes.json()) as Record<string, unknown>;
    expect(notFoundJson).toMatchObject({
      status: 404,
      error: 'Not Found',
    });

    const errRes = await fetch(`${baseUrl}/api/v1/test-error`);
    expect(errRes.status).toBe(500);
    const errJson = (await errRes.json()) as Record<string, unknown>;
    expect(errJson).toMatchObject({
      status: 500,
      error: 'Internal Server Error',
    });
  });

  it('should reject protected GET /api/v1/auth/me with 401 when auth headers are missing (Step 40)', async () => {
    const res = await fetch(`${baseUrl}/api/v1/auth/me`);
    expect(res.status).toBe(401);

    const data = (await res.json()) as Record<string, unknown>;
    expect(data).toMatchObject({
      error: 'Unauthorized',
      message: expect.stringContaining('Missing authentication credentials'),
    });
  });

  it('should reject protected GET /api/v1/auth/me with 401 when X-API-Key or Bearer token is invalid (Step 40)', async () => {
    const badKeyRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': 'wrong-api-key' },
    });
    expect(badKeyRes.status).toBe(401);

    const badBearerRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    expect(badBearerRes.status).toBe(401);
  });

  it('should allow protected GET /api/v1/auth/me with valid DEV_API_KEY and return req.user (Step 40)', async () => {
    const res = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { 'X-API-Key': envConfig.DEV_API_KEY },
    });

    expect(res.status).toBe(200);
    const data = (await res.json()) as { status: string; user: AuthContext };
    expect(data.status).toBe('ok');
    expect(data.user).toMatchObject({
      authUserId: DEV_AUTH_USER_ID,
      email: DEV_MERCHANT_EMAIL,
      merchantId: DEV_AUTH_USER_ID,
      role: 'merchant',
    });

    // Also ensure default authMiddleware export exists
    expect(typeof authMiddleware).toBe('function');
  });

  it('should enforce Supabase JWT auth on GET /api/v1/auth/me (reject invalid/expired with 401, accept valid JWT)', async () => {
    // Missing token -> 401
    const noTokenRes = await fetch(`${supabaseBaseUrl}/api/v1/auth/me`);
    expect(noTokenRes.status).toBe(401);

    // Tampered token -> 401
    const tamperedJwt = createTestJwt(
      { sub: 'attacker', exp: Math.floor(Date.now() / 1000) + 3600 },
      'wrong-secret-key-000000000000000',
    );
    const badJwtRes = await fetch(`${supabaseBaseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${tamperedJwt}` },
    });
    expect(badJwtRes.status).toBe(401);

    // Valid JWT -> 200
    const validJwt = createTestJwt(
      {
        sub: 'supa-integration-user',
        email: 'merchant@stellar.test',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      jwtSecret,
    );
    const okRes = await fetch(`${supabaseBaseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${validJwt}` },
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { status: string; user: AuthContext };
    expect(okJson.user.authUserId).toBe('supa-integration-user');
    expect(okJson.user.email).toBe('merchant@stellar.test');
  });
});

describe('Step 100: End-to-End Multi-Tenant Invoice Isolation Verification', () => {
  it('tenant isolation: merchant A cannot access, view, or cancel invoices of merchant B', async () => {
    const merchantAId = '11111111-1111-4111-8111-111111111111';
    const merchantBId = '22222222-2222-4222-8222-222222222222';
    const merchantBInvoiceId = '77777777-7777-4777-8777-777777777777';

    const authProvider: IAuthProvider = {
      mode: 'api_key',
      authenticate: vi.fn(async ({ apiKey }) => {
        if (apiKey === 'key-a') {
          return { authUserId: 'auth-a', email: 'a@test.io', merchantId: merchantAId, role: 'merchant' };
        }
        if (apiKey === 'key-b') {
          return { authUserId: 'auth-b', email: 'b@test.io', merchantId: merchantBId, role: 'merchant' };
        }
        return null;
      }),
      verifyApiKey: vi.fn().mockResolvedValue(null),
      verifyToken: vi.fn().mockResolvedValue(null),
    };

    const { NotFoundError } = await import('../src/middleware/errorHandler.middleware.js');
    const app = createApp({
      authProvider,
      invoicesService: {
        createInvoice: vi.fn(),
        listInvoices: vi.fn().mockResolvedValue({
          items: [],
          pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
        }),
        getInvoiceById: vi.fn(async (merchantId: string, id: string) => {
          if (merchantId !== merchantBId || id !== merchantBInvoiceId) {
            throw new NotFoundError('Invoice not found.');
          }
          return {
            id: merchantBInvoiceId,
            merchantId: merchantBId,
            reference: 'INV-B99999',
            amount: '100.0000000',
            amountPaid: '0.0000000',
            assetCode: 'XLM',
            description: 'Merchant B Private Invoice',
            dueDate: new Date(),
            status: 'PENDING',
            createdAt: new Date(),
            updatedAt: new Date(),
          };
        }),
        cancelInvoice: vi.fn(async (merchantId: string) => {
          if (merchantId !== merchantBId) {
            throw new NotFoundError('Invoice not found.');
          }
          throw new Error('Should not be reached by Merchant A');
        }),
        getPublicInvoiceByReference: vi.fn(),
      },
    });

    const isolationServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const url = `http://127.0.0.1:${(isolationServer.address() as AddressInfo).port}`;

    try {
      const viewByA = await fetch(`${url}/api/v1/invoices/${merchantBInvoiceId}`, {
        headers: { 'X-API-Key': 'key-a' },
      });
      expect(viewByA.status).toBe(404);

      const cancelByA = await fetch(`${url}/api/v1/invoices/${merchantBInvoiceId}/cancel`, {
        method: 'POST',
        headers: { 'X-API-Key': 'key-a' },
      });
      expect(cancelByA.status).toBe(404);

      const viewByB = await fetch(`${url}/api/v1/invoices/${merchantBInvoiceId}`, {
        headers: { 'X-API-Key': 'key-b' },
      });
      expect(viewByB.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => isolationServer.close(() => resolve()));
    }
  });
});
