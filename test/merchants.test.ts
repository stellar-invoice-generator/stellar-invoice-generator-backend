/**
 * @file test/merchants.test.ts
 * @summary Unit and validation tests for Merchant schemas and service operations.
 */

import { describe, it, expect, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import {
  MerchantProfileSchema,
  UpdateWalletSchema,
  UpdateMerchantProfileSchema,
} from '../src/schemas/index.js';
import {
  getProfile,
  updateWalletAddress,
} from '../src/modules/merchants/merchants.service.js';
import { createMerchantsController } from '../src/modules/merchants/merchants.controller.js';
import {
  BadRequestError,
  NotFoundError,
  UnauthorizedError,
} from '../src/middleware/errorHandler.middleware.js';
import { prisma } from '../src/config/prisma.js';

describe('Step 41: MerchantProfileSchema & UpdateWalletSchema Validation', () => {
  const validKeypair = Keypair.random();

  it('should validate valid merchant profile creation payloads', () => {
    const input = {
      name: '  Alice Vance  ',
      email: 'alice@stellarshop.io',
      businessName: 'Stellar Shop LLC',
      walletAddress: validKeypair.publicKey(),
    };

    const parsed = MerchantProfileSchema.parse(input);
    expect(parsed.name).toBe('Alice Vance');
    expect(parsed.email).toBe('alice@stellarshop.io');
    expect(parsed.businessName).toBe('Stellar Shop LLC');
    expect(parsed.walletAddress).toBe(validKeypair.publicKey());
  });

  it('should validate UpdateWalletSchema for valid Stellar G... public keys', () => {
    const parsed = UpdateWalletSchema.parse({
      walletAddress: validKeypair.publicKey(),
    });

    expect(parsed.walletAddress).toBe(validKeypair.publicKey());
  });

  it('should strictly reject Stellar secret seeds (S...) in both MerchantProfileSchema and UpdateWalletSchema', () => {
    const secretSeed = validKeypair.secret();

    expect(() =>
      MerchantProfileSchema.parse({
        name: 'Alice',
        email: 'alice@stellarshop.io',
        businessName: 'Stellar Shop LLC',
        walletAddress: secretSeed,
      }),
    ).toThrow(/Invalid Stellar public address/);

    expect(() =>
      UpdateWalletSchema.parse({
        walletAddress: secretSeed,
      }),
    ).toThrow(/Invalid Stellar public address/);
  });

  it('should reject corrupted StrKey checksums and invalid email addresses', () => {
    const pub = validKeypair.publicKey();
    const lastChar = pub.slice(-1);
    const corruptedAddress = pub.slice(0, -1) + (lastChar === 'A' ? 'B' : 'A');

    expect(() =>
      UpdateWalletSchema.parse({
        walletAddress: corruptedAddress,
      }),
    ).toThrow(/Invalid Stellar public address checksum/);

    expect(() =>
      MerchantProfileSchema.parse({
        name: 'Alice',
        email: 'not-an-email',
        businessName: 'Stellar Shop LLC',
        walletAddress: pub,
      }),
    ).toThrow(/Invalid email address/);

    // Missing required walletAddress
    expect(() => UpdateWalletSchema.parse({})).toThrow();

    // Partial profile updates allowed via UpdateMerchantProfileSchema
    const partial = UpdateMerchantProfileSchema.parse({ businessName: 'Renamed LLC' });
    expect(partial.businessName).toBe('Renamed LLC');
    expect(partial.walletAddress).toBeUndefined();
  });
});

describe('Step 42: Merchants Service - getProfile(merchantId)', () => {
  const sampleMerchant = {
    id: '11111111-1111-4111-8111-111111111111',
    authUserId: 'auth-alice-01',
    name: 'Alice Vance',
    email: 'alice@stellarshop.io',
    businessName: 'Stellar Shop LLC',
    walletAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    createdAt: new Date('2026-11-01T10:00:00Z'),
    updatedAt: new Date('2026-11-01T10:00:00Z'),
  };

  it('should return sanitized MerchantDTO when merchant exists', async () => {
    const findUnique = vi.fn().mockResolvedValue(sampleMerchant);
    const mockPrisma = { merchant: { findUnique } } as unknown as typeof prisma;

    const profile = await getProfile(sampleMerchant.id, mockPrisma);

    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: sampleMerchant.id },
    });
    expect(profile).toEqual(sampleMerchant);
  });

  it('should throw NotFoundError (404) when merchant record does not exist', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const mockPrisma = { merchant: { findUnique } } as unknown as typeof prisma;

    await expect(
      getProfile('22222222-2222-4222-8222-222222222222', mockPrisma),
    ).rejects.toThrow(NotFoundError);
  });

  it('should throw BadRequestError (400) when merchantId is empty or blank', async () => {
    const findUnique = vi.fn();
    const mockPrisma = { merchant: { findUnique } } as unknown as typeof prisma;

    await expect(getProfile('', mockPrisma)).rejects.toThrow(BadRequestError);
    await expect(getProfile('   ', mockPrisma)).rejects.toThrow(BadRequestError);
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('Step 43: Merchants Service - updateWalletAddress(merchantId, newAddress)', () => {
  const merchantId = '11111111-1111-4111-8111-111111111111';
  const existingMerchant = {
    id: merchantId,
    authUserId: 'auth-alice-01',
    name: 'Alice Vance',
    email: 'alice@stellarshop.io',
    businessName: 'Stellar Shop LLC',
    walletAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    createdAt: new Date('2026-11-01T10:00:00Z'),
    updatedAt: new Date('2026-11-01T10:00:00Z'),
  };

  it('should update merchant walletAddress when valid G... StrKey address is provided', async () => {
    const newWallet = Keypair.random().publicKey();
    const updatedRecord = { ...existingMerchant, walletAddress: newWallet };

    const findUnique = vi.fn().mockResolvedValue(existingMerchant);
    const update = vi.fn().mockResolvedValue(updatedRecord);
    const mockPrisma = { merchant: { findUnique, update } } as unknown as typeof prisma;

    const result = await updateWalletAddress(merchantId, newWallet, mockPrisma);

    expect(findUnique).toHaveBeenCalledWith({ where: { id: merchantId } });
    expect(update).toHaveBeenCalledWith({
      where: { id: merchantId },
      data: { walletAddress: newWallet },
    });
    expect(result.walletAddress).toBe(newWallet);
  });

  it('should throw BadRequestError with Security violation if a secret seed (S...) is provided', async () => {
    const secret = Keypair.random().secret();
    const findUnique = vi.fn();
    const update = vi.fn();
    const mockPrisma = { merchant: { findUnique, update } } as unknown as typeof prisma;

    await expect(updateWalletAddress(merchantId, secret, mockPrisma)).rejects.toThrow(BadRequestError);
    await expect(updateWalletAddress(merchantId, secret, mockPrisma)).rejects.toThrow(
      /Security violation.*private secret key/,
    );
    expect(findUnique).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when newAddress has invalid format or checksum', async () => {
    const mockPrisma = {
      merchant: { findUnique: vi.fn(), update: vi.fn() },
    } as unknown as typeof prisma;

    await expect(updateWalletAddress(merchantId, 'INVALID_KEY', mockPrisma)).rejects.toThrow(
      BadRequestError,
    );
    await expect(updateWalletAddress('', Keypair.random().publicKey(), mockPrisma)).rejects.toThrow(
      BadRequestError,
    );
  });

  it('should throw NotFoundError when merchant does not exist', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const update = vi.fn();
    const mockPrisma = { merchant: { findUnique, update } } as unknown as typeof prisma;

    await expect(
      updateWalletAddress(merchantId, Keypair.random().publicKey(), mockPrisma),
    ).rejects.toThrow(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('Step 44: Merchants Controller (getMerchantProfile & updateMerchantWallet)', () => {
  function createControllerMock(overrides: Partial<Request> = {}) {
    const req = {
      user: {
        authUserId: 'auth-alice-01',
        email: 'alice@stellarshop.io',
        merchantId: '11111111-1111-4111-8111-111111111111',
        role: 'merchant',
      },
      body: {},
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

  const sampleProfile = {
    id: '11111111-1111-4111-8111-111111111111',
    authUserId: 'auth-alice-01',
    name: 'Alice Vance',
    email: 'alice@stellarshop.io',
    businessName: 'Stellar Shop LLC',
    walletAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it('should handle GET profile and return 200 JSON with MerchantDTO', async () => {
    const mockService = {
      getProfile: vi.fn().mockResolvedValue(sampleProfile),
      updateWalletAddress: vi.fn(),
    };
    const controller = createMerchantsController(mockService);
    const { req, res, next, getStatus, getBody } = createControllerMock();

    await controller.getMerchantProfile(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(mockService.getProfile).toHaveBeenCalledWith(sampleProfile.id);
    expect(getStatus()).toBe(200);
    expect(getBody()).toEqual({ status: 'ok', data: sampleProfile });
  });

  it('should handle PUT wallet and return 200 JSON with updated MerchantDTO', async () => {
    const newWallet = Keypair.random().publicKey();
    const updatedProfile = { ...sampleProfile, walletAddress: newWallet };
    const mockService = {
      getProfile: vi.fn(),
      updateWalletAddress: vi.fn().mockResolvedValue(updatedProfile),
    };
    const controller = createMerchantsController(mockService);
    const { req, res, next, getStatus, getBody } = createControllerMock({
      body: { walletAddress: newWallet },
    });

    await controller.updateMerchantWallet(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(mockService.updateWalletAddress).toHaveBeenCalledWith(sampleProfile.id, newWallet);
    expect(getStatus()).toBe(200);
    expect(getBody()).toEqual({ status: 'ok', data: updatedProfile });
  });

  it('should forward UnauthorizedError to next() if req.user.merchantId is missing', async () => {
    const mockService = {
      getProfile: vi.fn(),
      updateWalletAddress: vi.fn(),
    };
    const controller = createMerchantsController(mockService);
    const { req, res, next } = createControllerMock({ user: undefined });

    await controller.getMerchantProfile(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    const err = (next as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(mockService.getProfile).not.toHaveBeenCalled();
  });

  it('should forward service errors (e.g. NotFoundError) cleanly to next()', async () => {
    const mockService = {
      getProfile: vi.fn().mockRejectedValue(new NotFoundError('Merchant profile not found.')),
      updateWalletAddress: vi.fn(),
    };
    const controller = createMerchantsController(mockService);
    const { req, res, next } = createControllerMock();

    await controller.getMerchantProfile(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect((next as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBeInstanceOf(NotFoundError);
  });
});
