import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type EvidenceOutcome = 'observed' | 'committed' | 'replayed' | 'rejected' | 'rolled-back';
export type EvidenceObservation = Readonly<{
  outcome: EvidenceOutcome;
  actorRole: string;
  objectId: string;
  requestId: string;
  statusCode: number;
  receiptId?: string;
  errorCode?: string;
}>;
export type EvidenceAssertion = Readonly<{
  name: string;
  expected: string | number | boolean | null;
  actual: string | number | boolean | null;
}>;
export type EvidenceStep = Readonly<{
  id: string;
  observations: readonly EvidenceObservation[];
  assertions: readonly EvidenceAssertion[];
}>;
export type JourneyViewport = Readonly<{ id: string; width: number; height: number }>;
export type JourneyRunContext = Readonly<{
  page: Page;
  testInfo: TestInfo;
  viewport: JourneyViewport;
  recordStep: (
    id: string,
    observations: EvidenceObservation[],
    assertions: EvidenceAssertion[],
  ) => void;
}>;

type JourneyStepContract = Readonly<{
  id: string;
  outcomes: readonly EvidenceOutcome[];
  errorCode?: string;
}>;
type JourneyManifest = Readonly<{
  viewports: readonly JourneyViewport[];
  suites: Readonly<
    Record<
      string,
      Readonly<{
        journeys?: readonly Readonly<{
          id: string;
          steps: readonly JourneyStepContract[];
        }>[];
      }>
    >
  >;
}>;

const manifest = JSON.parse(
  readFileSync(join(process.cwd(), 'scripts/mvp-journey/manifest.json'), 'utf8'),
) as unknown as JourneyManifest;

export function testJourneyAcrossViewports(
  suiteId: string,
  journeyId: string,
  execute: (context: JourneyRunContext) => Promise<void>,
): void {
  const contract = manifest.suites[suiteId]?.journeys?.find((journey) => journey.id === journeyId);
  expect(contract, `journey ${journeyId} must be registered in suite ${suiteId}`).toBeTruthy();
  if (!contract) throw new Error(`journey ${journeyId} is not registered in suite ${suiteId}`);
  const selectedViewport = process.env.MVP_JOURNEY_VIEWPORT;
  const viewports = (manifest.viewports as JourneyViewport[]).filter(
    (viewport) => !selectedViewport || viewport.id === selectedViewport,
  );
  expect(viewports.length, 'selected journey viewport must be registered').toBeGreaterThan(0);
  for (const viewport of viewports) {
    test(`${suiteId}/${journeyId} ${viewport.id}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const steps: EvidenceStep[] = [];
      const recordStep = (
        id: string,
        observations: EvidenceObservation[],
        assertions: EvidenceAssertion[],
      ) => {
        const expected: JourneyStepContract | undefined = contract.steps[steps.length];
        if (!expected) throw new Error(`${id} is not registered at this position in the manifest`);
        expect(expected.id, 'journey steps must be recorded in manifest order').toBe(id);
        expect(observations.length, `${id} must record each expected command outcome`).toBe(
          expected.outcomes.length,
        );
        expect(
          observations.map((observation) => observation.outcome).sort(),
          `${id} must record the exact outcome multiset`,
        ).toEqual([...expected.outcomes].sort());
        for (const observation of observations) {
          if (observation.outcome === 'rejected') {
            expect(
              observation.statusCode,
              `${id} rejection must be an HTTP 4xx`,
            ).toBeGreaterThanOrEqual(400);
            expect(observation.statusCode, `${id} rejection must be an HTTP 4xx`).toBeLessThan(500);
          }
          if (observation.outcome === 'rolled-back') {
            expect(observation.statusCode, `${id} rollback must be HTTP 500`).toBe(500);
            expect(observation.errorCode, `${id} rollback error must match manifest`).toBe(
              expected.errorCode,
            );
          }
        }
        expect(assertions.length, `${id} must record at least one asserted result`).toBeGreaterThan(
          0,
        );
        steps.push({ id, observations, assertions });
      };
      await execute({ page, testInfo, viewport, recordStep });
      expect(
        steps.map((step) => step.id),
        'journey must complete every required step',
      ).toEqual(contract.steps.map((step) => step.id));
      const actualViewport = await page.evaluate(() => ({
        innerWidth: globalThis.innerWidth,
        innerHeight: globalThis.innerHeight,
      }));
      expect(actualViewport).toEqual({ innerWidth: viewport.width, innerHeight: viewport.height });
      await testInfo.attach('mvp-journey-case.json', {
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            journeyId,
            viewportId: viewport.id,
            ...actualViewport,
            status: 'passed',
            steps,
          }),
        ),
      });
    });
  }
}

export function roleCredentials(roleKey: string): Readonly<{ login: string; password: string }> {
  let credentials: Record<string, { login?: string; password?: string }>;
  try {
    const parsed: unknown = JSON.parse(process.env.MVP_JOURNEY_ROLE_CREDENTIALS ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    credentials = parsed as Record<string, { login?: string; password?: string }>;
  } catch {
    throw new Error('synthetic role credentials are unavailable');
  }
  const account = credentials[roleKey];
  expect(account?.login, `${roleKey} synthetic login must be provisioned`).toBeTruthy();
  expect(account?.password, `${roleKey} synthetic password must be provisioned`).toBeTruthy();
  return { login: account?.login ?? '', password: account?.password ?? '' };
}

export async function signInAsRole(
  page: Page,
  roleKey: string,
): Promise<Readonly<{ generation: string; csrfToken: string }>> {
  const account = roleCredentials(roleKey);
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(account.login);
  await page.getByPlaceholder('密码').fill(account.password);
  const loginResponsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return (
      request.method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/auth/login' &&
      response.ok()
    );
  });
  await page.getByRole('button', { name: '登录', exact: true }).click();
  const loginResponse = await loginResponsePromise;
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
  const session = (await loginResponse.json()) as { generation?: unknown; csrfToken?: unknown };
  if (typeof session.generation !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(session.generation))
    throw new Error('Login response did not contain a valid session generation');
  if (
    typeof session.csrfToken !== 'string' ||
    !/^v1\.s\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u.test(session.csrfToken)
  )
    throw new Error('Login response did not contain a valid session write proof');
  return { generation: session.generation, csrfToken: session.csrfToken };
}
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- callers provide the exact fixture projection they consume.
export function journeyFixtures<T extends Record<string, unknown>>(journeyId: string): T {
  let fixtures: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    fixtures = parsed as Record<string, unknown>;
  } catch {
    throw new Error('synthetic MVP journey fixtures are unavailable');
  }
  const value = fixtures[journeyId];
  expect(value, `${journeyId} isolated fixture must be provisioned`).toBeTruthy();
  return value as T;
}
