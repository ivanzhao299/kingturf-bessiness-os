import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { signInAsRole } from '../../journey-driver';
import {
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';

type TailFixture = Readonly<{
  concurrentLeadId: string;
  concurrentLeadTitle: string;
  rollbackLeadId: string;
  rollbackLeadTitle: string;
  rollbackTriggerName: string;
  rollbackFunctionName: string;
  rollbackSchemaName: string;
  rollbackInjectionId: string;
}>;

type Conversion = Readonly<{
  leadId: string;
  customerId: string;
  opportunityId: string;
  conversionReceiptId: string;
  conversionRequestId: string;
  conversionIdempotencyKey: string;
  conversionStatusCode: number;
}>;

type JourneyHttpResponse = Readonly<{
  status(): number;
  headers(): Record<string, string>;
  json(): Promise<unknown>;
}>;

type BrowserResponseData = Readonly<{
  status: number;
  headers: Record<string, string>;
  body: unknown;
}>;

function fixtureFor(viewportId: string): TailFixture {
  const encoded = process.env.MVP_JOURNEY_FIXTURE_DATA;
  if (!encoded) throw new Error('MVP_JOURNEY_FIXTURE_DATA is required');
  const parsed = JSON.parse(encoded) as Record<string, Record<string, TailFixture>>;
  const fixture = parsed.T1?.[viewportId];
  if (!fixture) throw new Error(`T1 tail fixture for ${viewportId} is missing`);
  for (const [name, value] of Object.entries(fixture))
    if (typeof value !== 'string' || value.length === 0)
      throw new Error(`T1 tail fixture field ${name} is missing`);
  return fixture;
}

function record(value: unknown): Record<string, unknown> {
  expect(value).toBeTruthy();
  expect(typeof value).toBe('object');
  return value as Record<string, unknown>;
}

function uuid(value: unknown, field: string): string {
  expect(value, `${field} must be a returned UUID`).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  return value as string;
}

function correlation(response: JourneyHttpResponse): string {
  const value = response.headers()['x-correlation-id'];
  expect(value).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  return String(value);
}

function committed(
  outcome: 'committed' | 'replayed' | 'rejected' | 'rolled-back',
  objectId: string,
  requestId: string,
  statusCode: number,
  receiptId?: string,
  errorCode?: string,
): EvidenceObservation {
  return {
    outcome,
    actorRole: 'KT_LEAD_OPERATOR',
    objectId,
    requestId,
    statusCode,
    ...(receiptId === undefined ? {} : { receiptId }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

function assertion(
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion {
  return { name, expected, actual };
}

function authenticatedWriteHeaders(
  proof: Readonly<{ generation: string; csrfToken: string }>,
  idempotencyKey: string,
): Record<string, string> {
  expect(proof.generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(proof.csrfToken).toMatch(/^v1\.s\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u);
  return {
    'content-type': 'application/json',
    'x-kingturf-session-generation': proof.generation,
    'x-kingturf-csrf': proof.csrfToken,
    'Idempotency-Key': idempotencyKey,
  };
}

async function postConversion(
  context: JourneyRunContext,
  leadId: string,
  body: Record<string, unknown>,
  idempotencyKey: string,
  proof: Readonly<{ generation: string; csrfToken: string }>,
): Promise<JourneyHttpResponse> {
  const headers = authenticatedWriteHeaders(proof, idempotencyKey);
  const result = await context.page.evaluate<
    BrowserResponseData,
    { path: string; requestHeaders: Record<string, string>; requestBody: Record<string, unknown> }
  >(
    async ({
      path,
      requestHeaders,
      requestBody,
    }: {
      path: string;
      requestHeaders: Record<string, string>;
      requestBody: Record<string, unknown>;
    }) => {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'include',
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      const responseBody: unknown = await response.json();
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: responseBody,
      };
    },
    {
      path: `/api/v1/leads/${leadId}/convert`,
      requestHeaders: headers,
      requestBody: body,
    },
  );
  return {
    status: () => result.status,
    headers: () => result.headers,
    json: () => Promise.resolve(result.body),
  };
}

/**
 * Executes the three T1 conversion tail contracts against the real local API and tenant DB.
 * It replays the actual committed command, races two distinct commands against one claimed lead,
 * then injects a trigger scoped to a disposable seeded lead to prove late transactional rollback.
 */
export async function runT1ConversionTail(
  context: JourneyRunContext,
  conversion: Conversion,
): Promise<void> {
  const { viewport, recordStep } = context;
  const fixture = fixtureFor(viewport.id);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for independent SQL checks');
  const database: JourneyOracleDatabase = await openJourneyOracleDatabase(connection, context);
  try {
    await context.page.locator('summary.profile-chip').click();
    await context.page.getByRole('button', { name: '退出登录' }).click();
    await expect(context.page.getByPlaceholder('账号')).toBeVisible();
    const proof = await signInAsRole(context.page, 'KT_LEAD_OPERATOR');
    // Reuse the exact persisted command key and payload fields produced by the normal lead UI.
    const original = await database.query<{
      idempotency_key: string;
      source_version: number;
      customer_id: string;
      reason: string;
      name: string;
      value: string;
      currency: string;
      probability_basis_points: number;
      expected_close_date: string;
      receipt_id: string;
    }>(
      `SELECT c.idempotency_key,c.source_version,c.customer_id,c.reason,o.name,
              o.value::text AS value,o.currency,o.probability_basis_points,
              o.expected_close_date::text AS expected_close_date,c.receipt_id
         FROM lead_conversions c
         JOIN opportunities o ON o.tenant_id=c.tenant_id AND o.id=c.opportunity_id
        WHERE c.lead_id=$1 AND c.customer_id=$2`,
      [conversion.leadId, conversion.customerId],
    );
    expect(original.rows).toHaveLength(1);
    const command = original.rows[0];
    if (!command) throw new Error('T1 lead conversion command row is unavailable');
    const replayBody = {
      customerId: command.customer_id,
      expectedVersion: command.source_version,
      opportunityName: command.name,
      value: command.value,
      currency: command.currency,
      probabilityBasisPoints: command.probability_basis_points,
      expectedCloseDate: command.expected_close_date,
      reason: command.reason,
    };
    uuid(fixture.rollbackLeadId, 'rollback lead ID');
    expect(conversion.conversionStatusCode).toBe(201);
    uuid(conversion.conversionReceiptId, 'original conversion receipt');
    expect(conversion.conversionRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(conversion.conversionIdempotencyKey).toBe(command.idempotency_key);
    expect(command.receipt_id).toBe(conversion.conversionReceiptId);
    const replay = await postConversion(
      context,
      conversion.leadId,
      replayBody,
      command.idempotency_key,
      proof,
    );
    expect(replay.status()).toBe(201);
    const replayResult = record(await replay.json());
    expect(replayResult.receiptId).toBe(command.receipt_id);
    expect(replayResult.opportunityId).toBe(conversion.opportunityId);
    const conversionCount = await database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM lead_conversions WHERE lead_id=$1',
      [conversion.leadId],
    );
    expect(conversionCount.rows[0]?.count).toBe('1');
    recordStep(
      'conversion.replay',
      [
        committed(
          'committed',
          conversion.leadId,
          conversion.conversionRequestId,
          conversion.conversionStatusCode,
          conversion.conversionReceiptId,
        ),
        committed(
          'replayed',
          conversion.leadId,
          correlation(replay),
          replay.status(),
          uuid(replayResult.receiptId, 'replayed receipt'),
        ),
      ],
      [
        assertion('same_conversion_receipt', command.receipt_id, String(replayResult.receiptId)),
        assertion('one_conversion_row_after_replay', 1, Number(conversionCount.rows[0]?.count)),
      ],
    );

    const secondLead = await database.query<{ version: number; status: string }>(
      'SELECT version,status FROM leads WHERE id=$1',
      [fixture.concurrentLeadId],
    );
    expect(secondLead.rows).toHaveLength(1);
    expect(secondLead.rows[0]?.status).toBe('CLAIMED');
    const version = Number(secondLead.rows[0]?.version);
    const requests = [
      { key: randomUUID(), opportunityName: `${fixture.concurrentLeadTitle} A` },
      { key: randomUUID(), opportunityName: `${fixture.concurrentLeadTitle} B` },
    ];
    const concurrent = await Promise.all(
      requests.map(({ key, opportunityName }) =>
        postConversion(
          context,
          fixture.concurrentLeadId,
          {
            customerId: conversion.customerId,
            expectedVersion: version,
            opportunityName,
            value: '1000.000001',
            currency: 'USD',
            probabilityBasisPoints: 1500,
            expectedCloseDate: '2027-12-31',
            reason: '并发命令冲突验收',
          },
          key,
          proof,
        ),
      ),
    );
    const statuses = concurrent.map((response) => response.status()).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    const winnerIndex = concurrent.findIndex((response) => response.status() === 201);
    const rejectedIndex = 1 - winnerIndex;
    const winnerResponse = concurrent[winnerIndex];
    const rejectedResponse = concurrent[rejectedIndex];
    if (!winnerResponse || !rejectedResponse) throw new Error('Concurrent responses are missing');
    const winner = record(await winnerResponse.json());
    const rejected = record(await rejectedResponse.json());
    const winnerReceipt = uuid(winner.receiptId, 'concurrent conversion receipt');
    const rejectedError = record(rejected.error);
    const rawRejectedCode = rejectedError.code ?? rejected.code;
    const rejectedCode = typeof rawRejectedCode === 'string' ? rawRejectedCode.toUpperCase() : '';
    expect(rejectedCode).toBe('CONFLICT');
    const rejectedKey = requests[rejectedIndex]?.key;
    expect(rejectedKey).toBeTruthy();
    const winnerAudit = await database.query<{ id: string }>(
      "SELECT id FROM audit_events WHERE id=$1 AND action='lead.converted' AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'",
      [winnerReceipt, fixture.concurrentLeadId, correlation(winnerResponse)],
    );
    expect(winnerAudit.rows).toHaveLength(1);
    const racedCount = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM lead_conversions WHERE lead_id=$1`,
      [fixture.concurrentLeadId],
    );
    expect(racedCount.rows[0]?.count).toBe('1');
    const rejectedWrites = await database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM lead_conversions WHERE idempotency_key=$1',
      [rejectedKey],
    );
    expect(rejectedWrites.rows[0]?.count).toBe('0');
    recordStep(
      'conversion.concurrent',
      [
        committed(
          'committed',
          fixture.concurrentLeadId,
          correlation(winnerResponse),
          winnerResponse.status(),
          winnerReceipt,
        ),
        committed(
          'rejected',
          fixture.concurrentLeadId,
          correlation(rejectedResponse),
          rejectedResponse.status(),
          undefined,
          rejectedCode,
        ),
      ],
      [
        assertion('distinct_commands_yield_one_conversion', 1, Number(racedCount.rows[0]?.count)),
        assertion('one_command_rejected_as_conflict', 409, rejectedResponse.status()),
        assertion(
          'winner_receipt_exists_in_audit_ledger',
          true,
          winnerAudit.rows[0]?.id === winnerReceipt,
        ),
        assertion(
          'rejected_command_created_no_conversion',
          0,
          Number(rejectedWrites.rows[0]?.count),
        ),
      ],
    );

    // The seeder installs this random hook before browser startup; Playwright performs no DDL.
    const hook = await database.query<{
      trigger: string;
      function: string;
      schema: string;
      table_name: string;
      condition: string;
      function_definition: string;
    }>(
      `SELECT t.tgname AS trigger,p.proname AS function,n.nspname AS schema,
              c.relname AS table_name,pg_get_triggerdef(t.oid) AS condition,
              pg_get_functiondef(p.oid) AS function_definition
         FROM pg_trigger t
         JOIN pg_proc p ON p.oid=t.tgfoid
         JOIN pg_namespace n ON n.oid=p.pronamespace
         JOIN pg_class c ON c.oid=t.tgrelid
        WHERE t.tgname=$1 AND p.proname=$2 AND n.nspname=$3 AND NOT t.tgisinternal`,
      [fixture.rollbackTriggerName, fixture.rollbackFunctionName, fixture.rollbackSchemaName],
    );
    expect(hook.rows).toHaveLength(1);
    expect(hook.rows[0]?.schema).toBe(fixture.rollbackSchemaName);
    expect(hook.rows[0]?.table_name).toBe('lead_conversions');
    expect(hook.rows[0]?.condition).toContain(fixture.rollbackLeadId);
    expect(hook.rows[0]?.function_definition).toContain(fixture.rollbackInjectionId);
    const rollbackLead = await database.query<{ version: number; status: string }>(
      'SELECT version,status FROM leads WHERE id=$1',
      [fixture.rollbackLeadId],
    );
    expect(rollbackLead.rows[0]?.status).toBe('CLAIMED');
    const rollbackIdempotencyKey = randomUUID();
    const rollbackResponse = await postConversion(
      context,
      fixture.rollbackLeadId,
      {
        customerId: conversion.customerId,
        expectedVersion: Number(rollbackLead.rows[0]?.version),
        opportunityName: `${fixture.rollbackLeadTitle} rollback probe`,
        value: '2000.000001',
        currency: 'USD',
        probabilityBasisPoints: 2000,
        expectedCloseDate: '2027-12-31',
        reason: '验证晚期写入失败的事务回滚',
      },
      rollbackIdempotencyKey,
      proof,
    );
    expect(rollbackResponse.status()).toBe(500);
    const rollbackBody = record(await rollbackResponse.json());
    const rollbackCorrelation = correlation(rollbackResponse);
    const error = record(rollbackBody.error);
    expect(String(error.code).toUpperCase()).toBe('INTERNAL_ERROR');
    const afterRollback = await database.query<{
      version: number;
      status: string;
      conversions: string;
      opportunities: string;
      transitions: string;
      receipt_rows: string;
      audit: string;
      outbox: string;
    }>(
      `SELECT l.version,l.status,
          (SELECT count(*)::text FROM lead_conversions c WHERE c.tenant_id=l.tenant_id AND c.lead_id=l.id) conversions,
          (SELECT count(*)::text FROM opportunities o WHERE o.tenant_id=l.tenant_id AND o.lead_id=l.id) opportunities,
          (SELECT count(*)::text FROM lead_transitions tr WHERE tr.tenant_id=l.tenant_id AND tr.lead_id=l.id) transitions,
          (SELECT count(*)::text FROM lead_conversions c WHERE c.tenant_id=l.tenant_id AND c.idempotency_key=$3) receipt_rows,
          (SELECT count(*)::text FROM audit_events a WHERE a.organization_id=l.tenant_id AND a.correlation_id=$2) audit,
          (SELECT count(*)::text FROM domain_event_outbox e WHERE e.tenant_id=l.tenant_id AND e.correlation_id=$2) outbox
         FROM leads l WHERE l.id=$1`,
      [fixture.rollbackLeadId, rollbackCorrelation, rollbackIdempotencyKey],
    );
    expect(afterRollback.rows).toHaveLength(1);
    const clean = afterRollback.rows[0];
    expect(clean).toMatchObject({
      status: 'CLAIMED',
      version: rollbackLead.rows[0]?.version,
      conversions: '0',
      opportunities: '0',
      transitions: '0',
      receipt_rows: '0',
      audit: '0',
      outbox: '0',
    });
    recordStep(
      'conversion.rollback',
      [
        committed(
          'rolled-back',
          fixture.rollbackLeadId,
          rollbackCorrelation,
          rollbackResponse.status(),
          undefined,
          String(error.code).toUpperCase(),
        ),
      ],
      [
        assertion('lead_state_unchanged_after_late_failure', 'CLAIMED', clean?.status ?? ''),
        assertion(
          'conversion_opportunity_and_receipts_rolled_back',
          true,
          clean?.conversions === '0' &&
            clean.opportunities === '0' &&
            clean.transitions === '0' &&
            clean.receipt_rows === '0' &&
            clean.audit === '0' &&
            clean.outbox === '0',
        ),
      ],
    );
  } finally {
    await database.close();
  }
}
