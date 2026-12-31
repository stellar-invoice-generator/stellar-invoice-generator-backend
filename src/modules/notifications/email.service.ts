/**
 * @file src/modules/notifications/email.service.ts
 * @summary Pluggable email notification service for payment confirmations and due-date reminders.
 *
 * Purpose:
 *   Provides an abstracted IEmailProvider interface with ConsoleEmailProvider (for local
 *   development/testing) and ResendEmailProvider (for production delivery), along with
 *   clean HTML & plain-text templates for `invoice.paid` and `invoice.reminder` events.
 *   All dispatch helpers catch and log provider failures so notification errors never
 *   abort background jobs or roll back payment settlement database transactions.
 *
 * Inputs:
 *   - InvoicePaidEmailPayload, InvoiceReminderEmailPayload, and provider configuration.
 *
 * Outputs:
 *   - EmailSendResult / EmailDispatchResult and rendered HTML/plain-text email templates.
 *
 * Interacting Modules:
 *   - Uses config/env.ts, utils/amount.util.ts, and utils/logger.util.ts.
 *   - Consumed by jobs/reminders.job.ts and stellar/listener/listener.service.ts.
 */

import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import { envConfig } from '../../config/env.js';
import { formatStellarAmount } from '../../utils/amount.util.js';
import { logger } from '../../utils/logger.util.js';

export type EmailNotificationEventType = 'invoice.paid' | 'invoice.reminder';

export interface EmailMessage {
  to: string | string[];
  subject: string;
  html: string;
  text: string;
  from?: string;
  replyTo?: string;
  tags?: Array<{ name: string; value: string }>;
}

export interface EmailSendResult {
  provider: string;
  messageId: string;
  accepted: boolean;
  to: string[];
  subject: string;
}

export interface IEmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export interface EmailDispatchResult {
  sent: boolean;
  eventType: EmailNotificationEventType;
  recipient: string;
  result?: EmailSendResult;
  error?: string;
}

export interface RenderedEmailTemplate {
  subject: string;
  html: string;
  text: string;
}

export interface InvoicePaidEmailPayload {
  to: string;
  invoiceId: string;
  reference: string;
  merchantBusinessName: string;
  customerName?: string | null;
  amount: string;
  amountPaid: string;
  assetCode: string;
  status: 'PAID' | 'OVERPAID';
  txHash: string;
  paidAt: Date;
  network?: 'TESTNET' | 'PUBLIC';
}

export interface InvoiceReminderEmailPayload {
  to: string;
  invoiceId: string;
  reference: string;
  merchantBusinessName: string;
  customerName?: string | null;
  amount: string;
  amountPaid: string;
  assetCode: string;
  dueDate: Date;
  paymentLink?: string | null;
}

export type EmailLogger = Pick<typeof logger, 'info' | 'warn' | 'error' | 'debug'>;

export type FetchLike = (
  input: string | URL,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
}>;

export const DEFAULT_EMAIL_FROM = 'StellarInvoice <notifications@stellarinvoice.local>';
export const DEFAULT_RESEND_API_URL = 'https://api.resend.com/emails';

/**
 * Escapes HTML special characters to prevent markup injection in email templates.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Builds the Stellar.expert transaction explorer URL for TESTNET or PUBLIC networks.
 */
