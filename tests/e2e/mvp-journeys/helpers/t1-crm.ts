import { randomUUID } from 'node:crypto';
import { expect, type Page, type Response } from '@playwright/test';
import { openNavigation } from '../../mobile-navigation';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';

type T1ViewportFixture = Readonly<{
  leadId: string;
  leadTitle: string;
  externalRef: string;
  companyName: string;
  j04LeadId: string;
  j04LeadTitle: string;
  j04ExternalRef: string;
  j04CompanyName: string;
}>;

function fixturesForT1(viewportId: string): T1ViewportFixture {
  const encoded = process.env.MVP_JOURNEY_FIXTURE_DATA;
  if (!encoded) throw new Error('MVP_JOURNEY_FIXTURE_DATA is required');
  const fixtures = JSON.parse(encoded) as Record<string, Record<string, T1ViewportFixture>>;
  const fixture = fixtures.T1?.[viewportId];
  if (!fixture) throw new Error(`T1 fixture for ${viewportId} must be provisioned`);
  for (const [name, value] of Object.entries(fixture))
    if (typeof value !== 'string' || value.length === 0)
      throw new Error(`T1 fixture field ${name} is unavailable`);
  return fixture;
}

async function openRoute(page: Page, route: string): Promise<void> {
  const group = page.locator(`[data-nav-routes~="${route}"]`);
  await expect(group).toBeAttached();
  await openNavigation(page);
  if ((await group.getAttribute('aria-expanded')) !== 'true') await group.click();
  const item = page.locator(`[data-app-route="${route}"]`);
  await item.click();
  await expect(item).toHaveAttribute('aria-current', 'page');
}

function correlation(response: Response): string {
  const value = response.headers()['x-correlation-id'];
  expect(value, 'write/read response must carry its correlation ID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  return String(value);
}

function recordFrom(value: unknown): Record<string, unknown> {
  expect(value).toBeTruthy();
  expect(typeof value).toBe('object');
  return value as Record<string, unknown>;
}

function requiredUuid(value: unknown, label: string): string {
  expect(value, `${label} must be returned by the command`).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  return value as string;
}

function committed(
  actorRole: string,
  objectId: string,
  receiptId: string,
  requestId: string,
  statusCode: number,
): EvidenceObservation {
  return { outcome: 'committed', actorRole, objectId, receiptId, requestId, statusCode };
}

function assertion(
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion {
  return { name, expected, actual };
}

async function requireAudit(
  database: JourneyOracleDatabase,
  input: Readonly<{
    receiptId: string;
    action: string;
    targetId: string;
    correlationId: string;
  }>,
): Promise<void> {
  const result = await database.query<{ id: string }>(
    `SELECT id FROM audit_events
     WHERE id=$1 AND action=$2 AND target_id=$3 AND correlation_id=$4 AND outcome='SUCCESS'`,
    [input.receiptId, input.action, input.targetId, input.correlationId],
  );
  expect(result.rows, `${input.action} receipt must exist in the tenant audit ledger`).toHaveLength(
    1,
  );
}

async function logout(page: Page): Promise<void> {
  const profile = page.locator('summary.profile-chip');
  await profile.click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByPlaceholder('账号')).toBeVisible();
  // Logout intentionally does not clear cookies: prove the server rejected the
  // same browser session before attempting to authenticate as the next role.
  const restoredSessionStatus = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include' });
    return response.status;
  });
  expect(restoredSessionStatus, 'revoked browser session must not restore').toBe(401);
}

async function closeDetails(page: Page): Promise<void> {
  const close = page.locator('button[aria-label="关闭详情"]:visible').first();
  if (!(await close.count())) return;
  try {
    await close.click({ timeout: 1500 });
  } catch (error) {
    // A command may close its drawer during the click/rerender. Ignore only that
    // detach race; a still-visible drawer must remain actionable and is a failure.
    if (await page.locator('button[aria-label="关闭详情"]:visible').count()) throw error;
  }
}

export type T1CommercialSeed = Readonly<{
  leadId: string;
  leadTitle: string;
  customerId: string;
  customerNumber: string;
  opportunityId: string;
  opportunityName: string;
  conversionReceiptId: string;
  conversionRequestId: string;
  conversionIdempotencyKey: string;
  conversionStatusCode: number;
}>;

