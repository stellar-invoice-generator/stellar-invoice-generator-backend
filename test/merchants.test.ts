/**
 * @file test/merchants.test.ts
 * @summary Unit and validation tests for Merchant schemas and service operations.
 */

import { describe, it, expect, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import {
  MerchantProfileSchema,
  UpdateWalletSchema,
  UpdateMerchantProfileSchema,
} from '../src/schemas/index.js';
import { getProfile } from '../src/modules/merchants/merchants.service.js';
import { BadRequestError, NotFoundError } from '../src/middleware/errorHandler.middleware.js';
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
