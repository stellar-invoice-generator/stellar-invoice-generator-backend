# Drips Wave Contributor Issues Catalog 🌊

This document lists the **18 genuinely unimplemented, production-scoped issues** designed for **Drips Wave** (Stellar Wave program) contributors. Each issue is stored in machine-readable format in [docs/wave-issues.json](./wave-issues.json) and can be published idempotently to GitHub via:

```bash
# Preview all 18 issues & labels
node scripts/publish-wave-issues.mjs

# Publish labels & issues to GitHub
GITHUB_TOKEN=<your_pat> node scripts/publish-wave-issues.mjs --publish
```

---

## Issue Index

| ID | Title | Complexity | Wave Points | Category |
| :---: | :--- | :---: | :---: | :--- |
| **WAVE-01** | Comprehensive Zod Schema Validation Unit Test Suite | Low | 100 pts | Testing |
| **WAVE-02** | CSV Export Endpoint for Merchant Payment History | Low | 100 pts | Backend |
| **WAVE-03** | Invoice Search, Date-Range Filtering, and Pagination | Low | 100 pts | Backend |
| **WAVE-04** | Multi-Asset Registry & Verified Issuer Allowlist Helper | Low | 100 pts | Stellar |
| **WAVE-05** | Request Correlation ID Middleware (`X-Request-Id`) & Structured Logging | Low | 100 pts | Backend |
| **WAVE-06** | Live PostgreSQL End-to-End Integration Test Suite | Low | 100 pts | Testing |
| **WAVE-07** | Dynamic SEP-7 QR Code SVG & PNG Generator Endpoint | Medium | 150 pts | Stellar |
| **WAVE-08** | Server-Side PDF Receipt Generator for Paid Invoices | Medium | 150 pts | Backend |
| **WAVE-09** | Configurable Tiered Rate Limiting (Public vs Merchant) with Redis Store Support | Medium | 150 pts | Security |
| **WAVE-10** | Pluggable Email Notification Service for Payment Confirmations & Overdue Reminders | Medium | 150 pts | Backend |
| **WAVE-11** | Live Fiat-to-Crypto FX Quote Service (USD/EUR to XLM/USDC) with Rate Lock Window | Medium | 150 pts | Stellar |
| **WAVE-12** | Prometheus Metrics Endpoint (`/metrics`) for Payment Latency & Listener Health | Medium | 150 pts | Backend |
| **WAVE-13** | Webhook Notification Engine with HMAC-SHA256 Signing, SSRF Guard & Retry Worker | High | 200 pts | Security |
| **WAVE-14** | Full Support for Stellar Path Payments (Strict Receive & Strict Send) | High | 200 pts | Stellar |
| **WAVE-15** | Multi-Merchant Routing with Stellar Muxed Accounts (SEP-0023) | High | 200 pts | Stellar |
| **WAVE-16** | Implement Stellar RPC ChainReader Driver for SAC Token (USDC/Soroban) Transfers | High | 200 pts | Soroban |
| **WAVE-17** | On-Chain Rust Soroban Invoice Escrow & Milestone Release Contract | High | 200 pts | Soroban |
| **WAVE-18** | Recurring Subscription Invoices Engine with Idempotent Billing Cycles | High | 200 pts | Backend |

For complete acceptance criteria, affected files, and labels for every issue, see [docs/wave-issues.json](./wave-issues.json) or browse the live [GitHub Issues](https://github.com/stellar-invoice-generator/stellar-invoice-generator-backend/issues).
