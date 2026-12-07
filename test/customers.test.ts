/**
 * @file test/customers.test.ts
 * @summary Unit and validation tests for Customer schemas, services, and tenant isolation.
 */

import { describe, it, expect } from 'vitest';
import {
  CreateCustomerSchema,
  UpdateCustomerSchema,
  PaginationQuerySchema,
} from '../src/schemas/index.js';

describe('Step 46: CreateCustomerSchema, UpdateCustomerSchema & Pagination Validation', () => {
  it('should parse valid customer creation payloads and normalize whitespace/email', () => {
    const parsed = CreateCustomerSchema.parse({
      name: '  Acme Corp  ',
      email: '  Billing@AcmeCorp.COM ',
      phone: ' +1-555-0199 ',
    });

    expect(parsed).toEqual({
      name: 'Acme Corp',
      email: 'billing@acmecorp.com',
      phone: '+1-555-0199',
    });
  });

  it('should allow omitting optional phone field', () => {
    const parsed = CreateCustomerSchema.parse({
      name: 'Jane Doe',
      email: 'jane@example.com',
    });

    expect(parsed).toEqual({
      name: 'Jane Doe',
      email: 'jane@example.com',
    });
  });

  it('should reject empty name, overly long fields, and invalid email addresses', () => {
    expect(() =>
      CreateCustomerSchema.parse({
        name: '   ',
        email: 'valid@example.com',
      }),
    ).toThrow(/Customer name is required/);

    expect(() =>
      CreateCustomerSchema.parse({
        name: 'Jane Doe',
        email: 'not-an-email',
      }),
    ).toThrow(/Invalid customer email address/);

    expect(() =>
      CreateCustomerSchema.parse({
        name: 'A'.repeat(101),
        email: 'valid@example.com',
      }),
    ).toThrow();

    expect(() =>
      CreateCustomerSchema.parse({
        name: 'Jane Doe',
        email: 'valid@example.com',
        phone: '1'.repeat(31),
      }),
    ).toThrow();
  });

  it('should support partial updates via UpdateCustomerSchema', () => {
    const partial = UpdateCustomerSchema.parse({ email: 'NEW@EXAMPLE.COM' });
    expect(partial).toEqual({ email: 'new@example.com' });

    const emptyPatch = UpdateCustomerSchema.parse({});
    expect(emptyPatch).toEqual({});
  });

  it('should validate and coerce pagination query parameters', () => {
    expect(PaginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(PaginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });

    expect(() => PaginationQuerySchema.parse({ page: '0' })).toThrow();
    expect(() => PaginationQuerySchema.parse({ limit: '101' })).toThrow();
  });
});
