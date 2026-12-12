import { BusinessDataRepository } from './business-data/repository.ts';
/* eslint-disable @typescript-eslint/no-misused-promises, @typescript-eslint/no-unsafe-argument */
import { createServer } from 'node:http';
import { parseEnvironment } from '@kingturf/config';
import { assertMigrationsCurrent, Database, migrate } from '@kingturf/database';
import { buildApp } from './app.ts';
import { applyWriteFence, writeFenceEnabled } from './middleware/write-fence.ts';
import { LoginRateLimiter } from './middleware/login-rate-limit.ts';
import { PostgresCredentialChangeAttemptStore } from './credential-change-attempts.ts';
import { incomingSessionHeaders, outgoingHttpHeaders } from './http-session-headers.ts';
import {
  PostgresAuthorizationRepository,
  PostgresEmployeeRepository,
  PostgresOrganizationRepository,
  PostgresSecurityStore,
} from './repositories.ts';
import { AuthenticationService, PasswordHasher } from './security.ts';
import { PostgresWorkbenchIdentityStore } from './workbench-identity-repositories.ts';
import { WorkbenchLoginService } from './workbench-login.ts';
import { WorkbenchOidcClient } from './workbench-oidc.ts';
import {
  PostgresAuditRepository,
  PostgresMasterDataRepository,
  PostgresNumberRepository,
  PostgresRuleRepository,
  PostgresWorkflowRepository,
} from './platform-repositories.ts';
import { PostgresTenantSettingsRepository } from './tenant-settings-repositories.ts';
import {
  EmployeeObjectInstanceResolver,
  LocalAttachmentStorage,
  PostgresAttachmentRepository,
  PostgresBusinessObjectRepository,
  PostgresEventRepository,
  PostgresNotificationRepository,
  PostgresRegistryObjectAccessAuthorizer,
} from './foundation-repositories.ts';
import { StructuredTelemetry } from './runtime-telemetry.ts';
import { PostgresCrmRepository } from './crm-repositories.ts';
import { PostgresCommercialRepository } from './commercial-repositories.ts';
import { PostgresQuoteApprovalTaskRepository } from './quote-approval-task-repositories.ts';
import { PostgresQuoteToCashRepository } from './qtc-repositories.ts';
import { PostgresCommissionRepository } from './commission-repositories.ts';
import { PostgresOrder360Repository } from './order-360-repositories.ts';
import { PostgresRiskRepository } from './risk-repositories.ts';
import { PostgresDashboardRepository } from './dashboard-repositories.ts';
import { PostgresManufacturingRepository } from './manufacturing-repositories.ts';
import { PostgresProcurementRepository } from './procurement-repositories.ts';
import { PostgresMrpScheduleChangeRepository } from './mrp-schedule-change-repositories.ts';
import { PostgresProductionRepository } from './production-repositories.ts';
import { PostgresProductionCostRepository } from './production-cost-repositories.ts';
import { PostgresQualityRepository } from './quality-repositories.ts';
import { PostgresShipmentRepository } from './shipment-repositories.ts';
import { PostgresCollectionRepository } from './collection-repositories.ts';
import { PostgresComplaintRepository } from './complaint-repositories.ts';
import { PostgresBusinessDocumentRepository } from './business-document-repositories.ts';
import { PostgresBusinessDocumentArchiveRepository } from './business-document-archive-repositories.ts';
import { PostgresContractDocumentRepository } from './contract-document-repositories.ts';
import { PostgresWebsiteLeadIngestor } from './website-lead-ingest.ts';

const config = parseEnvironment(process.env);
const database = new Database(config.databaseUrl, (error) => {
  const code =
    'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(error.code)
      ? error.code
      : 'unknown';
  process.stdout.write(
    `${JSON.stringify({
      level: 'error',
      event: 'database.pool.idle_client_error',
      code,
    })}\n`,
  );
});
if (config.nodeEnv === 'production') await assertMigrationsCurrent(database);
else await migrate(database);
const securityStore = new PostgresSecurityStore(database);
const credentialChangeAttempts = new PostgresCredentialChangeAttemptStore(database);
const auth = new AuthenticationService(
  securityStore,
  new PasswordHasher(config.password),
  config.session,
  securityStore,
  {
    attempts: config.loginRateLimit.lockoutAttempts,
    windowSeconds: config.loginRateLimit.lockoutWindowSeconds,
  },
  credentialChangeAttempts,
);
const workbenchLogin =
  config.workbenchOidc &&
  new WorkbenchLoginService(
    new WorkbenchOidcClient(config.workbenchOidc),
    new PostgresWorkbenchIdentityStore(database),
    securityStore,
    new PasswordHasher(config.password),
    config.session,
    credentialChangeAttempts,
    // Separate from password login, so failures here never lock it out.
    new LoginRateLimiter(config.loginRateLimit),
  );
