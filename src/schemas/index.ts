/**
 * @file src/schemas/index.ts
 * @summary Zod validation schemas for API request validation and payload verification.
 * 
 * Purpose:
 *   Provides runtime validation schemas for invoices, merchant setup, customer profiles,
 *   and Stellar address formats (G... 56 chars).
 * 
 * Inputs / Outputs:
 *   - Inputs: Unvalidated raw JSON or request bodies.
 *   - Outputs: Parsed, type-safe validated DTOs or Zod validation errors.
 * 
 * Interacting Modules:
 *   - Used by src/middleware/validate.middleware.ts for request body validation.
 *   - Used by controllers across modules (invoices, merchants, customers).
 */

import { z } from 'zod';
import { isValidStellarAddress } from '../utils/stellarAddress.util.js';
import { toDecimal } from '../utils/amount.util.js';
import {
  INVOICE_STATUSES,
  SUBSCRIPTION_CADENCES,
  SUBSCRIPTION_STATUSES,
} from '../types/index.js';

export const StellarAddressSchema = z
  .string()
  .regex(/^G[A-Z2-7]{55}$/, 'Invalid Stellar public address format (must start with G and be 56 characters)')
  .refine(isValidStellarAddress, 'Invalid Stellar public address checksum');

export const UuidParamSchema = z.object({
  id: z.string().uuid('Invalid UUID parameter'),
});

export const InvoiceReferenceParamSchema = z.object({
  reference: z.string().trim().min(3, 'Invoice reference is required').max(28),
});

export const InvoiceItemSchema = z.object({
  description: z.string().trim().min(1, 'Line item description is required').max(255),
  quantity: z.number().int().positive('Line item quantity must be a positive integer'),
  unitPrice: z
    .string()
    .regex(/^\d+(\.\d{1,7})?$/, 'Unit price must be a valid decimal string with up to 7 decimal places')
    .refine((val) => toDecimal(val).gt(0), 'Unit price must be greater than 0'),
});

export const CreateInvoiceSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    amount: z
      .string()
      .regex(/^\d+(\.\d{1,7})?$/, 'Amount must be a valid decimal string with up to 7 decimal places')
      .refine((val) => toDecimal(val).gt(0), 'Invoice amount must be greater than 0'),
    assetCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{1,12}$/, 'Asset code must be 1-12 alphanumeric characters'),
    assetIssuer: StellarAddressSchema.optional().nullable(),
    description: z.string().trim().min(1, 'Invoice description is required').max(255),
    dueDate: z.string().datetime(),
    items: z.array(InvoiceItemSchema).optional(),
  })
  .superRefine((data, ctx) => {
    const isNative = data.assetCode === 'XLM' || data.assetCode === 'NATIVE';
    if (!isNative && !data.assetIssuer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['assetIssuer'],
        message: `assetIssuer is required for non-native asset "${data.assetCode}"`,
      });
    }
  });

export const MerchantProfileSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  email: z.string().trim().email('Invalid email address'),
  businessName: z.string().trim().min(1, 'Business name is required').max(150),
  walletAddress: StellarAddressSchema,
});

export const UpdateMerchantProfileSchema = MerchantProfileSchema.partial();

export const UpdateWalletSchema = z.object({
  walletAddress: StellarAddressSchema,
});

export type MerchantProfileInput = z.infer<typeof MerchantProfileSchema>;
export type UpdateWalletInput = z.infer<typeof UpdateWalletSchema>;

export const CreateCustomerSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required').max(100),
  email: z.string().trim().toLowerCase().email('Invalid customer email address'),
  phone: z.string().trim().max(30).optional(),
});

export const UpdateCustomerSchema = CreateCustomerSchema.partial();

export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const ListInvoicesQuerySchema = PaginationQuerySchema.extend({
  status: z.enum(INVOICE_STATUSES).optional(),
});

export type CreateCustomerInput = z.infer<typeof CreateCustomerSchema>;
export type UpdateCustomerInput = z.infer<typeof UpdateCustomerSchema>;
export type PaginationQueryInput = z.infer<typeof PaginationQuerySchema>;
export type ListInvoicesQueryInput = z.infer<typeof ListInvoicesQuerySchema>;
export type CreateInvoiceInput = z.infer<typeof CreateInvoiceSchema>;

export const PaymentRecordSchema = z.object({
  txHash: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Stellar transaction hash must be 64 hexadecimal characters'),
  operationIndex: z.number().int().nonnegative('Operation index must be a non-negative integer'),
  senderAddress: StellarAddressSchema,
  amount: z.string().regex(/^\d+(\.\d{1,7})?$/, 'Amount must be a valid decimal string with up to 7 decimal places'),
  assetCode: z.string().min(1).max(12),
  assetIssuer: StellarAddressSchema.optional().nullable(),
  memoReceived: z.string().max(28).optional().nullable(),
  ledger: z.union([z.bigint(), z.number().int().positive(), z.string().regex(/^\d+$/)]),
  timestamp: z.string().datetime(),
});

export const AssignPaymentSchema = z.object({
  invoiceId: z.string().uuid('Invalid target invoice UUID'),
});

export type AssignPaymentInput = z.infer<typeof AssignPaymentSchema>;

export const CreateSubscriptionSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    cadence: z.enum(SUBSCRIPTION_CADENCES),
    amount: z
      .string()
      .regex(/^\d+(\.\d{1,7})?$/, 'Amount must be a valid decimal string with up to 7 decimal places')
      .refine((val) => toDecimal(val).gt(0), 'Subscription amount must be greater than 0'),
    assetCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{1,12}$/, 'Asset code must be 1-12 alphanumeric characters'),
    assetIssuer: StellarAddressSchema.optional().nullable(),
    description: z.string().trim().min(1, 'Subscription description is required').max(255),
    dueDays: z.number().int().min(1, 'dueDays must be at least 1').max(90, 'dueDays must be at most 90').default(7),
    startDate: z.string().datetime().optional(),
  })
  .superRefine((data, ctx) => {
    const isNative = data.assetCode === 'XLM' || data.assetCode === 'NATIVE';
    if (!isNative && !data.assetIssuer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['assetIssuer'],
        message: `assetIssuer is required for non-native asset "${data.assetCode}"`,
      });
    }
  });

export const ListSubscriptionsQuerySchema = PaginationQuerySchema.extend({
  status: z.enum(SUBSCRIPTION_STATUSES).optional(),
  cadence: z.enum(SUBSCRIPTION_CADENCES).optional(),
});

export type CreateSubscriptionInput = z.infer<typeof CreateSubscriptionSchema>;
export type ListSubscriptionsQueryInput = z.infer<typeof ListSubscriptionsQuerySchema>;