export function buildStellarExplorerTxUrl(
  txHash: string,
  network: 'TESTNET' | 'PUBLIC' = 'TESTNET',
): string {
  const segment = network === 'PUBLIC' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${segment}/tx/${encodeURIComponent(txHash)}`;
}

function normalizeRecipients(to: string | string[]): string[] {
  const list = Array.isArray(to) ? to : [to];
  return list.map((addr) => addr.trim()).filter((addr) => addr.length > 0);
}

function computeRemainingAmount(amount: string, amountPaid: string): string {
  try {
    const remaining = new Decimal(amount).minus(new Decimal(amountPaid));
    if (remaining.isNegative()) {
      return formatStellarAmount('0');
    }
    return formatStellarAmount(remaining.toString());
  } catch {
    return formatStellarAmount(amount);
  }
}

/**
 * Renders HTML and plain-text templates for the `invoice.paid` confirmation event.
 */
export function renderInvoicePaidTemplate(
  payload: InvoicePaidEmailPayload,
): RenderedEmailTemplate {
  const formattedAmount = formatStellarAmount(payload.amount);
  const formattedPaid = formatStellarAmount(payload.amountPaid);
  const paidIso = payload.paidAt.toISOString();
  const network = payload.network ?? 'TESTNET';
  const explorerUrl = buildStellarExplorerTxUrl(payload.txHash, network);
  const greetingName = payload.customerName?.trim() || 'Customer';
  const statusLabel = payload.status === 'OVERPAID' ? 'Paid (Overpaid)' : 'Paid';

  const subject = `Payment Confirmed: Invoice ${payload.reference} (${formattedPaid} ${payload.assetCode})`;

  const text = [
    `Hello ${greetingName},`,
    '',
    `Your payment for invoice ${payload.reference} to ${payload.merchantBusinessName} has been confirmed on the Stellar network.`,
    '',
    `Invoice Reference: ${payload.reference}`,
    `Status: ${statusLabel}`,
    `Invoice Amount: ${formattedAmount} ${payload.assetCode}`,
    `Amount Paid: ${formattedPaid} ${payload.assetCode}`,
    `Paid At (UTC): ${paidIso}`,
    `Transaction Hash: ${payload.txHash}`,
    `Explorer Link: ${explorerUrl}`,
    '',
    `Thank you,`,
    payload.merchantBusinessName,
  ].join('\n');

  const safeGreeting = escapeHtml(greetingName);
  const safeBusiness = escapeHtml(payload.merchantBusinessName);
  const safeReference = escapeHtml(payload.reference);
  const safeAsset = escapeHtml(payload.assetCode);
  const safeStatus = escapeHtml(statusLabel);
  const safeTxHash = escapeHtml(payload.txHash);
  const safeExplorerUrl = escapeHtml(explorerUrl);

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;">
      <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a;">Payment Confirmed</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
        Hello ${safeGreeting}, your payment for invoice <strong>${safeReference}</strong> to <strong>${safeBusiness}</strong> has been settled on Stellar.
      </p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <tr><td style="padding:8px 0;color:#475569;">Invoice Reference</td><td style="padding:8px 0;text-align:right;font-weight:600;">${safeReference}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Status</td><td style="padding:8px 0;text-align:right;font-weight:600;color:#15803d;">${safeStatus}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Invoice Amount</td><td style="padding:8px 0;text-align:right;">${escapeHtml(formattedAmount)} ${safeAsset}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Amount Paid</td><td style="padding:8px 0;text-align:right;font-weight:600;">${escapeHtml(formattedPaid)} ${safeAsset}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Paid At (UTC)</td><td style="padding:8px 0;text-align:right;">${escapeHtml(paidIso)}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Transaction Hash</td><td style="padding:8px 0;text-align:right;font-family:monospace;font-size:12px;">${safeTxHash}</td></tr>
      </table>
      <p style="margin:20px 0 0;">
        <a href="${safeExplorerUrl}" style="display:inline-block;padding:10px 16px;background:#0ea5e9;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">View on Stellar.expert</a>
      </p>
      <p style="margin:24px 0 0;font-size:13px;color:#64748b;">Sent by ${safeBusiness} via StellarInvoice</p>
    </div>
  </body>
</html>`;

  return { subject, html, text };
}

/**
 * Renders HTML and plain-text templates for the `invoice.reminder` due-soon notification event.
 */
