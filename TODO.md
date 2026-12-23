# StellarInvoice Backend Implementation Roadmap & Build Checklist 📋

This document tracks the phased implementation roadmap for the standalone StellarInvoice backend.
For system architecture and design details, see [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## 100-Step Incremental Build Plan

### Stage 1: Environment, Configuration & Utilities (Steps 1–12)
- [x] **Step 01**: Define `envSchema` in `src/config/env.ts` for server settings (`PORT`, `HOST`, `NODE_ENV`).
- [x] **Step 02**: Add database URLs (`DATABASE_URL`, `DIRECT_URL`) and auth variables to `src/config/env.ts`.
- [x] **Step 03**: Add Stellar network variables (`STELLAR_NETWORK`, `HORIZON_URL`, `PLATFORM_WALLET_PUBLIC_ADDRESS`) to `src/config/env.ts`.
- [x] **Step 04**: Implement `loadEnvConfig()` function in `src/config/env.ts` with fail-fast validation.
- [x] **Step 05**: Implement structured pino logger in `src/utils/logger.util.ts`.
- [x] **Step 06**: Implement sensitive field redaction in `src/utils/logger.util.ts` (masking Authorization tokens and API keys).
- [x] **Step 07**: Implement Decimal arithmetic wrapper in `src/utils/amount.util.ts` for safe string-to-Decimal parsing (`toDecimal`).
- [x] **Step 08**: Implement 7-decimal place string formatter `formatStellarAmount(val)` in `src/utils/amount.util.ts`.
- [x] **Step 09**: Implement Decimal comparison helpers (`isEqualAmount`, `isLessThan`, `isGreaterThan`) in `src/utils/amount.util.ts`.
- [x] **Step 10**: Write unit tests in `test/amount.test.ts` verifying zero floating-point rounding drift.
- [x] **Step 11**: Implement 10-character collision-resistant random reference generator (`INV-XXXXXX`) in `src/utils/reference.util.ts`.
- [x] **Step 12**: Write unit tests in `test/reference.test.ts` verifying UTF-8 byte length is strictly $\le 28$ bytes.

### Stage 2: Database, Prisma & Migrations (Steps 13–22)
- [x] **Step 13**: Set up local PostgreSQL container via `docker-compose.yml` and test database connectivity.
- [x] **Step 14**: Define `InvoiceStatus`, `PaymentMatchResult`, and `WebhookStatus` enums in `prisma/schema.prisma`.
- [x] **Step 15**: Define `Merchant` model in `prisma/schema.prisma` with `authUserId` unique constraint.
- [x] **Step 16**: Define `Customer` model in `prisma/schema.prisma` with cascade relation to `Merchant`.
- [x] **Step 17**: Define `Invoice` and `InvoiceItem` models with `Decimal(20, 7)` precision and index on `(merchantId, status)`.
- [x] **Step 18**: Define `Payment` model with composite unique constraint `@@unique([txHash, operationIndex])`.
- [x] **Step 19**: Define `ListenerState` model for stream cursor tracking and `WebhookEvent` model for notifications.
- [x] **Step 20**: Execute initial Prisma migration `npx prisma migrate dev --name init`.
- [x] **Step 21**: Implement `PrismaClient` singleton with graceful disconnection hooks in `src/config/prisma.ts`.
- [x] **Step 22**: Create database test helper in `test/setup.ts` to reset test tables between test suites.

### Stage 3: Stellar Core Utilities & StrKey Validation (Steps 23–30)
- [x] **Step 23**: Implement `isValidStellarAddress(address)` in `src/utils/stellarAddress.util.ts` using `@stellar/stellar-sdk` `StrKey`.
- [x] **Step 24**: Verify that secret seeds (`S...`) are strictly rejected by `isValidStellarAddress`.
- [x] **Step 25**: Implement Stellar network passphrase resolver in `src/config/stellar.ts` (Public vs Testnet).
- [x] **Step 26**: Register official Testnet USDC issuer in `src/config/stellar.ts`.
- [x] **Step 27**: Write unit tests in `test/stellarAddress.test.ts` testing valid and corrupted public keys.
- [x] **Step 28**: Implement SEP-7 URI builder helper in `src/stellar/paymentUri/paymentUri.service.ts` for native XLM.
- [x] **Step 29**: Extend SEP-7 URI builder to support non-native assets (`asset_code` and `asset_issuer` query params).
- [x] **Step 30**: Write unit tests verifying that SEP-7 links match the standard `web+stellar:pay?destination=...&amount=...&memo=...`.

### Stage 4: Authentication & Tenant Middleware (Steps 31–40)
- [x] **Step 31**: Define `IAuthProvider` interface in `src/modules/auth/auth.interface.ts`.
- [x] **Step 32**: Implement `ApiKeyAuthProvider` in `src/modules/auth/auth.service.ts` checking `DEV_API_KEY` or merchant API keys.
- [x] **Step 33**: Implement `SupabaseAuthProvider` in `src/modules/auth/auth.service.ts` for JWT verification.
- [x] **Step 34**: Implement auth provider factory in `src/modules/auth/auth.service.ts` switching based on `AUTH_MODE`.
- [x] **Step 35**: Implement `authMiddleware` in `src/middleware/auth.middleware.ts` extracting Bearer token or `X-API-Key`.
- [x] **Step 36**: Attach authenticated `merchantId` and `authUserId` to Express `req.user`.
- [x] **Step 37**: Implement Zod validation middleware `validateBody(schema)` in `src/middleware/validate.middleware.ts`.
- [x] **Step 38**: Implement centralized error handling middleware in `src/middleware/errorHandler.middleware.ts`.
- [x] **Step 39**: Mount global middleware (helmet, cors, pino-http, errorHandler) in `src/server.ts`.
- [x] **Step 40**: Write integration tests in `test/auth.test.ts` verifying protected endpoints reject missing/invalid tokens with 401.

### Stage 5: Merchants & Customers Modules (Steps 41–50)
- [x] **Step 41**: Define `MerchantProfileSchema` and `UpdateWalletSchema` in `src/schemas/index.ts`.
- [x] **Step 42**: Implement `getProfile(merchantId)` in `src/modules/merchants/merchants.service.ts`.
- [x] **Step 43**: Implement `updateWalletAddress(merchantId, newAddress)` in `src/modules/merchants/merchants.service.ts`.
- [x] **Step 44**: Implement `merchants.controller.ts` handling `GET /api/v1/merchants/profile` and `PUT /api/v1/merchants/wallet`.
- [x] **Step 45**: Wire up `src/modules/merchants/merchants.routes.ts` with auth middleware.
- [x] **Step 46**: Define `CreateCustomerSchema` in `src/schemas/index.ts`.
- [x] **Step 47**: Implement `createCustomer(merchantId, data)` in `src/modules/customers/customers.service.ts`.
- [x] **Step 48**: Implement `listCustomers(merchantId)` with pagination in `src/modules/customers/customers.service.ts`.
- [x] **Step 49**: Implement `customers.controller.ts` and `customers.routes.ts`.
- [x] **Step 50**: Write integration tests verifying Merchant A cannot view or edit Merchant B's customer records.

### Stage 6: Invoice Lifecycle & Public Checkout (Steps 51–62)
- [x] **Step 51**: Define `CreateInvoiceSchema` in `src/schemas/index.ts` with line items and decimal amount validation.
- [x] **Step 52**: Implement reference collision retry loop in `src/modules/invoices/invoices.service.ts`.
- [x] **Step 53**: Implement `createInvoice(merchantId, dto)` creating invoice in `PENDING` status with line items.
- [x] **Step 54**: Generate and attach SEP-7 `paymentLink` automatically on invoice creation.
- [x] **Step 55**: Implement `getInvoiceById(merchantId, invoiceId)` in `src/modules/invoices/invoices.service.ts`.
- [x] **Step 56**: Implement `listInvoices(merchantId, statusFilter)` in `src/modules/invoices/invoices.service.ts`.
- [x] **Step 57**: Implement `cancelInvoice(merchantId, invoiceId)` allowing cancellation only for `PENDING` invoices.
- [x] **Step 58**: Implement `getPublicInvoiceByReference(reference)` returning sanitized public invoice details (no secret data).
- [x] **Step 59**: Implement `invoices.controller.ts` mapping request bodies to service calls.
- [x] **Step 60**: Wire up authenticated merchant routes in `src/modules/invoices/invoices.routes.ts`.
- [x] **Step 61**: Expose `GET /api/v1/invoices/public/:reference` with rate limiting.
- [x] **Step 62**: Write tests in `test/invoices.test.ts` testing invoice creation, reference generation, and cancellation transitions.

### Stage 7: Pure Payment Matcher & Unit Tests (Steps 63–75)
- [x] **Step 63**: Define pure evaluation input and output interfaces in `src/stellar/matcher/matcher.types.ts`.
- [x] **Step 64**: Implement Rule 1 in `src/stellar/matcher/matcher.service.ts`: Return `NO_MEMO` if memo is missing or empty.
- [x] **Step 65**: Implement Rule 2: Return `UNKNOWN` if memo does not match any known invoice reference.
- [x] **Step 66**: Implement Rule 3: Return `WRONG_ASSET` if `payment.assetCode !== invoice.assetCode`.
- [x] **Step 67**: Implement Rule 4: Return `WRONG_ASSET` if non-native asset issuer does not match `invoice.assetIssuer`.
- [x] **Step 68**: Implement Rule 5: Calculate remaining balance `remaining = invoice.amount - invoice.amountPaid`.
- [x] **Step 69**: Implement Rule 6: If `payment.amount == remaining`, return `MATCHED` with `newStatus: PAID`.
- [x] **Step 70**: Implement Rule 7: If `payment.amount < remaining`, return `UNDERPAID` with `newStatus: PARTIALLY_PAID`.
- [x] **Step 71**: Implement Rule 8: If `payment.amount > remaining`, return `OVERPAID` with `newStatus: OVERPAID`.
- [x] **Step 72**: Implement Rule 9: Handle payments on `EXPIRED` invoices (flag for review, mark `PAID`).
- [x] **Step 73**: Implement Rule 10: Handle payments on `CANCELLED` invoices (flag for manual merchant review/refund).
- [x] **Step 74**: Write unit tests in `test/matcher.test.ts` for valid payments, underpayments, overpayments, and wrong assets.
- [x] **Step 75**: Write unit tests in `test/matcher.test.ts` specifically verifying spoofed token issuer rejection.

### Stage 8: ChainReader Interface & Horizon SSE Driver (Steps 76–83)
- [x] **Step 76**: Define `NormalizedChainPayment` and `IChainReader` interface in `src/stellar/chainReader/chainReader.interface.ts`.
- [x] **Step 77**: Initialize `@stellar/stellar-sdk` `Horizon.Server` in `src/stellar/chainReader/horizonReader.ts`.
- [x] **Step 78**: Implement payment extraction logic normalizing Horizon payment operations to `NormalizedChainPayment`.
- [x] **Step 79**: Implement transaction memo extraction handling multi-operation transactions in `horizonReader.ts`.
- [x] **Step 80**: Implement `streamPayments(accountAddress, cursor, onPayment, onError)` using Horizon SSE stream.
- [x] **Step 81**: Implement `fetchRecentPayments(accountAddress, limit)` in `horizonReader.ts` for reconciliation queries.
- [x] **Step 82**: Implement chain reader driver factory in `src/stellar/chainReader/index.ts` resolving `horizon` or `rpc`.
- [x] **Step 83**: Add unit test mocks in `test/chainReader.test.ts` validating transaction memo and operation index normalization.

### Stage 9: Streaming Listener & Atomic Settlement (Steps 84–90)
- [x] **Step 84**: Implement cursor retrieval `getLastCursor(streamName)` from `ListenerState` in `src/stellar/listener/listener.service.ts`.
- [x] **Step 85**: Implement idempotency check querying `Payment` by `(txHash, operationIndex)`.
- [x] **Step 86**: Wire incoming payment stream to `MatcherService.evaluate(invoice, payment)`.
- [x] **Step 87**: Construct atomic database transaction: insert `Payment`, update `Invoice`, and update `ListenerState.lastCursor`.
- [x] **Step 88**: Handle duplicate insertion constraint errors (`P2002`) gracefully without crashing the listener stream.
- [x] **Step 89**: Implement reconnection backoff loop with exponential delays on SSE disconnects.
- [x] **Step 90**: Implement health endpoint `GET /health/listener` in `src/server.ts` reporting active cursor and stream status.

### Stage 10: Fallback Reconciler & Background Jobs (Steps 91–96)
- [x] **Step 91**: Implement `ReconcilerService.runSweep()` in `src/stellar/reconciler/reconciler.service.ts` querying recent ledgers.
- [x] **Step 92**: Filter out already-persisted payments and process missed operations through the matcher pipeline.
- [x] **Step 93**: Implement `runExpireInvoicesJob()` in `src/jobs/expireInvoices.job.ts` marking overdue invoices as `EXPIRED`.
- [x] **Step 94**: Implement `runRemindersJob()` in `src/jobs/reminders.job.ts` logging invoices due within 24 hours.
- [x] **Step 95**: Wire up background runner in `src/worker.ts` starting the listener, reconciler interval, and expiry cron.
- [x] **Step 96**: Implement graceful shutdown (closing DB connections and stream subscriptions) on `SIGINT` / `SIGTERM`.

### Stage 11: Dashboard, Hardening & Verification (Steps 97–100)
- [x] **Step 97**: Implement `getDashboardStats(merchantId)` in `src/modules/dashboard/dashboard.service.ts` (earned, pending, overdue).
- [x] **Step 98**: Expose `GET /api/v1/dashboard/stats` in `src/modules/dashboard/dashboard.routes.ts`.
- [x] **Step 99**: Implement manual payment assignment endpoint `POST /api/v1/payments/:id/assign` for unmatched payments.
- [x] **Step 100**: Run full test suite (`npm test`), lint check (`npm run lint`), and verify `curl http://localhost:4000/health`.

---

## Phase 2: Wave Acceptance & Production Readiness (Steps 101–115)

### Stage 12: CI Hardening & Repository Hygiene (Steps 101–105)
- [x] **Step 101**: Remove `continue-on-error: true` from `.github/workflows/ci.yml` so lint, typecheck, build, and tests strictly gate PRs and pushes.
- [x] **Step 102**: Fix broken `file:///` links and outdated repository URLs/badges in `README.md`, `CONTRIBUTING.md`, and `TODO.md`.
- [x] **Step 103**: Commit all completed work (Steps 91–102) and push to `origin/main`.
- [x] **Step 104**: Verify GitHub Actions CI passes genuinely green on `main` (zero `continue-on-error` bypasses).
- [x] **Step 105**: Add `Dockerfile` and deployment manifest (`render.yaml`) for one-click Stellar Testnet deployment.

### Stage 13: Developer Experience & API Documentation (Steps 106–110)
- [x] **Step 106**: Add OpenAPI 3.0 specification (`docs/openapi.json`) covering every REST endpoint and schema.
- [x] **Step 107**: Mount interactive Swagger UI at `GET /docs` and raw spec at `GET /openapi.json` in `src/server.ts`.
- [x] **Step 108**: Export a ready-to-import Postman collection (`docs/stellar-invoice.postman_collection.json`).
- [x] **Step 109**: Add an end-to-end Stellar Testnet walkthrough in `README.md` with sample `curl` requests and real Testnet transaction proof.
- [ ] **Step 110**: Deploy a live Stellar Testnet API instance and configure the GitHub repository `homepage` URL.

### Stage 14: Contributor Readiness & Wave Issues (Steps 111–115)
- [ ] **Step 111**: Run `scripts/publish-wave-issues.mjs --publish` to create standard GitHub labels (`good first issue`, `help wanted`, `drips-wave`, `stellar`, `soroban`, `security`, `complexity: low|medium|high`).
- [ ] **Step 112**: Publish all 18 genuinely unimplemented Wave issues from `docs/wave-issues.json` to GitHub Issues (6 Trivial / 100 pts, 6 Medium / 150 pts, 6 High / 200 pts).
- [ ] **Step 113**: Keep high-value Wave issues (HMAC webhook delivery worker, Soroban RPC driver, Soroban escrow contract, SEP-23 muxed accounts) open for external Wave contributors.
- [x] **Step 114**: Add real PostgreSQL migration gate (`npx prisma validate` + `npx prisma migrate deploy`) in `.github/workflows/ci.yml` against the live Postgres 16 service container.
- [ ] **Step 115**: Final pre-submission audit (green CI, live Testnet URL, active GitHub Issues, clean `README.md`) and submit for the next Wave.