const employees = new PostgresEmployeeRepository(database);
const objectAccess = new PostgresRegistryObjectAccessAuthorizer(
  database,
  new Map([['employee', new EmployeeObjectInstanceResolver(employees)]]),
);
const application = buildApp(
  {
    businessData: new BusinessDataRepository(database),
    loginRateLimiter: new LoginRateLimiter(config.loginRateLimit),
    auth,
    ...(workbenchLogin ? { workbenchLogin } : {}),
    organizations: new PostgresOrganizationRepository(database),
    employees,
    authorization: new PostgresAuthorizationRepository(database),
    audit: new PostgresAuditRepository(database),
    masterData: new PostgresMasterDataRepository(database),
    tenantSettings: new PostgresTenantSettingsRepository(database),
    numbers: new PostgresNumberRepository(database),
    rules: new PostgresRuleRepository(database),
    workflows: new PostgresWorkflowRepository(database, undefined, objectAccess),
    objectAccess,
    notifications: new PostgresNotificationRepository(database),
    attachments: new PostgresAttachmentRepository(
      database,
      new LocalAttachmentStorage(config.attachmentStorage.directory),
      objectAccess,
    ),
    events: new PostgresEventRepository(database),
    businessObjects: new PostgresBusinessObjectRepository(database),
    crm: new PostgresCrmRepository(database),
    commercial: new PostgresCommercialRepository(database),
    quoteApprovalTasks: new PostgresQuoteApprovalTaskRepository(database),
    quoteToCash: new PostgresQuoteToCashRepository(database),
    commissions: new PostgresCommissionRepository(database),
    order360: new PostgresOrder360Repository(database),
    risks: new PostgresRiskRepository(database),
    dashboard: new PostgresDashboardRepository(database),
    manufacturing: new PostgresManufacturingRepository(database),
    procurement: new PostgresProcurementRepository(database),
    mrp: new PostgresMrpScheduleChangeRepository(database),
    production: new PostgresProductionRepository(database),
    productionCosts: new PostgresProductionCostRepository(database),
    quality: new PostgresQualityRepository(database),
    shipments: new PostgresShipmentRepository(database),
    collections: new PostgresCollectionRepository(database),
    complaints: new PostgresComplaintRepository(database),
    businessDocuments: new PostgresBusinessDocumentRepository(database),
    businessDocumentArchive: new PostgresBusinessDocumentArchiveRepository(database),
    contractDocuments: new PostgresContractDocumentRepository(database),
    ...(config.websiteLeadIngestSecret
      ? {
          websiteLeads: new PostgresWebsiteLeadIngestor(database, config.websiteLeadIngestSecret),
        }
      : {}),
    release: {
      sha: process.env.KINGTURF_RELEASE_SHA ?? 'development',
      environment: process.env.KINGTURF_RELEASE_ENVIRONMENT ?? config.nodeEnv,
      ...(process.env.KINGTURF_RELEASE_BUILT_AT
        ? { builtAt: process.env.KINGTURF_RELEASE_BUILT_AT }
        : {}),
    },
    readiness: async () => {
      try {
        await database.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    logger: {
      write(entry) {
        process.stdout.write(`${JSON.stringify(entry)}\n`);
      },
    },
    telemetry: new StructuredTelemetry((entry) => {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    }),
  },
  { enforceCsp: config.cspEnforce, browserSession: config.browserSession },
);
const app = applyWriteFence(application, writeFenceEnabled());
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const chunks: Buffer[] = [];
  let received = 0;
  const maximumBodyBytes = 35_000_000;
  const declared = Number(request.headers['content-length'] ?? 0);
  const rejectOversized = (): void => {
    const result = app.rejectOversized(request.headers['x-correlation-id'] as string | undefined);
    response.writeHead(result.statusCode, {
      'content-type': 'application/json; charset=utf-8',
      ...outgoingHttpHeaders(result.headers),
    });
    response.end(JSON.stringify(result.body));
  };
  if (Number.isFinite(declared) && declared > maximumBodyBytes) {
    rejectOversized();
    return;
  }
  for await (const chunk of request) {
    received += Buffer.byteLength(chunk);
    if (received > maximumBodyBytes) {
      rejectOversized();
      return;
    }
    chunks.push(Buffer.from(chunk));
  }
  let body: unknown;
  try {
    body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
  } catch {
    body = undefined;
  }
  const sessionHeaders = incomingSessionHeaders(request);
  const result = await app.dispatch({
    ...sessionHeaders,
    method: request.method ?? 'GET',
    peerAddress: request.socket.remoteAddress,
    forwardedFor: request.headersDistinct['x-forwarded-for'],
    pathname: url.pathname,
    query: Object.fromEntries(url.searchParams),
    hasQuery: (request.url ?? '').includes('?'),
    headers: {
      ...sessionHeaders.headers,
      authorization: request.headers.authorization,
      'x-correlation-id': request.headers['x-correlation-id'] as string | undefined,
      'idempotency-key': request.headers['idempotency-key'] as string | undefined,
      'x-kingturf-timestamp': request.headers['x-kingturf-timestamp'] as string | undefined,
      'x-kingturf-signature': request.headers['x-kingturf-signature'] as string | undefined,
    },
    body,
  });
  response.writeHead(result.statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...outgoingHttpHeaders(result.headers),
  });
  response.end(JSON.stringify(result.body));
});
server.on('error', (failure) => {
  console.error(failure);
  process.exit(1);
});
const shutdown = (): void => {
  server.close(async (failure) => {
    await database.close();
    process.exit(failure ? 1 : 0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.listen(config.api.port, config.api.host);