export function renderInvoiceReminderTemplate(
  payload: InvoiceReminderEmailPayload,
): RenderedEmailTemplate {
  const formattedAmount = formatStellarAmount(payload.amount);
  const formattedPaid = formatStellarAmount(payload.amountPaid);
  const remaining = computeRemainingAmount(formattedAmount, formattedPaid);
  const dueIso = payload.dueDate.toISOString();
  const greetingName = payload.customerName?.trim() || 'Customer';

  const subject = `Payment Reminder: Invoice ${payload.reference} due ${dueIso.slice(0, 10)}`;

  const textLines = [
    `Hello ${greetingName},`,
    '',
    `This is a friendly reminder that invoice ${payload.reference} from ${payload.merchantBusinessName} is due within 24 hours.`,
    '',
    `Invoice Reference: ${payload.reference}`,
    `Total Amount: ${formattedAmount} ${payload.assetCode}`,
    `Amount Paid: ${formattedPaid} ${payload.assetCode}`,
    `Remaining Balance: ${remaining} ${payload.assetCode}`,
    `Due Date (UTC): ${dueIso}`,
  ];
  if (payload.paymentLink) {
    textLines.push(`Payment Link: ${payload.paymentLink}`);
  }
  textLines.push('', 'Thank you,', payload.merchantBusinessName);

  const safeGreeting = escapeHtml(greetingName);
  const safeBusiness = escapeHtml(payload.merchantBusinessName);
  const safeReference = escapeHtml(payload.reference);
  const safeAsset = escapeHtml(payload.assetCode);
  const safePaymentLink = payload.paymentLink ? escapeHtml(payload.paymentLink) : null;

  const paymentCta = safePaymentLink
    ? `<p style="margin:20px 0 0;"><a href="${safePaymentLink}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">Pay Invoice Now</a></p>`
    : '';

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;">
      <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a;">Invoice Payment Reminder</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
        Hello ${safeGreeting}, invoice <strong>${safeReference}</strong> from <strong>${safeBusiness}</strong> is approaching its due date.
      </p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
        <tr><td style="padding:8px 0;color:#475569;">Invoice Reference</td><td style="padding:8px 0;text-align:right;font-weight:600;">${safeReference}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Total Amount</td><td style="padding:8px 0;text-align:right;">${escapeHtml(formattedAmount)} ${safeAsset}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Amount Paid</td><td style="padding:8px 0;text-align:right;">${escapeHtml(formattedPaid)} ${safeAsset}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Remaining Balance</td><td style="padding:8px 0;text-align:right;font-weight:600;color:#b45309;">${escapeHtml(remaining)} ${safeAsset}</td></tr>
        <tr><td style="padding:8px 0;color:#475569;">Due Date (UTC)</td><td style="padding:8px 0;text-align:right;">${escapeHtml(dueIso)}</td></tr>
      </table>
      ${paymentCta}
      <p style="margin:24px 0 0;font-size:13px;color:#64748b;">Sent by ${safeBusiness} via StellarInvoice</p>
    </div>
  </body>
</html>`;

  return {
    subject,
    html,
    text: textLines.join('\n'),
  };
}

/**
 * Local development email provider that logs outgoing messages via Pino instead of sending network requests.
 */
export class ConsoleEmailProvider implements IEmailProvider {
  readonly name = 'console';
  private readonly log: EmailLogger;
  private readonly defaultFrom: string;

  constructor(options?: { logger?: EmailLogger; defaultFrom?: string }) {
    this.log = options?.logger ?? logger;
    this.defaultFrom = options?.defaultFrom ?? DEFAULT_EMAIL_FROM;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const recipients = normalizeRecipients(message.to);
    if (recipients.length === 0) {
      throw new Error('ConsoleEmailProvider requires at least one recipient email address');
    }

    const messageId = `console-${crypto.randomUUID()}`;
    this.log.info(
      {
        provider: this.name,
        messageId,
        from: message.from ?? this.defaultFrom,
        to: recipients,
        subject: message.subject,
        textPreview: message.text.slice(0, 240),
        tags: message.tags,
      },
      'Dispatched email notification via ConsoleEmailProvider',
    );

    return {
      provider: this.name,
      messageId,
      accepted: true,
      to: recipients,
      subject: message.subject,
    };
  }
}

export interface ResendEmailProviderOptions {
  apiKey: string;
  defaultFrom?: string;
  apiUrl?: string;
  fetchFn?: FetchLike;
}

/**
 * Production email provider backed by the Resend HTTP API.
 */
export class ResendEmailProvider implements IEmailProvider {
  readonly name = 'resend';
  private readonly apiKey: string;
  private readonly defaultFrom: string;
  private readonly apiUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(options: ResendEmailProviderOptions) {
    if (!options.apiKey || options.apiKey.trim() === '') {
      throw new Error('ResendEmailProvider requires a non-empty RESEND_API_KEY');
    }
    this.apiKey = options.apiKey.trim();
    this.defaultFrom = options.defaultFrom ?? DEFAULT_EMAIL_FROM;
    this.apiUrl = options.apiUrl ?? DEFAULT_RESEND_API_URL;
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const recipients = normalizeRecipients(message.to);
    if (recipients.length === 0) {
      throw new Error('ResendEmailProvider requires at least one recipient email address');
    }

    const response = await this.fetchFn(this.apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: message.from ?? this.defaultFrom,
        to: recipients,
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        ...(message.tags && message.tags.length > 0 ? { tags: message.tags } : {}),
      }),
    });

    const rawBody = await response.text();
    if (!response.ok) {
      throw new Error(
        `Resend API request failed (${response.status} ${response.statusText}): ${rawBody || 'empty response'}`,
      );
    }

    let messageId = `resend-${crypto.randomUUID()}`;
    if (rawBody) {
      try {
        const parsed = JSON.parse(rawBody) as { id?: string };
        if (parsed.id && typeof parsed.id === 'string') {
          messageId = parsed.id;
        }
      } catch {
        // Keep generated fallback id if response body is non-JSON
      }
    }

    return {
      provider: this.name,
      messageId,
      accepted: true,
      to: recipients,
      subject: message.subject,
    };
  }
}

export interface EmailProviderFactoryOptions {
  provider?: 'console' | 'resend';
  resendApiKey?: string;
  resendApiUrl?: string;
  defaultFrom?: string;
  logger?: EmailLogger;
  fetchFn?: FetchLike;
}

/**
 * Creates the configured IEmailProvider instance based on environment or explicit overrides.
 * Defaults safely to ConsoleEmailProvider for local development.
 */
export function createEmailProvider(options?: EmailProviderFactoryOptions): IEmailProvider {
  const providerMode = options?.provider ?? envConfig.EMAIL_PROVIDER;
  const defaultFrom = options?.defaultFrom ?? envConfig.EMAIL_FROM;

  if (providerMode === 'resend') {
    const apiKey = options?.resendApiKey ?? envConfig.RESEND_API_KEY;
    if (apiKey && apiKey.trim() !== '') {
      return new ResendEmailProvider({
        apiKey,
        defaultFrom,
        apiUrl: options?.resendApiUrl ?? envConfig.RESEND_API_URL,
        fetchFn: options?.fetchFn,
      });
    }
    (options?.logger ?? logger).warn(
      'EMAIL_PROVIDER is set to "resend" without RESEND_API_KEY; falling back to ConsoleEmailProvider',
    );
  }

  return new ConsoleEmailProvider({
    logger: options?.logger,
    defaultFrom,
  });
}

export interface EmailServiceOptions {
  provider?: IEmailProvider;
  defaultFrom?: string;
  logger?: EmailLogger;
}

/**
 * High-level email notification service wrapping template rendering and fault-isolated dispatch.
 */
export class EmailService {
  private readonly provider: IEmailProvider;
  private readonly defaultFrom: string;
  private readonly log: EmailLogger;

  constructor(options: EmailServiceOptions = {}) {
    this.log = options.logger ?? logger;
    this.defaultFrom = options.defaultFrom ?? DEFAULT_EMAIL_FROM;
    this.provider = options.provider ?? createEmailProvider({ logger: this.log, defaultFrom: this.defaultFrom });
  }

  getProviderName(): string {
    return this.provider.name;
  }

  async sendInvoicePaidNotification(
    payload: InvoicePaidEmailPayload,
  ): Promise<EmailDispatchResult> {
    const rendered = renderInvoicePaidTemplate(payload);
    return this.dispatchSafe('invoice.paid', payload.invoiceId, payload.reference, {
      from: this.defaultFrom,
      to: payload.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      tags: [
        { name: 'event', value: 'invoice.paid' },
        { name: 'invoice_reference', value: payload.reference },
      ],
    });
  }

  async sendInvoiceReminderNotification(
    payload: InvoiceReminderEmailPayload,
  ): Promise<EmailDispatchResult> {
    const rendered = renderInvoiceReminderTemplate(payload);
    return this.dispatchSafe('invoice.reminder', payload.invoiceId, payload.reference, {
      from: this.defaultFrom,
      to: payload.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      tags: [
        { name: 'event', value: 'invoice.reminder' },
        { name: 'invoice_reference', value: payload.reference },
      ],
    });
  }

  /**
   * Executes provider.send() inside a fault boundary so failures are logged and never propagate
   * to roll back database transactions or crash background maintenance loops.
   */
  private async dispatchSafe(
    eventType: EmailNotificationEventType,
    invoiceId: string,
    reference: string,
    message: EmailMessage,
  ): Promise<EmailDispatchResult> {
    const recipient = Array.isArray(message.to) ? message.to.join(', ') : message.to;

    try {
      const result = await this.provider.send(message);
      this.log.info(
        {
          eventType,
          provider: result.provider,
          messageId: result.messageId,
          invoiceId,
          reference,
          recipient,
        },
        'Email notification dispatched successfully',
      );
      return {
        sent: true,
        eventType,
        recipient,
        result,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error(
        {
          eventType,
          provider: this.provider.name,
          invoiceId,
          reference,
          recipient,
          err: errorMessage,
        },
        'Email notification dispatch failed; continuing without rolling back transaction',
      );
      return {
        sent: false,
        eventType,
        recipient,
        error: errorMessage,
      };
    }
  }
}

let cachedEmailService: EmailService | null = null;

/**
 * Returns the memoized default EmailService singleton.
 */
export function getEmailService(resetCache = false): EmailService {
  if (!cachedEmailService || resetCache) {
    cachedEmailService = new EmailService({
      defaultFrom: envConfig.EMAIL_FROM,
    });
  }
  return cachedEmailService;
}
