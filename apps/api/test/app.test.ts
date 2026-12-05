import { describe, expect, it, vi } from 'vitest';
import type {
  AuthorizationContext,
  AuthorizationRepository,
  EmployeeRepository,
  OrganizationRepository,
} from '@kingturf/domain';
import { DomainError } from '@kingturf/domain';
import type {
  Customer360Dto,
  CustomerDto,
  DataScope,
  EmployeeDto,
  OrganizationDto,
} from '@kingturf/types';
import { buildApp, type ApiDependencies } from '../src/app.js';
import type { PostgresCrmRepository } from '../src/crm-repositories.js';
import type { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import type { PostgresCommissionRepository } from '../src/commission-repositories.js';
import type { PostgresOrder360Repository } from '../src/order-360-repositories.js';
import type { PostgresRiskRepository } from '../src/risk-repositories.js';
import type { PostgresDashboardRepository } from '../src/dashboard-repositories.js';
import type { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import type { PostgresProcurementRepository } from '../src/procurement-repositories.js';
import type { PostgresMrpRepository } from '../src/mrp-repositories.js';
import type { PostgresProductionRepository } from '../src/production-repositories.js';
import type { PostgresShipmentRepository } from '../src/shipment-repositories.js';
import type { PostgresCollectionRepository } from '../src/collection-repositories.js';
import type { PostgresComplaintRepository } from '../src/complaint-repositories.js';
import type { AuthenticationService } from '../src/security.js';
import type { PostgresWebsiteLeadIngestor } from '../src/website-lead-ingest.js';

const employeeId = '10000000-0000-4000-8000-000000000001';
const companyId = '20000000-0000-4000-8000-000000000002';
const targetId = '30000000-0000-4000-8000-000000000003';
const organizationId = '40000000-0000-4000-8000-000000000004';
const context = (permissions: AuthorizationContext['permissions']): AuthorizationContext => ({
  actor: { employeeId, companyId },
  permissions,
});
const grant = (
  capability: `${string}:${string}`,
  scopes: readonly DataScope[] = ['COMPANY'],
  fields: null | readonly string[] = null,
): AuthorizationContext['permissions'] => new Map([[capability, { scopes, fields }]]);
const organization: OrganizationDto = {
  id: organizationId,
  ownerOrganizationId: companyId,
  parentId: null,
  code: 'OPS',
  name: 'Operations',
  locale: 'zh-CN',
  currency: 'CNY',
  active: true,
  version: 1,
};
const employee: EmployeeDto = {
  id: targetId,
  companyId,
  organizationId,
  employeeNumber: 'E-1',
  displayName: 'Employee',
  email: 'employee@example.test',
  active: true,
  version: 1,
};

function dependencies(authContext: AuthorizationContext | null) {
  const logout = vi.fn(() => Promise.resolve());
  const provisionIdentity = vi.fn(() => Promise.resolve());
  const auth = {
    authenticate: vi.fn(() => Promise.resolve(authContext)),
    login: vi.fn(() => Promise.resolve({ token: 'opaque', expiresAt: new Date().toISOString() })),
    logout,
    changePassword: vi.fn(() => Promise.resolve()),
    provisionIdentity,
  } as unknown as AuthenticationService;
  const organizations = {
    create: vi.fn(() => Promise.resolve(organization)),
    findById: vi.fn(() => Promise.resolve(organization)),
    // B2（TD-API-003）：治理列表统一返回 { items, nextCursor } 分页信封。
    list: vi.fn(() => Promise.resolve({ items: [organization], nextCursor: null })),
    update: vi.fn(() => Promise.resolve(organization)),
  } satisfies OrganizationRepository;
  const employees = {
    create: vi.fn(() => Promise.resolve(employee)),
    findById: vi.fn(() => Promise.resolve(employee)),
    getOwnProfile: vi.fn(() =>
      Promise.resolve({
        displayName: employee.displayName,
        employeeNumber: employee.employeeNumber,
        organizationName: 'Team',
        workEmail: employee.email,
        preferredName: null,
        version: employee.version,
      }),
    ),
    updateOwnPreferredName: vi.fn(() =>
      Promise.resolve({
        displayName: employee.displayName,
        employeeNumber: employee.employeeNumber,
        organizationName: 'Team',
        workEmail: employee.email,
        preferredName: null,
        version: employee.version,
      }),
    ),
    list: vi.fn(() => Promise.resolve({ items: [employee], nextCursor: null })),
    update: vi.fn(() => Promise.resolve(employee)),
  } satisfies EmployeeRepository;
  const assign = vi.fn(() => Promise.resolve());
  const grantPermission = vi.fn(() => Promise.resolve());
  const grantScope = vi.fn(() =>
    Promise.resolve({
      id: targetId,
      employeeId,
      permissionId: organizationId,
      scope: 'TEAM' as const,
      organizationId,
    }),
  );
  const authorization = {
    listRoles: vi.fn(() => Promise.resolve([])),
    createRole: vi.fn(() =>
      Promise.resolve({
        id: targetId,
        organizationId: companyId,
        code: 'ADMIN',
        name: 'Admin',
        version: 1,
      }),
    ),
    listPermissions: vi.fn(() => Promise.resolve([])),
    createPermission: vi.fn(),
    listGrants: vi.fn(() => Promise.resolve([])),
    grant: grantPermission,
    revoke: vi.fn(() => Promise.resolve()),
    listAssignments: vi.fn(() => Promise.resolve([])),
    assign,
    unassign: vi.fn(() => Promise.resolve()),
    listScopeGrants: vi.fn(() => Promise.resolve([])),
    grantScope,
    revokeScope: vi.fn(() => Promise.resolve()),
  } as unknown as AuthorizationRepository;
  const crmAssign = vi.fn(() => Promise.resolve({ id: targetId }));
  const crmCustomer360 = vi.fn<() => Promise<Customer360Dto>>(() =>
    Promise.resolve({
      customer: {
        id: targetId,
        tenantId: companyId,
        customerNumber: 'C-1',
        name: 'Customer',
        normalizedName: 'customer',
        status: 'ACTIVE',
        ownerId: null,
        ownerOrganizationId: null,
        tags: [],
        version: 1,
        createdAt: '2026-08-13T00:00:00.000Z',
        updatedAt: '2026-08-13T00:00:00.000Z',
      },
      contacts: [],
      ownership: [],
      leads: [],
      opportunities: [],
      activities: [],
      unavailableSections: ['orders', 'finance'],
    }),
  );
  const crmClaimLead = vi.fn<() => Promise<Record<string, unknown>>>(() =>
    Promise.resolve({ id: targetId, status: 'CLAIMED' }),
  );
  const crmTransitionLead = vi.fn(() => Promise.resolve({ id: targetId }));
  const crmListCustomers = vi.fn(() => Promise.resolve<CustomerDto[]>([]));
  const crmCreateActivity = vi.fn(() => Promise.resolve({ id: targetId }));
  const crmCreateContact = vi.fn(() => Promise.resolve({ id: targetId }));
  const crm = {
    listCustomers: crmListCustomers,
    findCustomer: vi.fn(() => Promise.resolve({ id: targetId, name: 'Customer' })),
    createCustomer: vi.fn(() => Promise.resolve({ id: targetId })),
    transitionCustomer: vi.fn(() => Promise.resolve({ id: targetId })),
    createContact: crmCreateContact,
    listLeads: vi.fn(() => Promise.resolve([])),
    createLead: vi.fn(() => Promise.resolve({ id: targetId })),
    claimLead: crmClaimLead,
    transitionLead: crmTransitionLead,
    assign: crmAssign,
    createActivity: crmCreateActivity,
    customer360: crmCustomer360,
  } as unknown as PostgresCrmRepository;
  const commissionAccrue = vi.fn(() =>
    Promise.resolve({ id: targetId, effectiveState: 'FROZEN', commissionAmount: '300' }),
  );
  const commissionTransition = vi.fn(() =>
    Promise.resolve({ id: targetId, state: 'RELEASED', amount: '0' }),
  );
  const commissions = {
    listPolicies: vi.fn(() => Promise.resolve([])),
    createPolicy: vi.fn(() => Promise.resolve({ id: targetId, status: 'PUBLISHED' })),
    createPolicyVersion: vi.fn(() => Promise.resolve({ id: targetId, status: 'DRAFT' })),
    publishPolicyVersion: vi.fn(() => Promise.resolve({ id: targetId, status: 'PUBLISHED' })),
    listCases: vi.fn(() => Promise.resolve([])),
    accrue: commissionAccrue,
    transition: commissionTransition,
  } as unknown as PostgresCommissionRepository;
  const order360Get = vi.fn(() =>
    Promise.resolve({
      order: { id: targetId, order_number: 'SO-1', total: '950000', canonical_hash: 'secret' },
      customer: { id: organizationId, name: 'Customer' },
      quote: { id: employeeId, quoteNumber: 'Q-1' },
      receivables: [{ id: targetId, remaining_amount: '0' }],
      anomalies: [],
      timeline: [
        { type: 'ORDER_RELEASED', label: 'SO-1' },
        { type: 'QUOTE_ISSUED', label: 'Q-1' },
      ],
    }),
  );
  const order360 = { get: order360Get } as unknown as PostgresOrder360Repository;
  const riskEvaluate = vi.fn(() =>
    Promise.resolve({ id: targetId, severity: 'HIGH', score: 45, taskId: organizationId }),
  );
  const riskTransition = vi.fn(() =>
    Promise.resolve({ taskId: targetId, state: 'CLOSED', eventId: organizationId }),
  );
  const riskCanRead = vi.fn(() => Promise.resolve(true));
  const risks = {
    canReadResult: riskCanRead,
    listPolicies: vi.fn(() => Promise.resolve([])),
    listEvaluations: vi.fn(() => Promise.resolve([])),
    createPolicy: vi.fn(() => Promise.resolve({ id: targetId, status: 'PUBLISHED' })),
    createPolicyVersion: vi.fn(() => Promise.resolve({ id: targetId, status: 'DRAFT' })),
    publishPolicyVersion: vi.fn(() => Promise.resolve({ id: targetId, status: 'PUBLISHED' })),
    evaluate: riskEvaluate,
    transitionTask: riskTransition,
  } as unknown as PostgresRiskRepository;
  const dashboardGet = vi.fn(() =>
    Promise.resolve({
      filters: { from: '2026-01-01', to: '2027-01-01', currency: 'CNY' },
      refreshedAt: '2026-08-16T00:00:00.000Z',
      metrics: {
        bookedRevenue: { value: '950000', source: 'sales_orders' },
        openReceivable: { value: '0', source: 'ar_open_item_balances' },
        activeRisks: { value: 1, source: 'risk_evaluations' },
      },
      drilldowns: { orders: [{ id: targetId }], overdue: [], risks: [{ id: organizationId }] },
    }),
  );
  const dashboard = { get: dashboardGet } as unknown as PostgresDashboardRepository;
  const manufacturingList = vi.fn(() => Promise.resolve([{ id: targetId, sku: 'FG-KT-50' }]));
  const manufacturingCreateItem = vi.fn(() =>
    Promise.resolve({ id: targetId, itemId: organizationId, status: 'PUBLISHED' }),
  );
  const manufacturingCreateBom = vi.fn(() =>
    Promise.resolve({ id: targetId, bomId: organizationId, status: 'DRAFT' }),
  );
  const manufacturingCreateRouting = vi.fn(() =>
    Promise.resolve({ id: targetId, routingId: organizationId, status: 'DRAFT' }),
  );
  const manufacturingPublish = vi.fn(() => Promise.resolve({ id: targetId, status: 'PUBLISHED' }));
  const manufacturing = {
    list: manufacturingList,
    createItem: manufacturingCreateItem,
    createBom: manufacturingCreateBom,
    createRouting: manufacturingCreateRouting,
    publish: manufacturingPublish,
  } as unknown as PostgresManufacturingRepository;
  const procurementList = vi.fn(() =>
    Promise.resolve([{ id: targetId, supplierNumber: 'SUP-1', code: 'RAW-A01', name: '原料一区' }]),
  );
  const procurementCreateSupplier = vi.fn(() =>
    Promise.resolve({ id: targetId, status: 'ACTIVE' }),
  );
  const procurementQualify = vi.fn(() => Promise.resolve({ id: targetId, status: 'APPROVED' }));
  const procurementCreateRfq = vi.fn(() => Promise.resolve({ id: targetId, status: 'ISSUED' }));
  const procurementCreateQuote = vi.fn(() => Promise.resolve({ id: targetId }));
  const procurementCreateOrder = vi.fn(() => Promise.resolve({ id: targetId, status: 'ISSUED' }));
  const procurementIssue = vi.fn(() => Promise.resolve({ id: targetId, status: 'ISSUED' }));
  const procurementReceive = vi.fn(() => Promise.resolve({ id: targetId, status: 'RECEIVED' }));
  const procurementMove = vi.fn(() => Promise.resolve({ id: targetId, sequence: '1' }));
  const procurementCreateLocation = vi.fn(() => Promise.resolve({ id: targetId, active: true }));
  const procurement = {
    list: procurementList,
    createSupplier: procurementCreateSupplier,
    qualifySupplier: procurementQualify,
    createRfq: procurementCreateRfq,
    createSupplierQuote: procurementCreateQuote,
    createPurchaseOrder: procurementCreateOrder,
    issueRfq: procurementIssue,
    issuePurchaseOrder: procurementIssue,
    receive: procurementReceive,
    move: procurementMove,
    createLocation: procurementCreateLocation,
  } as unknown as PostgresProcurementRepository;
  const mrpList = vi.fn(() => Promise.resolve([{ id: targetId, runNumber: 'MRP-1' }]));
  const mrpCreatePolicy = vi.fn(() => Promise.resolve({ id: targetId, makeOrBuy: 'BUY' }));
  const mrpCreateDemand = vi.fn(() => Promise.resolve({ id: targetId, quantity: '8000' }));
  const mrpRun = vi.fn(() =>
    Promise.resolve({ id: targetId, status: 'COMPUTED', proposalCount: 3 }),
  );
  const mrpTransition = vi.fn(() =>
    Promise.resolve({ id: targetId, state: 'APPROVED', sequence: 2 }),
  );
  const mrp = {
    list: mrpList,
    createPolicy: mrpCreatePolicy,
    createDemand: mrpCreateDemand,
    run: mrpRun,
    transitionProposal: mrpTransition,
  } as unknown as PostgresMrpRepository;
  const productionList = vi.fn(() => Promise.resolve([{ id: targetId, state: 'DRAFT' }]));
  const productionCreate = vi.fn(() => Promise.resolve({ id: targetId, state: 'DRAFT' }));
  const productionTransition = vi.fn(() =>
    Promise.resolve({ id: targetId, state: 'IN_PROGRESS', sequence: 3 }),
  );
  const productionMaterial = vi.fn(() =>
    Promise.resolve({ id: targetId, transactionType: 'ISSUE' }),
  );
  const productionReport = vi.fn(() => Promise.resolve({ id: targetId, goodQuantity: '100' }));
  const productionOutput = vi.fn(() => Promise.resolve({ id: targetId, rollNumber: 'ROLL-001' }));
  const production = {
    list: productionList,
    create: productionCreate,
    transition: productionTransition,
    transactMaterial: productionMaterial,
    reportOperation: productionReport,
    createOutput: productionOutput,
  } as unknown as PostgresProductionRepository;
  const shipmentList = vi.fn(() => Promise.resolve([{ id: targetId, state: 'READY' }]));
  const shipmentRequestForRoll = vi.fn(() => Promise.resolve({ id: targetId, state: 'READY' }));
  const shipmentTransition = vi.fn(() => Promise.resolve({ id: targetId, state: 'RELEASED' }));
  const shipmentDispatch = vi.fn(() => Promise.resolve({ id: targetId, state: 'DISPATCHED' }));
  const shipmentTrack = vi.fn(() => Promise.resolve({ id: targetId, state: 'DELIVERED' }));
  const shipments = {
    list: shipmentList,
    requestForRoll: shipmentRequestForRoll,
    transition: shipmentTransition,
    dispatch: shipmentDispatch,
    track: shipmentTrack,
  } as unknown as PostgresShipmentRepository;
  const collectionList = vi.fn(() => Promise.resolve([{ id: targetId, state: 'OPEN' }]));
  const collectionCreate = vi.fn(() => Promise.resolve({ id: targetId, state: 'OPEN' }));
  const collectionFollowup = vi.fn(() => Promise.resolve({ id: targetId, state: 'CONTACTING' }));
  const collectionPromise = vi.fn(() => Promise.resolve({ id: targetId, state: 'PENDING' }));
  const collectionPromiseDecision = vi.fn(() =>
    Promise.resolve({ promiseId: targetId, state: 'BROKEN', caseState: 'PROMISE_BROKEN' }),
  );
  const collectionLegalRequest = vi.fn(() => Promise.resolve({ id: targetId, state: 'REQUESTED' }));
  const collectionLegalDecision = vi.fn(() =>
    Promise.resolve({ legalHandoffId: targetId, state: 'ACCEPTED' }),
  );
  const collectionEvidencePackage = vi.fn(() => Promise.resolve({ id: targetId, state: 'READY' }));
  const collectionTransition = vi.fn(() => Promise.resolve({ caseId: targetId, state: 'CLOSED' }));
  const collections = {
    list: collectionList,
    createCase: collectionCreate,
    addFollowup: collectionFollowup,
    createPromise: collectionPromise,
    decidePromise: collectionPromiseDecision,
    requestLegal: collectionLegalRequest,
    decideLegal: collectionLegalDecision,
    generateEvidencePackage: collectionEvidencePackage,
    transitionCase: collectionTransition,
  } as unknown as PostgresCollectionRepository;
  const complaintList = vi.fn(() =>
    Promise.resolve({ items: [{ id: targetId, state: 'REPORTED' }], nextCursor: null }),
  );
  const complaintGet = vi.fn(() => Promise.resolve({ id: targetId, state: 'REPORTED' }));
  const complaintCreate = vi.fn(() => Promise.resolve({ id: targetId, state: 'REPORTED' }));
  const complaintSlaList = vi.fn(() =>
    Promise.resolve([{ id: targetId, policyCode: 'KT-SLA', version: 1, severity: 'MAJOR' }]),
  );
  const complaintSlaCreate = vi.fn(() =>
    Promise.resolve({ id: targetId, policyCode: 'KT-SLA', version: 1, severity: 'MAJOR' }),
  );
  const complaintTransition = vi.fn(() =>
    Promise.resolve({ id: targetId, state: 'TRIAGED', version: 2 }),
  );
  const complaintBatchTriage = vi.fn(() =>
    Promise.resolve({
      requested: 1,
      succeeded: 1,
      rejected: 0,
      failed: 0,
      items: [{ id: targetId, status: 'SUCCEEDED' as const }],
    }),
  );
  const complaintCloseCapa = vi.fn(() =>
    Promise.resolve({ id: targetId, state: 'CLOSED', version: 6 }),
  );
  const complaints = {
    list: complaintList,
    getById: complaintGet,
    createComplaint: complaintCreate,
    listSlaPolicies: complaintSlaList,
    createSlaPolicy: complaintSlaCreate,
    transitionComplaint: complaintTransition,
    createNcr: vi.fn(() => Promise.resolve({ id: targetId, state: 'OPEN' })),
    transitionNcr: vi.fn(() => Promise.resolve({ id: targetId, state: 'CONTAINED' })),
    createCapa: vi.fn(() => Promise.resolve({ id: targetId, state: 'OPEN' })),
    addCapaAction: vi.fn(() => Promise.resolve({ id: targetId, state: 'OPEN' })),
    completeCapaAction: vi.fn(() => Promise.resolve({ id: targetId })),
    verifyCapa: vi.fn(() => Promise.resolve({ id: targetId, state: 'VERIFIED' })),
    closeCapa: complaintCloseCapa,
    batchTriage: complaintBatchTriage,
  } as unknown as PostgresComplaintRepository;
  return {
    auth,
    provisionIdentity,
    organizations,
    employees,
    authorization,
    crm,
    commissions,
    order360,
    risks,
    dashboard,
    manufacturing,
    manufacturingList,
    manufacturingCreateItem,
    manufacturingCreateBom,
    manufacturingCreateRouting,
    manufacturingPublish,
    procurement,
    procurementList,
    procurementCreateSupplier,
    procurementQualify,
    procurementCreateRfq,
    procurementCreateQuote,
    procurementCreateOrder,
    procurementIssue,
    procurementReceive,
    procurementMove,
    procurementCreateLocation,
    mrp,
    mrpList,
    mrpCreatePolicy,
    mrpCreateDemand,
    mrpRun,
    mrpTransition,
    production,
    productionList,
    productionCreate,
    productionTransition,
    productionMaterial,
    productionReport,
    productionOutput,
    shipments,
    collections,
    complaints,
    shipmentList,
    shipmentRequestForRoll,
    shipmentTransition,
    shipmentDispatch,
    shipmentTrack,
    collectionList,
    collectionCreate,
    collectionFollowup,
    collectionPromise,
    collectionPromiseDecision,
    collectionLegalRequest,
    collectionLegalDecision,
    collectionEvidencePackage,
    collectionTransition,
    complaintList,
    complaintGet,
    complaintCreate,
    complaintSlaList,
    complaintSlaCreate,
    complaintTransition,
    complaintBatchTriage,
    complaintCloseCapa,
    dashboardGet,
    riskEvaluate,
    riskTransition,
    riskCanRead,
    order360Get,
    commissionAccrue,
    commissionTransition,
    crmAssign,
    crmCustomer360,
    crmClaimLead,
    crmTransitionLead,
    crmListCustomers,
    crmCreateActivity,
    crmCreateContact,
    assign,
    grantPermission,
    grantScope,
    logout,
  };
}
const dispatch = (
  deps: ApiDependencies,
  method: string,
  pathname: string,
  body?: unknown,
  correlationId?: string,
  idempotencyKey?: string,
) =>
  buildApp(deps).dispatch({
    method,
    pathname,
    headers: {
      authorization: 'Bearer opaque',
      'x-correlation-id': correlationId,
      'idempotency-key': idempotencyKey,
    },
    body,
  });

describe('uniform API security response headers (TD-SEC-004)', () => {
  const expectedHeaders = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-correlation-id': targetId,

    'content-security-policy-report-only':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  };

  it.each([
    ['health', 'GET', '/health', 200],
    ['release', 'GET', '/version', 200],
    ['session', 'GET', '/api/v1/auth/session', 200],
    ['logout', 'POST', '/api/v1/auth/logout', 204],
    ['invalid body', 'POST', '/api/v1/auth/login', 400],
    ['permission denied', 'GET', '/api/v1/employees', 403],
    ['unknown route', 'GET', '/api/v1/nonexistent-security-header-probe', 404],
    ['readiness unavailable', 'GET', '/ready', 503],
  ] as const)('adds the same headers to %s responses', async (_, method, pathname, status) => {
    const response = await dispatch(
      dependencies(context(new Map())),
      method,
      pathname,
      undefined,
      targetId,
    );
    expect(response.statusCode).toBe(status);
    expect(response.headers).toMatchObject(expectedHeaders);
  });

  it('adds the same headers to unauthenticated responses', async () => {
    const response = await buildApp(dependencies(null)).dispatch({
      method: 'GET',
      pathname: '/api/v1/session',
      headers: { 'x-correlation-id': targetId },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers).toMatchObject(expectedHeaders);
  });

  it('adds the same headers to unexpected application errors without leaking the error', async () => {
    const deps = dependencies(context(new Map()));
    vi.spyOn(deps.auth, 'authenticate').mockRejectedValueOnce(
      new Error('synthetic header probe failure'),
    );
    const response = await dispatch(deps, 'GET', '/api/v1/session', undefined, targetId);
    expect(response.statusCode).toBe(500);
    expect(response.body).toEqual({
      error: { code: 'internal_error', message: 'Internal server error', correlationId: targetId },
    });
    expect(response.headers).toMatchObject(expectedHeaders);
  });

  it('adds the same headers to transport oversized rejections', () => {
    const response = buildApp().rejectOversized(targetId);
    expect(response.statusCode).toBe(413);
    expect(response.headers).toMatchObject(expectedHeaders);
  });

  it('adds the same headers when application dependencies are unavailable', async () => {
    const response = await buildApp().dispatch({
      method: 'GET',
      pathname: '/api/v1/session',
      headers: { 'x-correlation-id': targetId },
    });
    expect(response.statusCode).toBe(503);
    expect(response.headers).toMatchObject(expectedHeaders);
  });
});

describe('authentication and protected API contracts', () => {
  it('accepts authenticated website lead ingestion without an employee session', async () => {
    const ingest = vi.fn(() =>
      Promise.resolve({
        leadId: targetId,
        externalRef: 'KT-TEST-001',
        status: 'POOL' as const,
        duplicate: false,
      }),
    );
    const deps = {
      ...dependencies(null),
      websiteLeads: { ingest } as unknown as PostgresWebsiteLeadIngestor,
    };
    const response = await buildApp(deps).dispatch({
      method: 'POST',
      pathname: '/api/v1/integrations/website/leads',
      headers: {
        'x-kingturf-timestamp': '1787961600',
        'x-kingturf-signature': `sha256=${'a'.repeat(64)}`,
      },
      body: { externalRef: 'KT-TEST-001' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.body).toMatchObject({ leadId: targetId, status: 'POOL' });
    expect(ingest).toHaveBeenCalledWith(
      { externalRef: 'KT-TEST-001' },
      '1787961600',
      `sha256=${'a'.repeat(64)}`,
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
  });
  it('default-denies and DataScope-filters opportunity technical solution reads', async () => {
    const listTechnicalSolutions = vi.fn(() =>
      Promise.resolve([
        {
          id: targetId,
          technicalSolutionId: organizationId,
          opportunityId: targetId,
          code: 'TS-001',
          revision: 1,
          status: 'FINAL' as const,
          ctrVersionId: employeeId,
          specification: { productFamily: 'KingTurf Pro' },
          assumptions: [],
          createdAt: '2026-08-18T00:00:00.000Z',
        },
      ]),
    );
    const commercial = { listTechnicalSolutions } as unknown as PostgresCommercialRepository;
    const denied = await dispatch(
      { ...dependencies(context(new Map())), commercial },
      'GET',
      `/api/v1/opportunities/${targetId}/technical-solutions`,
    );
    expect(denied.statusCode).toBe(403);
    expect(listTechnicalSolutions).not.toHaveBeenCalled();

    const allowed = await dispatch(
      {
        ...dependencies(
          context(grant('technical-solution:read', ['TEAM'], ['code', 'status', 'revision'])),
        ),
        commercial,
      },
      'GET',
      `/api/v1/opportunities/${targetId}/technical-solutions`,
    );
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body).toEqual({
      items: [{ id: targetId, code: 'TS-001', revision: 1, status: 'FINAL' }],
    });
    expect(listTechnicalSolutions).toHaveBeenCalledWith(
      targetId,
      expect.objectContaining({ employeeId, companyId }),
      ['TEAM'],
      [],
    );
  });
  it('serves paginated cost matrix summaries and permission-scoped details', async () => {
    const listCostMatrixSummaries = vi.fn(() =>
      Promise.resolve({
        items: [{ id: targetId, code: 'KT-50', name: '50mm 标准模型', factorCount: 13 }],
        total: 36,
      }),
    );
    const getCostMatrix = vi.fn(() =>
      Promise.resolve({ id: targetId, code: 'KT-50', factors: [], calculations: [] }),
    );
    const commercial = {
      listCostMatrixSummaries,
      getCostMatrix,
    } as unknown as PostgresCommercialRepository;
    const deps = {
      ...dependencies(context(grant('cost-matrix:read'))),
      commercial,
    };

    const summary = await buildApp(deps).dispatch({
      method: 'GET',
      pathname: '/api/v1/cost-matrix-summaries',
      query: {
        page: '2',
        pageSize: '20',
        q: '50mm',
        attention: 'NEEDS_CALCULATION',
        sort: 'UPDATED',
      },
      headers: { authorization: 'Bearer opaque' },
    });

    expect(summary.statusCode).toBe(200);
    expect(summary.body).toMatchObject({ total: 36, page: 2, pageSize: 20 });
    expect(listCostMatrixSummaries).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 2,
        pageSize: 20,
        query: '50mm',
        attention: 'NEEDS_CALCULATION',
        sort: 'UPDATED',
      }),
      expect.objectContaining({ companyId, employeeId }),
      ['COMPANY'],
    );

    const detail = await dispatch(deps, 'GET', `/api/v1/cost-matrices/${targetId}`);
    expect(detail.statusCode).toBe(200);
    expect(getCostMatrix).toHaveBeenCalledWith(
      targetId,
      expect.objectContaining({ companyId, employeeId }),
      ['COMPANY'],
      false,
    );
    for (const [scopes, allowed] of [
      [['SELF'], false],
      [['COMPANY'], true],
    ] as const) {
      const adminDeps = {
        ...dependencies(
          context(new Map([...grant('cost-matrix:read'), ...grant('audit:read', scopes)])),
        ),
        commercial,
      };
      await dispatch(adminDeps, 'GET', `/api/v1/cost-matrices/${targetId}`);
      expect(getCostMatrix).toHaveBeenLastCalledWith(
        targetId,
        expect.objectContaining({ companyId }),
        ['COMPANY'],
        allowed,
      );
    }
  });
  it('supports login, session validation, and logout', async () => {
    const deps = dependencies(context(new Map()));
    expect(
      (
        await buildApp(deps).dispatch({
          method: 'POST',
          pathname: '/api/v1/auth/token-login',
          headers: { 'content-type': 'application/json' },
          body: { login: 'admin', password: 'correct-password' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await dispatch(deps, 'GET', '/api/v1/auth/session')).body).toEqual({
      employeeId,
      companyId,
      displayName: 'Employee',
      employeeNumber: 'E-1',
      preferredName: null,
      credentialState: 'OK',
      permissions: [],
    });
    expect((await dispatch(deps, 'POST', '/api/v1/auth/logout')).statusCode).toBe(204);
    expect(deps.logout).toHaveBeenCalledWith(
      'opaque',
      expect.anything(),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
  });
  it('rejects missing/invalid sessions and defaults to deny', async () => {
    const missing = dependencies(null);
    expect(
      (await buildApp(missing).dispatch({ method: 'GET', pathname: '/api/v1/employees' }))
        .statusCode,
    ).toBe(401);
    const denied = dependencies(context(new Map()));
    expect((await dispatch(denied, 'GET', '/api/v1/employees')).statusCode).toBe(403);
    expect(denied.employees.list).not.toHaveBeenCalled();
  });
  it('requires authorization management before provisioning an employee identity', async () => {
    const denied = dependencies(context(new Map()));
    const deniedResponse = await dispatch(denied, 'PUT', `/api/v1/employees/${targetId}/identity`, {
      login: 'kt-cost-approver',
      password: 'correct horse battery',
    });
    expect(deniedResponse.statusCode).toBe(403);

    const allowed = dependencies(context(grant('authorization:manage')));
    const allowedResponse = await dispatch(
      allowed,
      'PUT',
      `/api/v1/employees/${targetId}/identity`,
      { login: 'kt-cost-approver', password: 'correct horse battery' },
    );
    expect(allowedResponse.statusCode).toBe(204);
    expect(allowed.provisionIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ actor: { employeeId, companyId } }),
      targetId,
      'kt-cost-approver',
      'correct horse battery',
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
  });
});

describe('CRM HTTP contracts', () => {
  it('rejects blank and malformed contact identities before persistence', async () => {
    const deps = dependencies(context(grant('customer:update', ['COMPANY'], ['contacts'])));
    for (const body of [
      { name: 'Blank', email: '   ', phone: null },
      { name: 'Bad email', email: 'not-an-email', phone: null },
      { name: 'Bad phone', email: null, phone: '++--' },
      { name: 'Phone letters', email: null, phone: 'call 1234567' },
      { name: 'Missing', email: null, phone: null },
      { name: 'Wrong type', email: 42, phone: '+12025550100' },
    ])
      expect(
        (await dispatch(deps, 'POST', `/api/v1/customers/${targetId}/contacts`, body)).statusCode,
      ).toBe(400);
    expect(deps.crmCreateContact).not.toHaveBeenCalled();

    const valid = await dispatch(deps, 'POST', `/api/v1/customers/${targetId}/contacts`, {
      name: 'Buyer',
      email: ' Buyer@Example.TEST ',
      phone: '+86 138-0013-8000',
    });
    expect(valid.statusCode).toBe(201);
    expect(deps.crmCreateContact).toHaveBeenCalledWith(
      targetId,
      expect.objectContaining({ email: 'buyer@example.test', phone: '+8613800138000' }),
      expect.anything(),
      expect.anything(),
      ['COMPANY'],
      [],
    );
  });
  it('requires the distinct customer reassignment capability', async () => {
    const assignOnly = dependencies(context(grant('customer-ownership:assign')));
    const request = {
      assigneeId: targetId,
      expectedVersion: 1,
      reason: 'territory change',
      reassignment: true,
    };
    expect(
      (await dispatch(assignOnly, 'POST', `/api/v1/customers/${targetId}/ownership`, request))
        .statusCode,
    ).toBe(403);
    expect(assignOnly.crmAssign).not.toHaveBeenCalled();

    const reassign = dependencies(context(grant('customer-ownership:reassign', ['TEAM'])));
    expect(
      (await dispatch(reassign, 'POST', `/api/v1/customers/${targetId}/ownership`, request))
        .statusCode,
    ).toBe(200);
    expect(reassign.crmAssign).toHaveBeenCalledWith(
      'CUSTOMER',
      targetId,
      targetId,
      1,
      'territory change',
      expect.anything(),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
      true,
      ['TEAM'],
      [],
    );
  });

  it('passes independent read grants and DataScopes into Customer 360 sections', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['customer:read', { scopes: ['COMPANY'], fields: null }],
      ['customer-360:read', { scopes: ['COMPANY'], fields: null }],
      ['customer-ownership:read', { scopes: ['SELF'], fields: null }],
      ['lead:read', { scopes: ['TEAM'], fields: null }],
      ['opportunity:read', { scopes: ['REGION'], fields: null }],
    ]);
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', `/api/v1/customers/${targetId}/360`)).statusCode).toBe(200);
    expect(deps.crmCustomer360).toHaveBeenCalledWith(
      targetId,
      expect.anything(),
      ['COMPANY'],
      [],
      { email: true, phone: true },
      {
        ownership: { scopes: ['SELF'], anchors: [] },
        leads: { scopes: ['TEAM'], anchors: [] },
        opportunities: { scopes: ['REGION'], anchors: [] },
      },
    );
  });

  it('intersects Customer 360 identity fields with the base customer read grant', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['customer:read', { scopes: ['COMPANY'], fields: ['name'] }],
      ['customer-360:read', { scopes: ['COMPANY'], fields: null }],
    ]);
    const deps = dependencies(context(permissions));
    deps.crmCustomer360.mockResolvedValue({
      customer: {
        id: targetId,
        tenantId: companyId,
        name: 'Customer',
        normalizedName: 'customer',
        customerNumber: 'C-SECRET',
        status: 'ACTIVE',
        ownerId: employeeId,
        ownerOrganizationId: organizationId,
        tags: [],
        version: 1,
        createdAt: '2026-08-13T00:00:00.000Z',
        updatedAt: '2026-08-13T00:00:00.000Z',
      },
      contacts: [],
      ownership: [],
      leads: [],
      opportunities: [],
      activities: [],
      unavailableSections: ['orders', 'finance'],
    });
    const response = await dispatch(deps, 'GET', `/api/v1/customers/${targetId}/360`);
    expect(response.statusCode).toBe(200);
    expect((response.body as { customer: unknown }).customer).toEqual({
      id: targetId,
      name: 'Customer',
    });
  });

  it('rejects malformed activity timestamps at the HTTP boundary', async () => {
    const deps = dependencies(context(grant('customer-activity:create')));
    const response = await buildApp(deps).dispatch({
      method: 'POST',
      pathname: `/api/v1/customers/${targetId}/activities`,
      headers: {
        authorization: 'Bearer opaque',
        'idempotency-key': 'invalid-activity-time',
      },
      body: {
        leadId: null,
        type: 'CALL',
        occurredAt: 'not-a-timestamp',
        summary: 'Call',
        details: {},
      },
    });
    expect(response.statusCode).toBe(400);
    expect(deps.crmCreateActivity).not.toHaveBeenCalled();
  });

  it('validates pool claims and forwards the idempotency contract', async () => {
    const deps = dependencies(context(grant('lead-pool:claim', ['SELF'])));
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/leads/${targetId}/claim`, {
          expectedVersion: 1,
        })
      ).statusCode,
    ).toBe(400);
    expect(deps.crmClaimLead).not.toHaveBeenCalled();
    const response = await buildApp(deps).dispatch({
      method: 'POST',
      pathname: `/api/v1/leads/${targetId}/claim`,
      headers: { authorization: 'Bearer opaque', 'idempotency-key': 'claim-1' },
      body: { expectedVersion: 1 },
    });
    expect(response.statusCode).toBe(200);
    expect(deps.crmClaimLead).toHaveBeenCalledWith(
      targetId,
      1,
      expect.anything(),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
      'claim-1',
      ['SELF'],
      [],
    );
  });

  it('restricts pool release to claimed leads at the repository boundary', async () => {
    const deps = dependencies(context(grant('lead-pool:release', ['TEAM'])));
    const response = await dispatch(deps, 'POST', `/api/v1/leads/${targetId}/release`, {
      expectedVersion: 2,
      reason: 'Return to pool',
    });
    expect(response.statusCode).toBe(200);
    expect(deps.crmTransitionLead).toHaveBeenCalledWith(
      targetId,
      'POOL',
      2,
      'Return to pool',
      expect.anything(),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
      ['TEAM'],
      [],
      'CLAIMED',
    );
  });

  it('projects allowed fields and maps repository conflicts to HTTP 409', async () => {
    const projected = dependencies(context(grant('customer:read', ['COMPANY'], ['name'])));
    projected.crmListCustomers.mockResolvedValue([
      {
        id: targetId,
        tenantId: companyId,
        customerNumber: 'C-1',
        name: 'Visible name',
        normalizedName: 'visible name',
        status: 'PROSPECT',
        ownerId: null,
        ownerOrganizationId: null,
        tags: [],
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const list = await dispatch(projected, 'GET', '/api/v1/customers');
    expect(list.statusCode).toBe(200);
    expect(list.body).toEqual({
      items: [{ id: targetId, name: 'Visible name' }],
      nextCursor: null,
    });

    const conflict = dependencies(context(grant('customer-ownership:assign')));
    conflict.crmAssign.mockRejectedValue(
      new DomainError('conflict', 'Subject is already assigned'),
    );
    const response = await dispatch(conflict, 'POST', `/api/v1/customers/${targetId}/ownership`, {
      assigneeId: targetId,
      expectedVersion: 1,
      reason: 'duplicate',
      reassignment: false,
    });
    expect(response.statusCode).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'conflict' } });
  });

  it('returns only command identity when an action grant has no read grant', async () => {
    const deps = dependencies(context(grant('lead-pool:claim', ['SELF'])));
    deps.crmClaimLead.mockResolvedValue({
      id: targetId,
      tenantId: companyId,
      customerId: null,
      title: 'Secret lead',
      source: 'private campaign',
      status: 'CLAIMED',
      ownerId: employeeId,
      ownerOrganizationId: organizationId,
      version: 2,
      createdAt: '2026-08-13T00:00:00.000Z',
      updatedAt: '2026-08-13T00:00:00.000Z',
    });
    const response = await buildApp(deps).dispatch({
      method: 'POST',
      pathname: `/api/v1/leads/${targetId}/claim`,
      headers: { authorization: 'Bearer opaque', 'idempotency-key': 'claim-projected' },
      body: { expectedVersion: 1 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ id: targetId, version: 2 });
  });

  it('projects create responses when write grants have no matching read grant', async () => {
    const customerDeps = dependencies(context(grant('customer:create')));
    const customer = await dispatch(customerDeps, 'POST', '/api/v1/customers', {
      name: 'Secret customer',
      customerNumber: 'C-PRIVATE',
      tags: ['restricted'],
    });
    expect(customer.statusCode).toBe(201);
    expect(customer.body).toEqual({ id: targetId });

    const leadDeps = dependencies(context(grant('lead:create')));
    const lead = await dispatch(leadDeps, 'POST', '/api/v1/leads', {
      title: 'Secret lead',
      source: 'private',
      customerId: null,
      pool: true,
    });
    expect(lead.statusCode).toBe(201);
    expect(lead.body).toEqual({ id: targetId });
  });
});

describe('organization and employee tenant boundaries', () => {
  it('exercises organization create and tenant-qualified read', async () => {
    const createDeps = dependencies(context(grant('organization:create')));
    expect(
      (
        await dispatch(createDeps, 'POST', '/api/v1/organizations', {
          code: 'OPS',
          name: 'Operations',
        })
      ).statusCode,
    ).toBe(201);
    expect(createDeps.organizations.create).toHaveBeenCalledWith(
      expect.objectContaining({ ownerOrganizationId: companyId, currency: 'CNY', locale: 'zh-CN' }),
      expect.objectContaining({ companyId }),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    const readDeps = dependencies(context(grant('organization:read')));
    await dispatch(readDeps, 'GET', `/api/v1/organizations/${organizationId}`);
    expect(readDeps.organizations.findById).toHaveBeenCalledWith(organizationId, companyId);
  });
  it('passes update DataScope through and enforces field allowlists', async () => {
    const deps = dependencies(context(grant('employee:update', ['SELF'], ['displayName'])));
    expect(
      (
        await dispatch(deps, 'PATCH', `/api/v1/employees/${targetId}`, {
          displayName: 'New name',
          version: 1,
        })
      ).statusCode,
    ).toBe(200);
    expect(deps.employees.update).toHaveBeenCalledWith(
      targetId,
      companyId,
      expect.anything(),
      1,
      expect.anything(),
      ['SELF'],
      [],
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    expect(
      (
        await dispatch(deps, 'PATCH', `/api/v1/employees/${targetId}`, {
          organizationId,
          version: 1,
        })
      ).statusCode,
    ).toBe(403);
  });
  it.each([{}, { version: '1' }, { version: 0 }, { version: 1.2 }])(
    'returns 400 for an invalid PATCH version %#',
    async (body) => {
      const deps = dependencies(context(grant('employee:update')));
      expect(
        (await dispatch(deps, 'PATCH', `/api/v1/employees/${targetId}`, body)).statusCode,
      ).toBe(400);
      expect(deps.employees.update).not.toHaveBeenCalled();
    },
  );
  it('replaces a malformed caller correlation ID with an audit-safe UUID', async () => {
    const deps = dependencies(context(new Map()));
    const response = await dispatch(deps, 'GET', '/api/v1/employees', undefined, 'not-a-uuid');
    expect(response.statusCode).toBe(403);
    expect((response.body as { error: { correlationId: string } }).error.correlationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f-]{27}$/u,
    );
    expect((response.body as { error: { correlationId: string } }).error.correlationId).not.toBe(
      'not-a-uuid',
    );
  });
});

describe('authorization management API', () => {
  it('defaults role assignment management to deny', async () => {
    const deps = dependencies(context(new Map()));
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/assignments', {
          employeeId,
          targetId,
          roleId: organizationId,
        })
      ).statusCode,
    ).toBe(403);
    expect(deps.assign).not.toHaveBeenCalled();
  });
  it('secures and correlates role grants and assignments', async () => {
    const deps = dependencies(context(grant('authorization:manage')));
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/grants', {
          roleId: organizationId,
          permissionId: targetId,
          scopes: ['SELF'],
        })
      ).statusCode,
    ).toBe(204);
    expect(deps.grantPermission).toHaveBeenCalledWith(
      expect.objectContaining({ roleId: organizationId, permissionId: targetId, scopes: ['SELF'] }),
      expect.objectContaining({ companyId }),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/assignments', {
          employeeId: targetId,
          roleId: organizationId,
        })
      ).statusCode,
    ).toBe(204);
    expect(deps.assign).toHaveBeenCalledWith(
      targetId,
      organizationId,
      expect.objectContaining({ companyId }),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    );
  });
  it('validates and secures direct typed scope grants', async () => {
    const deps = dependencies(context(grant('authorization:manage')));
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/scope-grants', {
          employeeId,
          permissionId: organizationId,
          scope: 'TEAM',
          organizationId,
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.grantScope).toHaveBeenCalledWith(
      { employeeId, permissionId: organizationId, scope: 'TEAM', organizationId },
      expect.objectContaining({ companyId }),
      expect.any(String),
    );
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/scope-grants', {
          employeeId,
          permissionId: organizationId,
          scope: 'TEAM',
        })
      ).statusCode,
    ).toBe(400);
  });
  it('rejects malformed UUIDs and unexpected administration fields', async () => {
    const deps = dependencies(context(grant('authorization:manage')));
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/assignments', {
          employeeId: 'not-a-uuid',
          roleId: organizationId,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/roles', {
          code: 'ADMIN',
          name: 'Admin',
          organizationId: companyId,
        })
      ).statusCode,
    ).toBe(400);
  });
  it('authorizes server-derived commission accrual and ledger transitions', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['commission:accrue', { scopes: ['COMPANY'] as const, fields: null }],
      ['commission:read', { scopes: ['COMPANY'] as const, fields: null }],
      ['commission:manage', { scopes: ['COMPANY'] as const, fields: null }],
    ]);
    const deps = dependencies(context(permissions));
    const accrued = await dispatch(
      deps,
      'POST',
      '/api/v1/commissions/accrue',
      {
        salesOrderId: targetId,
        beneficiaryEmployeeId: employeeId,
        policyVersionId: organizationId,
        accountingPeriod: '2026-08',
      },
      undefined,
      'commission-accrue',
    );
    expect(accrued.statusCode).toBe(201);
    expect(deps.commissionAccrue).toHaveBeenCalledWith(
      {
        salesOrderId: targetId,
        beneficiaryEmployeeId: employeeId,
        policyVersionId: organizationId,
        accountingPeriod: '2026-08',
      },
      expect.any(String),
      expect.any(Object),
      expect.any(String),
    );
    const released = await dispatch(
      deps,
      'POST',
      `/api/v1/commissions/${targetId}/release`,
      { reason: 'Collection threshold reached' },
      undefined,
      'commission-release',
    );
    expect(released.statusCode).toBe(201);
    expect(deps.commissionTransition).toHaveBeenCalledWith(
      targetId,
      { state: 'RELEASED', reason: 'Collection threshold reached', externalReference: null },
      expect.any(String),
      expect.any(Object),
      expect.any(String),
    );
    expect(
      (
        await dispatch(
          dependencies(context(grant('commission:read'))),
          'POST',
          '/api/v1/commissions/accrue',
          {
            salesOrderId: targetId,
            beneficiaryEmployeeId: employeeId,
            policyVersionId: organizationId,
            accountingPeriod: '2026-08',
          },
          undefined,
          'commission-denied',
        )
      ).statusCode,
    ).toBe(403);
  });
  it('keeps Order 360 sections and fields bounded by their source permissions', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['order-360:read', { scopes: ['COMPANY'] as const, fields: null }],
      ['sales-order:read', { scopes: ['SELF'] as const, fields: ['order_number', 'total'] }],
      ['quote:read', { scopes: ['COMPANY'] as const, fields: ['quoteNumber'] }],
    ]);
    const deps = dependencies(context(permissions));
    const response = await dispatch(deps, 'GET', `/api/v1/sales-orders/${targetId}/360`, undefined);
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      order: { id: targetId, order_number: 'SO-1', total: '950000' },
      quote: { id: employeeId, quoteNumber: 'Q-1' },
      timeline: [
        { type: 'ORDER_RELEASED', label: 'SO-1' },
        { type: 'QUOTE_ISSUED', label: 'Q-1' },
      ],
    });
    expect(response.body).not.toHaveProperty('customer');
    expect(response.body).not.toHaveProperty('receivables');
    expect((response.body as { order: Record<string, unknown> }).order).not.toHaveProperty(
      'canonical_hash',
    );
    expect(deps.order360Get).toHaveBeenCalledWith(
      targetId,
      expect.objectContaining({ scopes: ['SELF'] }),
    );
    const call = deps.order360Get.mock.calls[0] as unknown as readonly [
      string,
      Parameters<PostgresOrder360Repository['get']>[1],
    ];
    expect(call[1].sources?.quote).toEqual({
      scopes: ['COMPANY'],
      anchors: [],
      fields: ['quoteNumber'],
    });
  });
  it('authorizes server-derived risk evaluation and evidence-backed task closure', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['risk:evaluate', { scopes: ['TEAM'] as const, fields: null }],
      ['risk:manage', { scopes: ['TEAM'] as const, fields: null }],
      ['risk:read', { scopes: ['TEAM'] as const, fields: null }],
    ]);
    const deps = dependencies(context(permissions));
    const evaluated = await dispatch(
      deps,
      'POST',
      '/api/v1/risk-evaluations',
      {
        salesOrderId: targetId,
        policyVersionId: organizationId,
        assigneeEmployeeId: employeeId,
        validUntil: '2026-09-16T00:00:00.000Z',
        dueAt: '2026-08-20T00:00:00.000Z',
      },
      undefined,
      'risk-evaluate',
    );
    expect(evaluated.statusCode).toBe(201);
    expect(deps.riskEvaluate).toHaveBeenCalledWith(
      expect.objectContaining({ salesOrderId: targetId, policyVersionId: organizationId }),
      expect.any(String),
      expect.objectContaining({ scopes: ['TEAM'] }),
      expect.any(String),
    );
    const closed = await dispatch(
      deps,
      'POST',
      `/api/v1/risk-tasks/${targetId}/close`,
      { reason: 'Approved exception archived', evidence: { ticket: 'RISK-1' } },
      undefined,
      'risk-close',
    );
    expect(closed.statusCode).toBe(201);
    expect(deps.riskCanRead).toHaveBeenNthCalledWith(1, 'evaluation', targetId, {
      actor: { employeeId, companyId },
      scopes: ['TEAM'],
      anchors: [],
    });
    expect(deps.riskCanRead).toHaveBeenNthCalledWith(2, 'task', targetId, {
      actor: { employeeId, companyId },
      scopes: ['TEAM'],
      anchors: [],
    });
    expect(deps.riskTransition).toHaveBeenCalledWith(
      targetId,
      { state: 'CLOSED', reason: 'Approved exception archived', evidence: { ticket: 'RISK-1' } },
      expect.any(String),
      expect.objectContaining({ scopes: ['TEAM'] }),
      expect.any(String),
    );
    expect(
      (
        await dispatch(
          dependencies(context(grant('risk:read'))),
          'POST',
          '/api/v1/risk-evaluations',
          {
            salesOrderId: targetId,
            policyVersionId: organizationId,
            assigneeEmployeeId: employeeId,
            validUntil: '2026-09-16T00:00:00.000Z',
            dueAt: '2026-08-20T00:00:00.000Z',
          },
          undefined,
          'risk-denied',
        )
      ).statusCode,
    ).toBe(403);
  });
  it('keeps executive metrics and drilldowns bounded by source permissions', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['executive-dashboard:read', { scopes: ['TEAM'] as const, fields: null }],
      ['sales-order:read', { scopes: ['COMPANY'] as const, fields: null }],
      ['risk:read', { scopes: ['COMPANY'] as const, fields: null }],
    ]);
    const deps = dependencies(context(permissions));
    const response = await buildApp(deps).dispatch({
      method: 'GET',
      pathname: '/api/v1/executive-dashboard',
      query: {
        from: '2026-01-01T00:00:00.000Z',
        to: '2027-01-01T00:00:00.000Z',
        currency: 'CNY',
      },
      headers: { authorization: 'Bearer opaque' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      metrics: { bookedRevenue: { value: '950000' }, activeRisks: { value: 1 } },
      drilldowns: { orders: [{ id: targetId }], risks: [{ id: organizationId }] },
    });
    expect(response.body).not.toHaveProperty('metrics.openReceivable');
    expect(response.body).not.toHaveProperty('drilldowns.overdue');
    expect(deps.dashboardGet).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'CNY' }),
      expect.objectContaining({ scopes: ['TEAM'] }),
    );
  });
  it('validates and authorizes manufacturing item, BOM, routing, and publish contracts', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'manufacturing-item:read',
        'manufacturing-item:manage',
        'bom:read',
        'bom:manage',
        'routing:read',
        'routing:manage',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', '/api/v1/manufacturing-items')).statusCode).toBe(200);
    expect(deps.manufacturingList).toHaveBeenCalledWith(
      'items',
      expect.objectContaining({ scopes: ['COMPANY'] }),
    );
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/manufacturing-items', {
          sku: 'FG-KT-50',
          name: '50mm 景观草',
          itemType: 'FINISHED_GOOD',
          baseUnitCode: 'M2',
          specification: { pileHeightMm: 50 },
          effectiveAt: '2026-08-16T00:00:00Z',
          publish: true,
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.manufacturingCreateItem).toHaveBeenCalledWith(
      expect.objectContaining({ sku: 'FG-KT-50', publish: true }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/manufacturing-boms', {
          code: 'BOM-KT-50',
          name: '50mm 标准 BOM',
          productItemId: organizationId,
          productItemVersionId: targetId,
          outputQuantity: '1',
          effectiveAt: '2026-08-16T00:00:00Z',
          lines: [
            {
              componentItemVersionId: employeeId,
              quantity: '1.25',
              scrapBasisPoints: 300,
              substitutes: [{ itemVersionId: companyId, priority: 1, conversionFactor: '1.05' }],
            },
          ],
          publish: false,
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.manufacturingCreateBom).toHaveBeenCalledWith(
      expect.objectContaining({ lines: [expect.objectContaining({ quantity: '1.25' })] }),
      expect.anything(),
      expect.any(String),
    );
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/manufacturing-routings', {
          code: 'RT-KT-50',
          name: '50mm 标准工艺',
          productItemId: organizationId,
          productItemVersionId: targetId,
          effectiveAt: '2026-08-16T00:00:00Z',
          operations: [
            {
              operationCode: 'TUFT',
              name: '簇绒',
              workCenterCode: 'WC-TUFT-01',
              sequence: 10,
              setupMinutes: '60',
              runMinutesPerUnit: '0.8',
              instructions: {},
            },
          ],
          publish: false,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (await dispatch(deps, 'POST', `/api/v1/manufacturing-bom-versions/${targetId}/publish`, {}))
        .statusCode,
    ).toBe(201);
    expect(deps.manufacturingPublish).toHaveBeenCalledWith(
      'bom',
      targetId,
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
  });
  it('governs supplier, procurement, receipt, and inventory movement contracts', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'supplier:read',
        'supplier:manage',
        'procurement:read',
        'procurement:manage',
        'inventory:read',
        'inventory:move',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    const locationsResponse = await dispatch(deps, 'GET', '/api/v1/inventory-locations');
    expect(locationsResponse.statusCode).toBe(200);
    expect(deps.procurementList).toHaveBeenCalledWith(
      'locations',
      expect.objectContaining({ scopes: ['COMPANY'] }),
    );
    expect((await dispatch(deps, 'GET', '/api/v1/suppliers')).statusCode).toBe(200);
    expect((await dispatch(deps, 'GET', '/api/v1/inventory-balances')).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/suppliers', {
          supplierNumber: 'SUP-YARN-001',
          name: '草纱供应商',
          currency: 'CNY',
          paymentTermsDays: 30,
          qualityRatingBasisPoints: 9200,
          contact: { phone: '12345678' },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/suppliers/${targetId}/qualifications`, {
          itemVersionId: organizationId,
          status: 'APPROVED',
          validFrom: '2026-01-01',
          validTo: null,
          minimumOrderQuantity: '1000',
          leadTimeDays: 14,
          evidence: { audit: 'QA-1' },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/procurement-rfqs', {
          rfqNumber: 'RFQ-2026-001',
          responseDueAt: '2026-09-01T00:00:00Z',
          currency: 'CNY',
          issue: true,
          lines: [{ itemVersionId: organizationId, quantity: '5000', requiredAt: '2026-10-01' }],
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/purchase-orders', {
          poNumber: 'PO-2026-001',
          supplierId: targetId,
          supplierQuoteId: null,
          currency: 'CNY',
          issue: true,
          lines: [
            {
              itemVersionId: organizationId,
              quantity: '5000',
              unitPrice: '12.5',
              requiredAt: '2026-10-01',
            },
          ],
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/goods-receipts', {
          receiptNumber: 'GR-2026-001',
          purchaseOrderId: targetId,
          receivedAt: '2026-10-01T08:00:00Z',
          sourceReference: 'DN-1',
          lines: [
            {
              purchaseOrderLineId: organizationId,
              lotNumber: 'LOT-YARN-001',
              locationCode: 'RAW-A01',
              quantity: '5000',
              manufacturedAt: '2026-09-20',
              expiresAt: null,
            },
          ],
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/inventory-movements', {
          movementType: 'ISSUE',
          itemVersionId: organizationId,
          lotId: targetId,
          locationId: employeeId,
          quantity: '20',
          occurredAt: '2026-10-02T08:00:00Z',
          sourceType: 'WORK-ORDER',
          sourceId: organizationId,
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.procurementReceive).toHaveBeenCalledWith(
      expect.objectContaining({ receiptNumber: 'GR-2026-001' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(
      (
        await dispatch(
          dependencies(context(grant('procurement:read'))),
          'POST',
          '/api/v1/purchase-orders',
          {},
        )
      ).statusCode,
    ).toBe(403);
  });

  it('serves inventory locations to an operator with only inventory:move', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map([
      ['inventory:move', { scopes: ['COMPANY'] as const, fields: ['code', 'name'] as const }],
    ]);
    const deps = dependencies(context(permissions));
    const response = await dispatch(deps, 'GET', '/api/v1/inventory-locations');
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      items: [{ id: targetId, code: 'RAW-A01', name: '原料一区' }],
    });
    expect(deps.procurementList).toHaveBeenCalledWith(
      'locations',
      expect.objectContaining({ scopes: ['COMPANY'] }),
    );
  });
  it('validates MRP policy, demand, deterministic run, and approval commands', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'mrp-policy:read',
        'mrp-policy:manage',
        'mrp:read',
        'mrp:run',
        'mrp:approve',
        'mrp:release',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', '/api/v1/mrp-runs')).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/mrp-policies', {
          itemVersionId: organizationId,
          safetyStock: '500',
          minimumOrderQuantity: '1000',
          orderMultiple: '500',
          leadTimeDays: 14,
          freezeWindowDays: 7,
          makeOrBuy: 'BUY',
          effectiveAt: '2026-01-01T00:00:00Z',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/mrp-demands', {
          itemVersionId: organizationId,
          sourceType: 'SALES-FORECAST',
          sourceId: targetId,
          requiredAt: '2026-11-01',
          quantity: '8000',
          priority: 10,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/mrp-runs', {
          runNumber: 'MRP-2026-001',
          asOf: '2026-08-16T00:00:00Z',
          horizonEnd: '2026-12-31',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/mrp-proposals/${targetId}/approve`, {
          reason: 'Planner approved',
          evidence: { approval: 'PLAN-1', freezeOverrideApproval: 'OVERRIDE-1' },
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.mrpRun).toHaveBeenCalledWith(
      expect.objectContaining({ runNumber: 'MRP-2026-001' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(deps.mrpTransition).toHaveBeenCalledWith(
      targetId,
      'APPROVED',
      expect.objectContaining({ reason: 'Planner approved' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(
      (await dispatch(dependencies(context(grant('mrp:read'))), 'POST', '/api/v1/mrp-runs', {}))
        .statusCode,
    ).toBe(403);
  });
  it('validates production order, state, material, and operation-report commands', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'production:read',
        'production:plan',
        'production:material',
        'production:report',
        'production:close',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', '/api/v1/production-orders')).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/production-orders', {
          orderNumber: 'WO-2026-001',
          itemVersionId: organizationId,
          routingVersionId: targetId,
          plannedQuantity: '1000',
          plannedStartAt: '2026-09-01',
          plannedDueAt: '2026-09-03',
          sourceReference: 'MRP-PROPOSAL-001',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/production-orders/${targetId}/start`, {
          reason: 'Materials staged',
          evidence: { shift: 'A' },
          idempotencyKey: 'WO-2026-001-START',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/production-orders/${targetId}/materials`, {
          transactionType: 'ISSUE',
          itemVersionId: organizationId,
          lotId: targetId,
          locationId: employeeId,
          quantity: '1200',
          reason: 'First production issue',
          occurredAt: '2026-09-01T08:00:00Z',
          idempotencyKey: 'WO-2026-001-ISSUE-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/production-orders/${targetId}/operation-reports`, {
          operationId: organizationId,
          goodQuantity: '1000',
          scrapQuantity: '5',
          laborMinutes: '240',
          machineMinutes: '220',
          startedAt: '2026-09-01T08:00:00Z',
          completedAt: '2026-09-01T12:00:00Z',
          notes: 'Shift A completed',
          idempotencyKey: 'WO-2026-001-OP-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/production-orders/${targetId}/finished-rolls`, {
          operationReportId: organizationId,
          itemVersionId: organizationId,
          rollNumber: 'ROLL-2026-001',
          lotNumber: 'LOT-FG-2026-001',
          locationId: employeeId,
          quantity: '1000',
          manufacturedAt: '2026-09-01',
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.productionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ orderNumber: 'WO-2026-001' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(deps.productionTransition).toHaveBeenCalledWith(
      targetId,
      'IN_PROGRESS',
      expect.objectContaining({ idempotencyKey: 'WO-2026-001-START' }),
      expect.any(Object),
      expect.any(String),
    );
    expect(
      (
        await dispatch(
          dependencies(context(grant('production:read'))),
          'POST',
          '/api/v1/production-orders',
          {},
        )
      ).statusCode,
    ).toBe(403);
  });
  it('routes governed shipment release, exception, dispatch, tracking, and POD commands', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'shipment:read',
        'shipment:request',
        'shipment:approve-exception',
        'shipment:release',
        'shipment:dispatch',
        'shipment:track',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', '/api/v1/shipment-releases')).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/shipment-releases', {
          requestNumber: 'SR-1',
          salesOrderLineId: employeeId,
          productionRollId: targetId,
          reason: 'Customer delivery',
          idempotencyKey: 'SR-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/shipment-releases/${targetId}/approve-exception`, {
          reason: 'Approved exception',
          evidence: { approval: 'AP-1' },
          idempotencyKey: 'SR-1-APPROVE',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/shipment-releases/${targetId}/release`, {
          reason: 'Gate released',
          evidence: { dock: 'D1' },
          idempotencyKey: 'SR-1-RELEASE',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/shipment-releases/${targetId}/dispatch`, {
          shipmentNumber: 'SHIP-1',
          carrierName: 'Test Carrier',
          trackingNumber: 'TRACK-1',
          dispatchedAt: '2026-08-24T08:00:00Z',
          location: 'Factory',
          evidence: { seal: 'S1' },
          idempotencyKey: 'SHIP-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/shipments/${targetId}/deliver`, {
          occurredAt: '2026-08-25T08:00:00Z',
          location: 'Customer',
          evidence: {
            receiverName: 'Buyer',
            receivedAt: '2026-08-25T08:00:00Z',
            proofReference: 'POD-1',
          },
          idempotencyKey: 'SHIP-1-POD',
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.shipmentRequestForRoll).toHaveBeenCalledWith(
      expect.objectContaining({
        requestNumber: 'SR-1',
        salesOrderLineId: employeeId,
        productionRollId: targetId,
      }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(deps.shipmentTrack).toHaveBeenCalledWith(
      targetId,
      'DELIVERED',
      expect.objectContaining({ location: 'Customer' }),
      expect.any(Object),
      expect.any(String),
    );
    expect(
      (
        await dispatch(
          dependencies(context(grant('shipment:read'))),
          'POST',
          '/api/v1/shipment-releases',
          {},
        )
      ).statusCode,
    ).toBe(403);
  });
  it('routes collection, promise, independent legal handoff, and evidence package commands', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'collection:read',
        'collection:manage',
        'collection:escalate',
        'collection:close',
        'legal-case:read',
        'legal-case:decide',
        'debt-evidence:generate',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', '/api/v1/collection-cases')).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/collection-cases', {
          caseNumber: 'COL-1',
          arOpenItemId: targetId,
          assignedTo: employeeId,
          priority: 'CRITICAL',
          reason: 'Overdue balance',
          idempotencyKey: 'COL-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/collection-cases/${targetId}/followups`, {
          channel: 'PHONE',
          occurredAt: '2026-08-25T08:00:00Z',
          contactPerson: 'Buyer Finance',
          outcome: 'Payment date confirmed',
          evidence: { callReference: 'CALL-1' },
          idempotencyKey: 'COL-1-F1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/collection-cases/${targetId}/promises`, {
          promisedAmount: '5000',
          currency: 'CNY',
          promisedAt: '2026-08-25T08:00:00Z',
          dueAt: '2026-08-30T08:00:00Z',
          debtorContact: 'Buyer Finance',
          evidence: { emailReference: 'MAIL-1' },
          idempotencyKey: 'COL-1-P1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/collection-promises/${targetId}/break`, {
          reason: 'Promise expired without allocation',
          allocationEntryIds: [],
          evidence: { checkedAt: '2026-08-31T08:00:00Z' },
          idempotencyKey: 'COL-1-P1-BROKEN',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/collection-cases/${targetId}/legal-handoffs`, {
          handoffNumber: 'LEGAL-1',
          reason: 'Broken payment promise',
          idempotencyKey: 'LEGAL-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/legal-handoffs/${targetId}/accept`, {
          reason: 'Evidence reviewed',
          evidence: { reviewReference: 'REVIEW-1' },
          idempotencyKey: 'LEGAL-1-ACCEPT',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/legal-handoffs/${targetId}/evidence-packages`, {
          packageNumber: 'DEBT-1',
          idempotencyKey: 'DEBT-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.collectionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ caseNumber: 'COL-1', priority: 'CRITICAL' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(deps.collectionLegalDecision).toHaveBeenCalledWith(
      targetId,
      'ACCEPTED',
      expect.objectContaining({ idempotencyKey: 'LEGAL-1-ACCEPT' }),
      expect.any(Object),
      expect.any(String),
    );
    expect(
      (
        await dispatch(
          dependencies(context(grant('collection:read'))),
          'POST',
          '/api/v1/collection-cases',
          {},
        )
      ).statusCode,
    ).toBe(403);
  });
  it('routes complaint creation, governed paging, detail, and batch triage with dual capabilities', async () => {
    const permissions: AuthorizationContext['permissions'] = new Map(
      [
        'complaint:read',
        'complaint:create',
        'complaint:triage',
        'complaint:assign',
        'complaint-sla:read',
        'complaint-sla:manage',
        'ncr:close',
        'capa:manage',
      ].map((capability) => [
        capability as `${string}:${string}`,
        { scopes: ['COMPANY'] as const, fields: null },
      ]),
    );
    const deps = dependencies(context(permissions));
    expect((await dispatch(deps, 'GET', '/api/v1/complaints')).statusCode).toBe(200);
    expect((await dispatch(deps, 'GET', '/api/v1/complaint-sla-policies')).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/complaint-sla-policies', {
          policyCode: 'KT-SLA',
          version: 1,
          severity: 'MAJOR',
          responseHours: 4,
          containmentHours: 12,
          rootCauseHours: 48,
          closureHours: 120,
          effectiveAt: '2026-08-26T00:00:00Z',
        })
      ).statusCode,
    ).toBe(201);
    expect((await dispatch(deps, 'GET', `/api/v1/complaints/${targetId}`)).statusCode).toBe(200);
    expect(
      (
        await dispatch(deps, 'POST', '/api/v1/complaints', {
          complaintNumber: 'CMP-1',
          customerId: targetId,
          slaPolicyVersionId: organizationId,
          channel: 'CUSTOMER_SERVICE',
          defectCategory: 'COLOUR_DIFFERENCE',
          severity: 'MAJOR',
          occurredAt: '2026-08-25T08:00:00Z',
          reportedAt: '2026-08-26T08:00:00Z',
          description: '同一项目的两卷产品存在明显色差',
          customerRequest: '调查并提出整改措施',
          assignedTo: employeeId,
          initialSnapshot: { customerReference: 'CASE-1' },
          idempotencyKey: 'CMP-1',
        })
      ).statusCode,
    ).toBe(201);
    const batch = await dispatch(deps, 'POST', '/api/v1/complaints/batch-triage', {
      batchKey: 'CMP-BATCH-1',
      items: [
        {
          id: targetId,
          expectedVersion: 1,
          assignedTo: employeeId,
          reason: '重大色差投诉转质量调查',
        },
      ],
    });
    expect(batch).toMatchObject({
      statusCode: 200,
      body: { requested: 1, succeeded: 1, rejected: 0, failed: 0 },
    });
    expect(deps.complaintList).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50 }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
    );
    expect(deps.complaintBatchTriage).toHaveBeenCalledWith(
      expect.objectContaining({ batchKey: 'CMP-BATCH-1' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/capas/${targetId}/close`, {
          expectedVersion: 5,
          reason: '整改验证通过后归档',
          evidence: { verificationReference: 'CAPA-V-1' },
          idempotencyKey: 'CAPA-CLOSE-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(deps.complaintCloseCapa).toHaveBeenCalledWith(
      targetId,
      expect.objectContaining({ expectedVersion: 5, idempotencyKey: 'CAPA-CLOSE-1' }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.any(String),
    );
    expect(
      (
        await dispatch(deps, 'POST', `/api/v1/ncrs/${targetId}/close`, {
          expectedVersion: 4,
          reason: '整改验证完成，关闭不合格报告',
          evidence: { verificationReference: 'CAPA-V-1' },
          idempotencyKey: 'NCR-CLOSE-1',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await dispatch(
          dependencies(context(grant('ncr:manage'))),
          'POST',
          `/api/v1/ncrs/${targetId}/close`,
          {
            expectedVersion: 4,
            reason: '越权关闭',
            evidence: { reference: 'DENIED' },
            idempotencyKey: 'NCR-CLOSE-DENIED',
          },
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await dispatch(
          dependencies(context(grant('complaint:triage'))),
          'POST',
          '/api/v1/complaints/batch-triage',
          { batchKey: 'DENIED', items: [] },
        )
      ).statusCode,
    ).toBe(403);
  });
});
