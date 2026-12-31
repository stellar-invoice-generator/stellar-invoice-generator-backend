/**
 * @file test/notifications.test.ts
 * @summary Unit tests for the pluggable email notification service, templates, reminders job wiring,
 *          and post-settlement fault isolation.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  ConsoleEmailProvider,
  ResendEmailProvider,
  EmailService,
  createEmailProvider,
  renderInvoicePaidTemplate,
  renderInvoiceReminderTemplate,
  buildStellarExplorerTxUrl,
  escapeHtml,
  type IEmailProvider,
  type EmailLogger,
  type FetchLike,
} from '../src/modules/notifications/email.service.js';
import { runRemindersJob } from '../src/jobs/reminders.job.js';
import { processIncomingPayment } from '../src/stellar/listener/listener.service.js';
import type { NormalizedChainPayment } from '../src/stellar/chainReader/chainReader.interface.js';
import { prisma } from '../src/config/prisma.js';

function createMockLogger(): EmailLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

describe('Email Notification Templates', () => {
  it('renders HTML and plain-text templates for invoice.paid with Stellar.expert link and XSS escaping', () => {
    const paidAt = new Date('2026-12-31T06:30:00.000Z');
    const txHash = 'a'.repeat(64);
    const rendered = renderInvoicePaidTemplate({
      to: 'buyer@example.com',
      invoiceId: 'inv-100',
      reference: 'INV-PAID01',
      merchantBusinessName: 'Acme <Stellar> & Co',
      customerName: 'Alice <script>alert(1)</script>',
      amount: '150',
      amountPaid: '150.25',
      assetCode: 'USDC',
      status: 'OVERPAID',
      txHash,
      paidAt,
      network: 'PUBLIC',
    });

    expect(rendered.subject).toContain('INV-PAID01');
    expect(rendered.subject).toContain('150.2500000 USDC');
    expect(rendered.text).toContain('INV-PAID01');
    expect(rendered.text).toContain('Paid (Overpaid)');
    expect(rendered.text).toContain(buildStellarExplorerTxUrl(txHash, 'PUBLIC'));
    expect(rendered.html).toContain('https://stellar.expert/explorer/public/tx/');
    expect(rendered.html).toContain('Acme &lt;Stellar&gt; &amp; Co');
    expect(rendered.html).not.toContain('<script>');
    expect(escapeHtml(`"quoted" & 'single'`)).toBe('&quot;quoted&quot; &amp; &#39;single&#39;');
  });

  it('renders HTML and plain-text templates for invoice.reminder with remaining balance and payment link', () => {
    const dueDate = new Date('2027-01-01T12:00:00.000Z');
    const rendered = renderInvoiceReminderTemplate({
      to: 'buyer@example.com',
      invoiceId: 'inv-200',
      reference: 'INV-REM01',
      merchantBusinessName: 'Nova Labs',
      customerName: 'Bob',
      amount: '100',
      amountPaid: '35.5',
      assetCode: 'XLM',
      dueDate,
      paymentLink: 'web+stellar:pay?destination=GABC&amount=64.5',
    });

    expect(rendered.subject).toBe('Payment Reminder: Invoice INV-REM01 due 2027-01-01');
    expect(rendered.text).toContain('Remaining Balance: 64.5000000 XLM');
    expect(rendered.text).toContain('web+stellar:pay?destination=GABC&amount=64.5');
    expect(rendered.html).toContain('64.5000000 XLM');
    expect(rendered.html).toContain('Pay Invoice Now');
  });
});

describe('Email Providers (ConsoleEmailProvider & ResendEmailProvider)', () => {
  it('ConsoleEmailProvider logs structured email details and returns accepted result', async () => {
    const mockLog = createMockLogger();
    const provider = new ConsoleEmailProvider({ logger: mockLog });

    const res = await provider.send({
      to: 'dev@example.com',
      subject: 'Hello Stellar',
      html: '<p>Hello</p>',
      text: 'Hello',
    });

    expect(res.provider).toBe('console');
    expect(res.accepted).toBe(true);
    expect(res.messageId).toMatch(/^console-/);
    expect(res.to).toEqual(['dev@example.com']);
    expect(mockLog.info).toHaveBeenCalledTimes(1);
  });

  it('ResendEmailProvider posts JSON payload with Bearer token and parses returned message ID', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ id: 're_123456789' }),
    }) as unknown as FetchLike;

    const provider = new ResendEmailProvider({
      apiKey: 're_test_secret_key',
      defaultFrom: 'Billing <billing@acme.io>',
      fetchFn: mockFetch,
    });

    const res = await provider.send({
      to: 'alice@example.com',
      subject: 'Receipt',
      html: '<p>Paid</p>',
      text: 'Paid',
      tags: [{ name: 'event', value: 'invoice.paid' }],
    });

    expect(res).toEqual({
      provider: 'resend',
      messageId: 're_123456789',
      accepted: true,
      to: ['alice@example.com'],
      subject: 'Receipt',
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer re_test_secret_key',
          'Content-Type': 'application/json',
        },
      }),
    );
  });

  it('ResendEmailProvider throws descriptive error on non-2xx API responses or empty API key', async () => {
    expect(() => new ResendEmailProvider({ apiKey: '   ' })).toThrow('RESEND_API_KEY');

    const failingFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      text: async () => '{"message":"rate limit exceeded"}',
    }) as unknown as FetchLike;

    const provider = new ResendEmailProvider({
      apiKey: 're_test_key',
      fetchFn: failingFetch,
    });

    await expect(
      provider.send({
        to: 'alice@example.com',
        subject: 'Receipt',
        html: '<p>Paid</p>',
        text: 'Paid',
      }),
    ).rejects.toThrow('Resend API request failed (429 Too Many Requests)');
  });

  it('createEmailProvider selects Resend when configured with API key and falls back to Console otherwise', () => {
    const mockLog = createMockLogger();

    const consoleFallback = createEmailProvider({
      provider: 'resend',
      resendApiKey: '',
      logger: mockLog,
    });
    expect(consoleFallback.name).toBe('console');
    expect(mockLog.warn).toHaveBeenCalledTimes(1);

    const resendProvider = createEmailProvider({
      provider: 'resend',
      resendApiKey: 're_live_123',
      logger: mockLog,
    });
    expect(resendProvider.name).toBe('resend');
  });
});

describe('EmailService Fault Isolation & Reminders Job Integration', () => {
  it('catches and logs provider errors without throwing from EmailService', async () => {
    const mockLog = createMockLogger();
    const brokenProvider: IEmailProvider = {
      name: 'broken-smtp',
      send: vi.fn().mockRejectedValue(new Error('SMTP connection timed out')),
    };

    const service = new EmailService({
      provider: brokenProvider,
      logger: mockLog,
    });

    const result = await service.sendInvoicePaidNotification({
      to: 'customer@example.com',
      invoiceId: 'inv-fail-1',
      reference: 'INV-FAIL01',
      merchantBusinessName: 'Acme Corp',
      amount: '50',
      amountPaid: '50',
      assetCode: 'USDC',
      status: 'PAID',
      txHash: 'b'.repeat(64),
      paidAt: new Date('2026-12-31T00:00:00Z'),
    });

    expect(result.sent).toBe(false);
    expect(result.error).toContain('SMTP connection timed out');
    expect(mockLog.error).toHaveBeenCalledTimes(1);
  });

  it('runRemindersJob dispatches email reminders and continues even if one email fails', async () => {
    const now = new Date('2026-12-31T00:00:00Z');
    const dueSoon = new Date('2026-12-31T18:00:00Z');

    const findMany = vi.fn().mockResolvedValue([
      {
        id: 'inv-1',
        merchantId: 'merch-1',
        reference: 'INV-DUE001',
        amount: '100',
        amountPaid: '0',
        assetCode: 'USDC',
        dueDate: dueSoon,
        paymentLink: 'web+stellar:pay?destination=G1',
        customer: { name: 'Alice', email: 'alice@example.com' },
        merchant: { businessName: 'Acme', email: 'merchant@acme.io' },
      },
      {
        id: 'inv-2',
        merchantId: 'merch-1',
        reference: 'INV-DUE002',
        amount: '200',
        amountPaid: '50',
        assetCode: 'XLM',
        dueDate: dueSoon,
        paymentLink: null,
        customer: { name: 'Bob', email: 'bob@example.com' },
        merchant: { businessName: 'Acme', email: 'merchant@acme.io' },
      },
    ]);

    const mockPrisma = { invoice: { findMany } } as unknown as typeof prisma;
    const mockLog = createMockLogger();

    let callCount = 0;
    const flakyProvider: IEmailProvider = {
      name: 'flaky',
      send: vi.fn().mockImplementation(async (msg) => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error('Temporary provider outage');
        }
        return {
          provider: 'flaky',
          messageId: 'flaky-2',
          accepted: true,
          to: Array.isArray(msg.to) ? msg.to : [msg.to],
          subject: msg.subject,
        };
      }),
    };

    const emailService = new EmailService({
      provider: flakyProvider,
      logger: mockLog,
    });

    const result = await runRemindersJob(now, 24, mockPrisma, mockLog, emailService);

    expect(result.reminderCount).toBe(2);
    expect(result.emailsFailed).toBe(1);
    expect(result.emailsSent).toBe(1);
    expect(flakyProvider.send).toHaveBeenCalledTimes(2);
  });

  it('payment settlement succeeds and is never rolled back when email dispatch fails', async () => {
    const payment: NormalizedChainPayment = {
      txHash: 'c'.repeat(64),
      operationIndex: 0,
      pagingToken: 'cursor-999',
      ledger: 50001,
      senderAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      destinationAddress: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      amount: '100.0000000',
      assetCode: 'XLM',
      assetIssuer: null,
      memo: 'INV-SETTLE1',
      timestamp: new Date('2026-12-31T05:00:00Z'),
    };

    const txClient = {
      invoice: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'inv-settle-1',
          reference: 'INV-SETTLE1',
          amount: '100.0000000',
          amountPaid: '0.0000000',
          assetCode: 'XLM',
          assetIssuer: null,
          status: 'PENDING',
          dueDate: new Date('2027-01-05T00:00:00Z'),
        }),
        update: vi.fn().mockResolvedValue({ id: 'inv-settle-1', status: 'PAID' }),
      },
      payment: {
        create: vi.fn().mockResolvedValue({ id: 'pay-1' }),
      },
      listenerState: {
        upsert: vi.fn().mockResolvedValue({}),
      },
    };

    const mockPrisma = {
      payment: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      invoice: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'inv-settle-1',
          reference: 'INV-SETTLE1',
          amount: '100.0000000',
          amountPaid: '100.0000000',
          assetCode: 'XLM',
          paidDate: new Date('2026-12-31T05:00:00Z'),
          customer: { name: 'Carol', email: 'carol@example.com' },
          merchant: { businessName: 'Stellar Shop', email: 'shop@example.com' },
        }),
      },
      listenerState: {
        upsert: vi.fn().mockResolvedValue({}),
      },
      $transaction: vi.fn().mockImplementation(async (fn) => fn(txClient)),
    } as unknown as typeof prisma;

    const throwingEmailService = {
      sendInvoicePaidNotification: vi.fn().mockRejectedValue(new Error('Resend 503 Unavailable')),
    };

    const outcome = await processIncomingPayment(
      payment,
      'horizon_payments_stream',
      mockPrisma,
      throwingEmailService,
    );

    expect(outcome.status).toBe('settled');
    expect(outcome.skipped).toBe(false);
    expect(outcome.evaluation?.newInvoiceStatus).toBe('PAID');
    expect(txClient.payment.create).toHaveBeenCalledTimes(1);
    expect(txClient.invoice.update).toHaveBeenCalledTimes(1);
    expect(throwingEmailService.sendInvoicePaidNotification).toHaveBeenCalledTimes(1);
  });
});