/** Executes the first three T1 writes through their production page entry points. */
export async function runT1LeadConversion(
  context: JourneyRunContext,
  source: 'primary' | 'j04' = 'primary',
): Promise<T1CommercialSeed> {
  const { page, viewport, recordStep } = context;
  const data = fixturesForT1(viewport.id);
  const fixture =
    source === 'j04'
      ? {
          leadId: data.j04LeadId,
          leadTitle: data.j04LeadTitle,
          externalRef: data.j04ExternalRef,
          companyName: data.j04CompanyName,
        }
      : data;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for independent SQL checks');
  const database = await openJourneyOracleDatabase(connection, context);
  try {
    await signInAsRole(page, 'KT_LEAD_OPERATOR');
    await openRoute(page, 'leads');
    const leadPage = page.getByTestId('kt-lead-page');
    await leadPage.getByTestId('kt-lead-tab-pool').click();
    await leadPage.getByTestId('kt-lead-search').fill(fixture.leadTitle);
    const leadRow = leadPage.getByRole('row').filter({ hasText: fixture.leadTitle });
    await expect(leadRow).toHaveCount(1);
    await leadRow.getByTestId('kt-lead-open').click();
    const claimResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'POST' &&
        url.pathname === `/api/v1/leads/${fixture.leadId}/claim`
      );
    });
    await page.getByTestId('kt-lead-claim').click();
    const claimResponse = await claimResponsePromise;
    expect(claimResponse.status()).toBe(200);
    const claim = recordFrom(await claimResponse.json());
    expect(claim.id).toBe(fixture.leadId);
    expect(claim.status).toBe('CLAIMED');
    const claimReceipt = requiredUuid(claim.receiptId, 'lead claim audit receipt');
    const claimCorrelation = correlation(claimResponse);
    await requireAudit(database, {
      receiptId: claimReceipt,
      action: 'lead.claimed',
      targetId: fixture.leadId,
      correlationId: claimCorrelation,
    });
    // Claim uses the legacy CRM command adapter; reopen from the claimed list so the
    // owner-scoped inquiry is fetched through its normal detail entry point.
    await closeDetails(page);
    await leadPage.getByTestId('kt-lead-tab-private').click();
    const claimedRow = leadPage.getByRole('row').filter({ hasText: fixture.leadTitle });
    await expect(claimedRow).toHaveCount(1);
    const inquiryResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === `/api/v1/leads/${fixture.leadId}/website-inquiry`
      );
    });
    await claimedRow.getByTestId('kt-lead-open').click();
    const leadDetail = page.getByTestId('kt-lead-detail');
    const inquiryResponse = await inquiryResponsePromise;
    expect(inquiryResponse.status()).toBe(200);
    const inquiryBody = recordFrom(await inquiryResponse.json());
    const inquiry = recordFrom(inquiryBody.item);
    expect(inquiry.externalRef).toBe(fixture.externalRef);
    expect(inquiry.companyName).toBe(fixture.companyName);
    await expect(leadDetail).toContainText(fixture.companyName);
    await expect(leadDetail).toContainText(fixture.externalRef);
    const storedInquiry = await database.query<{ lead_id: string; external_ref: string }>(
      'SELECT lead_id,external_ref FROM website_lead_ingests WHERE lead_id=$1',
      [fixture.leadId],
    );
    expect(storedInquiry.rows).toEqual([
      { lead_id: fixture.leadId, external_ref: fixture.externalRef },
    ]);
    recordStep(
      'inquiry.claim',
      [
        committed(
          'KT_LEAD_OPERATOR',
          fixture.leadId,
          claimReceipt,
          claimCorrelation,
          claimResponse.status(),
        ),
      ],
      [
        assertion('lead_claimed', 'CLAIMED', String(claim.status)),
        assertion(
          'inquiry_bound_to_seed_lead',
          true,
          storedInquiry.rows[0]?.lead_id === fixture.leadId,
        ),
        assertion(
          'inquiry_contact_visible_after_claim',
          true,
          String(inquiry.companyName) === fixture.companyName,
        ),
      ],
    );

    await closeDetails(page);
    await logout(page);
    await signInAsRole(page, 'KT_CUSTOMER_STEWARD');
    await openRoute(page, 'customers');
    const customerPage = page.getByTestId('kt-customer-page');
    await customerPage.getByTestId('kt-customer-create').click();
    const customerName = fixture.companyName;
    const customerNumber = `T1-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
    await page.getByLabel('客户名称').fill(customerName);
    await page.getByLabel('客户编号').fill(customerNumber);
    const customerResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v1/customers',
    );
    await page.getByRole('button', { name: '创建客户', exact: true }).click();
    const customerResponse = await customerResponsePromise;
    expect(customerResponse.status()).toBe(201);
    const customerBody = recordFrom(await customerResponse.json());
    const customerId = requiredUuid(customerBody.id, 'created customer ID');
    const customerReceipt = requiredUuid(customerBody.receiptId, 'customer creation audit receipt');
    const customerCorrelation = correlation(customerResponse);
    const savedCustomer = await database.query<{
      id: string;
      status: string;
      customer_number: string;
    }>('SELECT id,status,customer_number FROM customers WHERE id=$1', [customerId]);
    expect(savedCustomer.rows).toEqual([
      { id: customerId, status: 'PROSPECT', customer_number: customerNumber },
    ]);
    await requireAudit(database, {
      receiptId: customerReceipt,
      action: 'customer.created',
      targetId: customerId,
      correlationId: customerCorrelation,
    });
    recordStep(
      'customer.create',
      [
        committed(
          'KT_CUSTOMER_STEWARD',
          customerId,
          customerReceipt,
          customerCorrelation,
          customerResponse.status(),
        ),
      ],
      [
        assertion('customer_saved_as_prospect', 'PROSPECT', savedCustomer.rows[0]?.status ?? ''),
        assertion(
          'customer_number_persisted',
          true,
          savedCustomer.rows[0]?.customer_number === customerNumber,
        ),
      ],
    );

    await closeDetails(page);
    await logout(page);
    await signInAsRole(page, 'KT_LEAD_OPERATOR');
    await openRoute(page, 'leads');
    await page.getByTestId('kt-lead-search').fill(fixture.leadTitle);
    const convertedLeadRow = page
      .getByTestId('kt-lead-page')
      .getByRole('row')
      .filter({ hasText: fixture.leadTitle });
    await convertedLeadRow.getByTestId('kt-lead-open').click();
    await page.getByTestId('kt-lead-convert').click();
    const customerSearch = page.getByRole('searchbox', { name: '搜索可关联客户' });
    const choicesResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === `/api/v1/leads/${fixture.leadId}/conversion-customers`
      );
    });
    await customerSearch.fill(customerName);
    const choicesResponse = await choicesResponsePromise;
    expect(choicesResponse.status()).toBe(200);
    const choicesBody = recordFrom(await choicesResponse.json());
    const choices = choicesBody.items as Record<string, unknown>[];
    expect(choices.some((choice) => choice.id === customerId)).toBe(true);
    await page.locator('select[name="customerId"]').selectOption(customerId);
    const opportunityName = `${fixture.leadTitle} 商机`;
    await page.getByLabel('商机名称').fill(opportunityName);
    await page.getByLabel('预估金额').fill('125000.000001');
    await page.getByLabel('币种').selectOption('CNY');
    await page.getByLabel('预计成交概率（基点）').fill('2500');
    await page.getByLabel('预计成交日期').fill('2027-12-31');
    await page.getByLabel('转化说明').fill('合成岗位跨域验收');
    const conversionResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'POST' &&
        url.pathname === `/api/v1/leads/${fixture.leadId}/convert`
      );
    });
    await page.getByRole('button', { name: '创建商机', exact: true }).click();
    const conversionResponse = await conversionResponsePromise;
    expect(conversionResponse.status()).toBe(201);
    const conversion = recordFrom(await conversionResponse.json());
    expect(conversion.leadId).toBe(fixture.leadId);
    expect(conversion.customerId).toBe(customerId);
    expect(conversion.status).toBe('CONVERTED');
    const opportunityId = requiredUuid(conversion.opportunityId, 'created opportunity ID');
    const conversionReceipt = requiredUuid(conversion.receiptId, 'lead conversion receipt');
    const conversionCorrelation = correlation(conversionResponse);
    const convertedGraph = await database.query<{
      lead_id: string;
      customer_id: string;
      opportunity_id: string;
      name: string;
      currency: string;
      value: string;
    }>(
      `SELECT c.lead_id,c.customer_id,c.opportunity_id,o.name,o.currency,o.value::text value
       FROM lead_conversions c JOIN opportunities o ON o.id=c.opportunity_id AND o.tenant_id=c.tenant_id
       WHERE c.receipt_id=$1 AND c.tenant_id=o.tenant_id`,
      [conversionReceipt],
    );
    expect(convertedGraph.rows).toEqual([
      {
        lead_id: fixture.leadId,
        customer_id: customerId,
        opportunity_id: opportunityId,
        name: opportunityName,
        currency: 'CNY',
        value: '125000.000001',
      },
    ]);
    await requireAudit(database, {
      receiptId: conversionReceipt,
      action: 'lead.converted',
      targetId: fixture.leadId,
      correlationId: conversionCorrelation,
    });
    await expect(page.getByText(`已转为商机 ${opportunityId}`, { exact: true })).toBeVisible();
    recordStep(
      'lead.convert',
      [
        committed(
          'KT_LEAD_OPERATOR',
          fixture.leadId,
          conversionReceipt,
          conversionCorrelation,
          conversionResponse.status(),
        ),
      ],
      [
        assertion(
          'conversion_customer_matches_selection',
          customerId,
          convertedGraph.rows[0]?.customer_id ?? '',
        ),
        assertion(
          'created_opportunity_has_source_lead',
          fixture.leadId,
          convertedGraph.rows[0]?.lead_id ?? '',
        ),
      ],
    );
    await closeDetails(page);
    await logout(page);
    const idempotencyKey = conversionResponse.request().headers()['idempotency-key'];
    expect(idempotencyKey, 'conversion UI request must send an idempotency key').toBeTruthy();
    return {
      leadId: fixture.leadId,
      leadTitle: fixture.leadTitle,
      customerId,
      customerNumber,
      opportunityId,
      opportunityName,
      conversionReceiptId: conversionReceipt,
      conversionRequestId: conversionCorrelation,
      conversionIdempotencyKey: idempotencyKey ?? '',
      conversionStatusCode: conversionResponse.status(),
    };
  } finally {
    await database.close();
  }
}
