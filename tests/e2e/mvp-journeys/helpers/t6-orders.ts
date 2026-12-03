import { randomUUID } from 'node:crypto';
import { expect, type BrowserContext } from '@playwright/test';
import { releasedOrderFixture } from '../../../../apps/api/test/fixtures/released-order-http';
import { signInAsRole, type JourneyRunContext } from '../../journey-driver';
import { assertJourneyOracleTarget, openJourneyOracleDatabase } from './local-database';
import { roleForCommercialPath } from './t4-credit-source';

/** Build the two unbilled T6 orders on the real T1 customer's credit line through standard roles. */
export async function createT6ControlOrders(
  journey: JourneyRunContext,
  source: Readonly<{
    companyId: string;
    customerId: string;
    creditLimitId: string;
    creditValidUntil: string;
  }>,
  suffix: string,
) {
  const base = new URL(process.env.KINGTURF_BASE_URL ?? 'http://127.0.0.1:4173');
  expect(base.href).toBe(`${base.origin}/`);
  expect(base.protocol).toBe('http:');
  expect(base.hostname).toBe('127.0.0.1');
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('T6 order fixture requires a disposable database');
  await assertJourneyOracleTarget(connection, journey);
  const browser = journey.page.context().browser();
  if (!browser) throw new Error('T6 fixture requires the actual journey browser');
  const actors = new Map<
    string,
    {
      context: BrowserContext;
      page: JourneyRunContext['page'];
      session: Awaited<ReturnType<typeof signInAsRole>>;
    }
  >();
  const openActor = async (role: string) => {
    const current = actors.get(role);
    if (current) return current;
    const { width, height } = journey.viewport;
    const context = await browser.newContext({ baseURL: base.origin, viewport: { width, height } });
    try {
      const page = await context.newPage();
      journey.trackActorPage(page);
      const session = await signInAsRole(page, role);
      const actor = { context, page, session };
      actors.set(role, actor);
      return actor;
    } catch (failure) {
      await context.close();
      throw failure;
    }
  };
  const request = async (role: string, path: string, body?: Record<string, unknown>) => {
    const { page, session } = await openActor(role);
    const receipt = await page.evaluate(
      async ({ endpoint, input, generation, csrfToken, key }) => {
        const response = await fetch(endpoint, {
          method: input ? 'POST' : 'GET',
          credentials: 'include',
          headers: {
            'content-type': 'application/json',
            'x-kingturf-session-generation': generation,
            'x-kingturf-csrf': csrfToken,
            'Idempotency-Key': key,
          },
          ...(input ? { body: JSON.stringify(input) } : {}),
        });
        return {
          status: response.status,
          requestId: response.headers.get('x-correlation-id') ?? '',
          body: (await response.json()) as Record<string, unknown>,
        };
      },
      {
        endpoint: '/api/v1' + path,
        input: body,
        generation: session.generation,
        csrfToken: session.csrfToken,
        key: `T6-ORDER-${randomUUID()}`,
      },
    );
    expect(receipt.status, `${role} fixture command ${path}`).toBeGreaterThanOrEqual(200);
    expect(receipt.status, `${role} fixture command ${path}`).toBeLessThan(300);
    return receipt;
  };
  try {
    const graph = await releasedOrderFixture(
      async (path, roleToken, body) =>
        (await request(roleForCommercialPath(path, roleToken), path, body)).body,
      'builder',
      'credit-approver',
      true,
      '1',
      {
        keyPrefix: `T6-${suffix}`,
        existingCustomer: {
          id: source.customerId,
          creditLimitId: source.creditLimitId,
          creditValidUntil: source.creditValidUntil,
        },
        quotePricing: {
          subtotal: '100',
          discount: '0',
          total: '100',
          cost: '80',
          margin: '20',
          marginBasisPoints: 2000,
          discountBasisPoints: 0,
        },
      },
    );
    const oracle = await openJourneyOracleDatabase(connection, journey);
    let quoteLineId: string;
    try {
      const lines = await oracle.query<{ id: string }>(
        'SELECT id FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2',
        [source.companyId, graph.quoteRevisionId],
      );
      expect(lines.rows).toHaveLength(1);
      const [line] = lines.rows;
      if (!line) throw new Error('T6 signed quote line missing');
      quoteLineId = line.id;
    } finally {
      await oracle.close();
    }
    const release = async (orderNumber: string) => {
      const result = await request('KT_ORDER_OPERATOR', '/sales-orders', {
        customerId: graph.customerId,
        opportunityId: graph.opportunityId,
        orderNumber,
        quoteRevisionId: graph.quoteRevisionId,
        quoteSnapshotId: graph.quoteSnapshotId,
        creditDecisionId: graph.creditDecisionId,
        contractRevisionId: graph.contractRevisionId,
        signatureEvidenceId: graph.signatureEvidenceId,
        currency: 'CNY',
        total: '100',
        lines: [
          {
            description: '合成业务对账服务',
            quantity: '1',
            unitPrice: '100',
            total: '100',
            lineKind: 'SERVICE',
            quoteLineId,
            salesUnitCode: 'EA',
          },
        ],
      });
      expect(result.status).toBe(201);
      const id = result.body.id;
      expect(id).toMatch(/^[a-f0-9-]{36}$/iu);
      if (typeof id !== 'string') throw new Error('T6 released order ID missing');
      return { id, orderNumber, requestId: result.requestId, status: result.status };
    };
    return {
      receivable: await release(`SO-T6-AR-${suffix}`),
      commission: await release(`SO-T6-COM-${suffix}`),
    };
  } finally {
    await Promise.all([...actors.values()].map(({ context }) => context.close()));
  }
}
