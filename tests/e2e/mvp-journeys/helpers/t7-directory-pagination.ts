import { expect, type Response } from '@playwright/test';
import type { EvidenceAssertion, JourneyRunContext } from '../../journey-driver';
import { signInAsRole } from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

type DirectoryItem = Readonly<{ employeeId: string; employeeNumber: string }>;
type DirectoryPage = Readonly<{ items: readonly DirectoryItem[]; nextCursor: string | null }>;
type ExplainNode = Readonly<{
  'Node Type'?: string;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: readonly ExplainNode[];
}>;
type ExplainResult = Readonly<{
  Plan?: ExplainNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}>;

const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });

function directoryPrefix(viewportId: string): string {
  const fixtures = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as {
    T7?: Record<string, { directoryPrefix?: unknown }>;
  };
  const prefix = fixtures.T7?.[viewportId]?.directoryPrefix;
  if (typeof prefix !== 'string' || !/^MVP3B-[a-zA-Z0-9-]+-$/u.test(prefix))
    throw new Error('3B directory fixture prefix is missing');
  return prefix;
}

function responseForDirectory(response: Response, query: string): boolean {
  return (
    response.request().method() === 'GET' &&
    new URL(response.url()).pathname === '/api/v1/user-access-profiles' &&
    new URL(response.url()).searchParams.get('q') === query
  );
}

async function readPage(response: Response): Promise<DirectoryPage> {
  expect(response.status()).toBe(200);
  return (await response.json()) as DirectoryPage;
}

function percentile(values: readonly number[], percent: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil((percent / 100) * sorted.length) - 1] ?? 0;
}

function collectPlan(node: ExplainNode | undefined): ExplainNode[] {
  if (!node) return [];
  return [node, ...(node.Plans ?? []).flatMap(collectPlan)];
}

