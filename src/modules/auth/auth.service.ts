/**
 * @file src/modules/auth/auth.service.ts
 * @summary Authentication business logic, ApiKeyAuthProvider, SupabaseAuthProvider, and provider factory.
 * 
 * Purpose:
 *   [Step 32] Implements ApiKeyAuthProvider checking DEV_API_KEY for local development
 *   and registered merchant API keys in the database.
 *   [Step 33] Implements SupabaseAuthProvider for HS256 JWT verification and claims extraction.
 *   [Step 34] Implements getAuthProvider() factory switching based on AUTH_MODE.
 * 
 * Inputs:
 *   - API keys or tokens from request headers (X-API-Key, Authorization).
 * 
 * Outputs:
 *   - Verified AuthContext containing merchant identity.
 * 
 * Interacting Modules:
 *   - Implements IAuthProvider from auth.interface.ts.
 *   - Uses config/env.ts (envConfig.DEV_API_KEY, envConfig.AUTH_MODE, etc.).
 *   - Uses config/prisma.ts (prisma) to resolve existing merchant records.
 */

import crypto from 'node:crypto';
import { AuthContext, AuthCredentials, IAuthProvider } from './auth.interface.js';
import { envConfig } from '../../config/env.js';
import { prisma } from '../../config/prisma.js';
import { logger } from '../../utils/logger.util.js';

export const DEV_AUTH_USER_ID = 'dev-admin-user';
export const DEV_MERCHANT_EMAIL = 'dev@stellarinvoice.local';

/**
 * Step 32: ApiKeyAuthProvider
 * Authenticates requests via API keys:
 * 1. Matches envConfig.DEV_API_KEY in local/development mode for zero-dependency bootstrap.
 * 2. Matches registered merchants in PostgreSQL by authUserId.
 */
export class ApiKeyAuthProvider implements IAuthProvider {
  readonly mode = 'api_key' as const;
  private readonly client: typeof prisma;

  constructor(client: typeof prisma = prisma) {
    this.client = client;
  }

  /**
   * Universal credential verification method checking either apiKey or Bearer token.
   */
  async authenticate(credentials: AuthCredentials): Promise<AuthContext | null> {
    const key = credentials.apiKey || credentials.token;
    if (!key) {
      return null;
    }
    return this.verifyApiKey(key);
  }

  /**
   * Verifies an API key string against DEV_API_KEY and database merchants.
   */
  async verifyApiKey(apiKey: string): Promise<AuthContext | null> {
    if (!apiKey || typeof apiKey !== 'string' || apiKey.trim() === '') {
      return null;
    }

    const trimmedKey = apiKey.trim();

    // 1. Check DEV_API_KEY for local development bypass
    const devKey = envConfig.DEV_API_KEY;
    if (devKey && trimmedKey === devKey) {
      return {
        authUserId: DEV_AUTH_USER_ID,
        email: DEV_MERCHANT_EMAIL,
        merchantId: DEV_AUTH_USER_ID,
        role: 'merchant',
      };
    }

    // 2. Check database for merchant matching authUserId = apiKey
    try {
      const merchant = await this.client.merchant.findUnique({
        where: { authUserId: trimmedKey },
      });

      if (merchant) {
        return {
          authUserId: merchant.authUserId,
          email: merchant.email,
          merchantId: merchant.id,
          role: 'merchant',
        };
      }
    } catch (err) {
      logger.debug({ err }, 'Database error during API key verification');
    }

    return null;
  }

  /**
   * In API key mode, tokens passed as Bearer tokens are treated as API keys.
   */
  async verifyToken(token: string): Promise<AuthContext | null> {
    return this.verifyApiKey(token);
  }
}

export interface SupabaseAuthProviderOptions {
  jwtSecret?: string;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
}

/**
 * Step 33: SupabaseAuthProvider
 * Authenticates requests via Supabase Auth JWT tokens:
 * 1. Validates HS256 JWT signature using SUPABASE_JWT_SECRET.
 * 2. Validates token expiration (exp claim).
 * 3. Extracts subject (sub) mapping to Merchant.authUserId.
 * 4. Resolves merchant record from database.
 */
export class SupabaseAuthProvider implements IAuthProvider {
  readonly mode = 'supabase' as const;
  private readonly jwtSecret: string | undefined;
  private readonly supabaseUrl: string | undefined;
  private readonly client: typeof prisma;

