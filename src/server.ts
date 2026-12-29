/**
 * @file src/server.ts
 * @summary HTTP REST API Express application factory and server entrypoint.
 * 
 * Purpose:
 *   [Step 39] Initializes Express application with global security, CORS, JSON body parsing,
 *   structured HTTP logging (pino-http), baseline health endpoints, API routes, and centralized
 *   error-handling middleware.
 * 
 * Inputs:
 *   - envConfig from config/env.ts, Prisma lifecycle helpers from config/prisma.ts.
 * 
 * Outputs:
 *   - createApp(): Configured Express application ready for HTTP serving or integration tests.
 *   - startServer(): Starts HTTP listener on API_HOST:API_PORT with graceful shutdown hooks.
 * 
 * Interacting Modules:
 *   - Mounts routes from modules/*.
 *   - Uses middleware/errorHandler.middleware.ts, auth.middleware.ts, utils/logger.util.ts.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { Express, Request, RequestHandler, Response } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { pinoHttp } from 'pino-http';
import { envConfig } from './config/env.js';
import { connectPrisma, prisma, registerPrismaShutdownHooks } from './config/prisma.js';
import { logger } from './utils/logger.util.js';
import {
  PROMETHEUS_CONTENT_TYPE,
  renderMetrics,
  setInvoiceStatusCounts,
} from './utils/metrics.util.js';
import { IAuthProvider } from './modules/auth/auth.interface.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { MerchantsServiceDeps } from './modules/merchants/merchants.controller.js';
import { createMerchantsRouter } from './modules/merchants/merchants.routes.js';
import { CustomersServiceDeps } from './modules/customers/customers.controller.js';
import { createCustomersRouter } from './modules/customers/customers.routes.js';
import { InvoicesServiceDeps } from './modules/invoices/invoices.controller.js';
import { createInvoicesRouter } from './modules/invoices/invoices.routes.js';
import { DashboardServiceDeps } from './modules/dashboard/dashboard.controller.js';
import { createDashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { PaymentsServiceDeps } from './modules/payments/payments.controller.js';
import { createPaymentsRouter } from './modules/payments/payments.routes.js';
import { getListenerHealthStatus } from './stellar/listener/listener.service.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.middleware.js';

export interface CreateAppOptions {
  authProvider?: IAuthProvider;
  merchantsService?: MerchantsServiceDeps;
  customersService?: CustomersServiceDeps;
  invoicesService?: InvoicesServiceDeps;
  dashboardService?: DashboardServiceDeps;
  paymentsService?: PaymentsServiceDeps;
  publicRateLimiter?: RequestHandler;
  getListenerHealth?: () => Promise<Record<string, unknown>>;
  getInvoiceStatusCounts?: () => Promise<Record<string, number>>;
  registerRoutes?: (app: Express) => void;
}

/**
 * Step 39: Builds and configures the Express application with global middleware:
 * - helmet() security headers
 * - cors() configured from CORS_ORIGIN
 * - express.json() & express.urlencoded()
 * - pino-http structured HTTP request logging
 * - GET /health public liveness probe
 * - /api/v1/auth protected auth endpoints
 * - notFoundHandler & centralized errorHandler
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  // 1. Security headers via Helmet
  app.use(helmet());

  // 2. CORS configuration
  const rawCorsOrigin = envConfig.CORS_ORIGIN;
  const corsOrigin =
    rawCorsOrigin === '*'
      ? true
      : rawCorsOrigin.split(',').map((origin) => origin.trim()).filter(Boolean);

  app.use(
    cors({
      origin: corsOrigin,
      credentials: true,
    }),
  );

  // 3. Body parsers with safe payload size limits
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // 4. Structured HTTP request logging
  app.use(
    pinoHttp({
      logger,
      autoLogging: envConfig.NODE_ENV !== 'test',
    }),
  );

  // 5. Public liveness health checks
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: 'stellar-invoice-api',
      network: envConfig.STELLAR_NETWORK,
      authMode: envConfig.AUTH_MODE,
      timestamp: new Date().toISOString(),
    });
  });

  // Step 90: Listener stream cursor & status health endpoint
  app.get('/health/listener', async (_req: Request, res: Response, next) => {
    try {
      const report = options.getListenerHealth
        ? await options.getListenerHealth()
        : await getListenerHealthStatus();
      res.status(200).json(report);
    } catch (err) {
      next(err);
    }
  });

  // Prometheus text exposition metrics endpoint
  app.get('/metrics', async (_req: Request, res: Response) => {
    try {
      if (options.getInvoiceStatusCounts) {
        const counts = await options.getInvoiceStatusCounts();
        setInvoiceStatusCounts(counts);
      } else if (envConfig.NODE_ENV !== 'test') {
        const grouped = await prisma.invoice.groupBy({
          by: ['status'],
          _count: { _all: true },
        });
        const counts: Record<string, number> = {};
        for (const row of grouped) {
          counts[row.status] = row._count._all;
        }
        setInvoiceStatusCounts(counts);
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to collect invoice status counts for /metrics');
    }

    res.status(200).setHeader('Content-Type', PROMETHEUS_CONTENT_TYPE).send(renderMetrics());
  });

  // Step 107: OpenAPI 3.0 spec and interactive Swagger UI
  app.get('/openapi.json', (_req: Request, res: Response, next) => {
    try {
      const specPath = path.resolve(process.cwd(), 'docs/openapi.json');
      const spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as Record<string, unknown>;
      res.status(200).json(spec);
    } catch (err) {
      next(err);
    }
  });

  app.get('/docs', (_req: Request, res: Response) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https://unpkg.com;",
    );
    res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>StellarInvoice API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>
      window.onload = function () {
        window.ui = SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger-ui' });
      };
    </script>
  </body>
</html>`);
  });

  // 6. API v1 module routes
  app.use('/api/v1/auth', createAuthRouter(options.authProvider));
  app.use(
    '/api/v1/merchants',
    createMerchantsRouter({
      authProvider: options.authProvider,
      merchantsService: options.merchantsService,
    }),
  );
  app.use(
    '/api/v1/customers',
    createCustomersRouter({
      authProvider: options.authProvider,
      customersService: options.customersService,
    }),
  );
  app.use(
    '/api/v1/invoices',
    createInvoicesRouter({
      authProvider: options.authProvider,
      invoicesService: options.invoicesService,
      publicRateLimiter: options.publicRateLimiter,
    }),
  );
  app.use(
    '/api/v1/dashboard',
    createDashboardRouter({
      authProvider: options.authProvider,
      dashboardService: options.dashboardService,
    }),
  );
  app.use(
    '/api/v1/payments',
    createPaymentsRouter({
      authProvider: options.authProvider,
      paymentsService: options.paymentsService,
    }),
  );

  // Optional route injection hook (used for incremental modules and integration tests)
  if (options.registerRoutes) {
    options.registerRoutes(app);
  }

  // 7. Catch-all 404 and centralized error handler (must be mounted last)
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

/**
 * Boots the HTTP server, connects Prisma, and registers graceful shutdown handlers.
 */
export async function startServer(): Promise<http.Server> {
  await connectPrisma();
  registerPrismaShutdownHooks();

  const app = createApp();
  const port = envConfig.API_PORT;
  const host = envConfig.API_HOST;

  return new Promise((resolve) => {
    const server = app.listen(port, host, () => {
      logger.info(
        {
          port,
          host,
          network: envConfig.STELLAR_NETWORK,
          authMode: envConfig.AUTH_MODE,
        },
        'StellarInvoice API server listening',
      );
      resolve(server);
    });
  });
}

if (require.main === module && !process.env.VITEST) {
  startServer().catch((err) => {
    logger.fatal({ err }, 'Failed to start StellarInvoice API server');
    process.exit(1);
  });
}