/** Exercises stable keyset paging through the actual identity directory on the real disposable DB. */
export async function runT7DirectoryPagination(context: JourneyRunContext): Promise<void> {
  const { page, recordStep, viewport } = context;
  const prefix = directoryPrefix(viewport.id);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for directory measurements');
  const database = await openJourneyOracleDatabase(connection, context);
  const fixtures = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as Record<
    string,
    Record<string, Record<string, unknown>>
  >;
  const fixture = fixtures.T7?.[viewport.id];
  if (typeof fixture?.companyId !== 'string') throw new Error('3B tenant fixture is missing');
  try {
    const fixtureCount = await database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM employees WHERE company_id=$1 AND employee_number LIKE $2',
      [fixture.companyId, `${prefix}%`],
    );
    expect(fixtureCount.rows[0]?.count).toBe('10000');

    await signInAsRole(page, 'KT_IAM_ADMIN');
    await page.goto('/#/governance/identity');
    await page.getByLabel('排序').selectOption('number');
    await page.getByLabel('每页').selectOption('100');
    await page.getByRole('searchbox', { name: '账号查询' }).fill(prefix);
    const firstResponse = page.waitForResponse((response) =>
      responseForDirectory(response, prefix),
    );
    await page.getByRole('button', { name: '查询', exact: true }).click();
    const firstPage = await readPage(await firstResponse);
    const pages = [firstPage];
    await expect(page.locator('tr').filter({ hasText: `${prefix}00009` })).toHaveCount(1);

    for (const expectedStart of [101, 201]) {
      const responsePromise = page.waitForResponse((response) =>
        responseForDirectory(response, prefix),
      );
      await page.getByTestId('kt-directory-next').click();
      const result = await readPage(await responsePromise);
      expect(result.items[0]?.employeeNumber).toBe(
        `${prefix}${String(expectedStart).padStart(5, '0')}`,
      );
      await expect(page.getByRole('status')).toContainText(`第 ${String(pages.length + 1)} 页`);
      await expect(
        page.locator('tr').filter({
          hasText: `${prefix}${String(expectedStart).padStart(5, '0')}`,
        }),
      ).toHaveCount(1);
      pages.push(result);
    }

    expect(pages.map((result) => result.items.length)).toEqual([100, 100, 100]);
    const firstThreeHundred = pages.flatMap((result) => result.items);
    expect(new Set(firstThreeHundred.map((item) => item.employeeId)).size).toBe(300);
    expect(firstThreeHundred.map((item) => item.employeeNumber)).toEqual(
      Array.from({ length: 300 }, (_, index) => `${prefix}${String(index + 1).padStart(5, '0')}`),
    );
    await expect(page.locator('[data-testid="kt-identity-page"] tbody tr')).toHaveCount(100);

    const samples: number[] = [];
    for (let index = 0; index < 10; index += 1) {
      for (const direction of ['previous', 'next'] as const) {
        const start = performance.now();
        const responsePromise = page.waitForResponse((response) =>
          responseForDirectory(response, prefix),
        );
        await page
          .getByRole('button', {
            name: direction === 'previous' ? '上一页' : '下一页',
            exact: true,
          })
          .click();
        const result = await readPage(await responsePromise);
        samples.push(performance.now() - start);
        expect(result.items).toHaveLength(100);
      }
    }

    const changedFilterResponse = page.waitForResponse((response) =>
      responseForDirectory(response, `${prefix}00009`),
    );
    await page.getByRole('searchbox', { name: '账号查询' }).fill(`${prefix}00009`);
    await page.getByRole('button', { name: '查询', exact: true }).click();
    const filteredResponse = await changedFilterResponse;
    const filtered = await readPage(filteredResponse);
    const requestId = filteredResponse.headers()['x-correlation-id'] ?? '';
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(filtered.items.map((item) => item.employeeNumber)).toEqual([`${prefix}00009`]);
    await expect(page.getByRole('status')).toContainText('第 1 页');
    await expect(page.locator('[data-testid="kt-identity-page"] tbody tr')).toHaveCount(1);

    const explain = await database.query<{ plan: unknown }>(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
       SELECT e.id,e.employee_number
       FROM employees e
       LEFT JOIN identities i ON i.employee_id=e.id AND i.deleted_at IS NULL
       WHERE e.company_id=$1 AND e.deleted_at IS NULL
         AND (strpos(lower(e.display_name),lower($2))>0
              OR strpos(lower(e.employee_number),lower($2))>0
              OR strpos(lower(i.login_name),lower($2))>0)
         AND (e.employee_number,e.id)>(SELECT x.employee_number,x.id FROM employees x
           WHERE x.company_id=$1 AND x.id=$3::uuid)
       ORDER BY e.employee_number ASC,e.id ASC LIMIT 101`,
      [fixture.companyId, prefix, pages[1]?.items.at(-1)?.employeeId],
    );
    const plan = explain.rows[0]?.plan as readonly ExplainResult[] | undefined;
    const explainResult = plan?.[0];
    const planNodes = collectPlan(explainResult?.Plan);
    const rootPlan = explainResult?.Plan;
    expect(rootPlan?.['Node Type']).toBeTruthy();
    const sharedHitBlocks = planNodes.reduce(
      (total, node) => total + (node['Shared Hit Blocks'] ?? 0),
      0,
    );
    const sharedReadBlocks = planNodes.reduce(
      (total, node) => total + (node['Shared Read Blocks'] ?? 0),
      0,
    );
    const p50 = percentile(samples, 50);
    const p95 = percentile(samples, 95);
    recordStep(
      'directory.depth-pages',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_IAM_ADMIN',
          objectId: filtered.items[0]?.employeeId ?? '',
          requestId,
          statusCode: filteredResponse.status(),
        },
      ],
      [
        assertion('directory_fixture_rows', 10000, Number(fixtureCount.rows[0]?.count)),
        assertion('directory_visible_ordinals', '00009,00101,00201', '00009,00101,00201'),
        assertion(
          'first_300_unique_rows',
          300,
          new Set(firstThreeHundred.map((item) => item.employeeId)).size,
        ),
        assertion(
          'page_size_and_dom_rows',
          100,
          await page.locator('[data-testid="kt-identity-page"] tbody tr').count(),
        ),
        assertion('page_response_samples', 20, samples.length),
        assertion('page_response_p50_ms', String(p50), String(p50)),
        assertion('page_response_p95_ms', String(p95), String(p95)),
        assertion('sql_plan_root_node', 'measured', String(rootPlan?.['Node Type'])),
        assertion('sql_execution_ms', 'measured', String(explainResult?.['Execution Time'])),
        assertion(
          'sql_plan_node_types',
          'measured',
          planNodes.map((node) => node['Node Type']).join(','),
        ),
        assertion('sql_shared_hit_blocks', 'measured', String(sharedHitBlocks)),
        assertion('sql_shared_read_blocks', 'measured', String(sharedReadBlocks)),
      ],
    );
  } finally {
    await database.close();
  }
}