  constructor(options: SupabaseAuthProviderOptions = {}, client: typeof prisma = prisma) {
    this.jwtSecret = options.jwtSecret || envConfig.SUPABASE_JWT_SECRET;
    this.supabaseUrl = options.supabaseUrl || envConfig.SUPABASE_URL;
    this.client = client;
  }

  /**
   * Universal credential verification method checking either token or apiKey.
   */
  async authenticate(credentials: AuthCredentials): Promise<AuthContext | null> {
    const token = credentials.token || credentials.apiKey;
    if (!token) {
      return null;
    }
    return this.verifyToken(token);
  }

  /**
   * In Supabase mode, API keys are treated as bearer tokens.
   */
  async verifyApiKey(apiKey: string): Promise<AuthContext | null> {
    return this.verifyToken(apiKey);
  }

  /**
   * Verifies an HS256 Supabase JWT token and extracts merchant identity claims.
   */
  async verifyToken(token: string): Promise<AuthContext | null> {
    if (!token || typeof token !== 'string' || token.trim() === '') {
      return null;
    }

    const cleanToken = token.startsWith('Bearer ') ? token.slice(7).trim() : token.trim();
    const parts = cleanToken.split('.');
    if (parts.length !== 3) {
      return null;
    }

    const [headerB64, payloadB64, signatureB64] = parts;

    // 1. Decode and validate header
    let header: { alg?: string; typ?: string };
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }

    if (header.alg !== 'HS256') {
      logger.warn({ alg: header.alg }, 'Unsupported JWT algorithm in SupabaseAuthProvider; expected HS256');
      return null;
    }

    // 2. Cryptographic signature verification using timingSafeEqual
    if (this.jwtSecret) {
      try {
        const expectedSig = crypto
          .createHmac('sha256', this.jwtSecret)
          .update(`${headerB64}.${payloadB64}`)
          .digest('base64url');

        const sigBuffer = Buffer.from(signatureB64);
        const expectedSigBuffer = Buffer.from(expectedSig);

        if (
          sigBuffer.length !== expectedSigBuffer.length ||
          !crypto.timingSafeEqual(sigBuffer, expectedSigBuffer)
        ) {
          return null;
        }
      } catch (err) {
        logger.debug({ err }, 'JWT signature verification error');
        return null;
      }
    }

    // 3. Decode payload and check claims
    let payload: { sub?: string; email?: string; exp?: number; role?: string };
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }

    if (!payload.sub) {
      return null;
    }

    // Expiration check (exp is in seconds)
    if (payload.exp !== undefined) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (nowSeconds >= payload.exp) {
        return null;
      }
    }

    // 4. Resolve merchant from database by authUserId = payload.sub
    let merchantId: string | null = null;
    try {
      const merchant = await this.client.merchant.findUnique({
        where: { authUserId: payload.sub },
      });
      if (merchant) {
        merchantId = merchant.id;
      }
    } catch (err) {
      logger.debug({ err }, 'Could not resolve DB merchant for Supabase sub');
    }

    return {
      authUserId: payload.sub,
      email: payload.email || `${payload.sub}@supabase.auth`,
      merchantId,
      role: payload.role || 'authenticated',
    };
  }
}

/**
 * Step 34: Authentication Provider Factory
 * Resolves and instantiates the configured auth provider ('api_key' or 'supabase')
 * based on AUTH_MODE environment variable or explicit argument.
 * 
 * @param mode Optional mode override ('api_key' | 'supabase')
 * @param client Optional PrismaClient override (for testing)
 * @param options Optional provider options (e.g. custom jwtSecret)
 * @returns Instantiated IAuthProvider implementation
 */
export function getAuthProvider(
  mode?: string,
  client: typeof prisma = prisma,
  options?: SupabaseAuthProviderOptions,
): IAuthProvider {
  const targetMode = (mode || envConfig.AUTH_MODE).toLowerCase();

  switch (targetMode) {
    case 'api_key':
      return new ApiKeyAuthProvider(client);
    case 'supabase':
      return new SupabaseAuthProvider(options, client);
    default:
      throw new Error(`Unsupported AUTH_MODE: "${mode}". Expected "api_key" or "supabase".`);
  }
}

/**
 * Test helper to generate a signed HS256 JWT token for Supabase testing.
 */
export function createTestJwt(
  payload: { sub: string; email?: string; exp?: number; role?: string },
  secret: string,
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${signature}`;
}
