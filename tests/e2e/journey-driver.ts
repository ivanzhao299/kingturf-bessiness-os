import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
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
type BoundEvidenceObservation = EvidenceObservation &
  Readonly<{ actorEmployeeId: string; testSessionBindingId: string }>;
export type EvidenceAssertion = Readonly<{
  name: string;
  expected: string | number | boolean | null;
  actual: string | number | boolean | null;
}>;
export type EvidenceStep = Readonly<{
  id: string;
  observations: readonly BoundEvidenceObservation[];
  assertions: readonly EvidenceAssertion[];
}>;
export type JourneyViewport = Readonly<{ id: string; width: number; height: number }>;
export type JourneyRunContext = Readonly<{
  page: Page;
  testInfo: TestInfo;
  viewport: JourneyViewport;
  trackActorPage: (page: Page) => void;
  recordStep: (
    id: string,
    observations: EvidenceObservation[],
    assertions: EvidenceAssertion[],
  ) => void;
}>;

type JourneyStepContract = Readonly<{
  id: string;
  outcomes: readonly EvidenceOutcome[];
  actorRoles: readonly string[];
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
          distinctActorSteps?: readonly (readonly [string, number, string, number])[];
        }>[];
      }>
    >
  >;
}>;

const manifest = JSON.parse(
  readFileSync(join(process.cwd(), 'scripts/mvp-journey/manifest.json'), 'utf8'),
) as unknown as JourneyManifest;
type AuthenticatedActorBinding = Readonly<{
  roleKey: string;
  employeeId: string;
  sessionId: string;
  generation: string;
}>;
const actorSessions = new WeakMap<Page, Map<string, AuthenticatedActorBinding>>();
const actorRequests = new WeakMap<Page, Map<string, AuthenticatedActorBinding | null>>();
const sessionsByGeneration = new WeakMap<Page, Map<string, AuthenticatedActorBinding>>();
const observedPages = new WeakSet<Page>();

function requestActorFor(
  actorPages: ReadonlySet<Page>,
  requestId: string,
): AuthenticatedActorBinding | undefined {
  let actor: AuthenticatedActorBinding | undefined;
  for (const actorPage of actorPages) {
    const candidate = actorRequests.get(actorPage)?.get(requestId);
    if (candidate === undefined) continue;
    if (candidate === null || actor !== undefined)
      throw new Error('Request correlation is shared by multiple authenticated observations');
    actor = candidate;
  }
  return actor;
}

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
      if (/^T[1-7]$/u.test(journeyId)) {
        // A business journey is a complete multi-role UI chain, not a small smoke.
        // Keep each action bounded so a missing control fails quickly, while allowing
        // enough total time for real logins, writes, and independent DB assertions.
        testInfo.setTimeout(8 * 60_000);
        page.setDefaultTimeout(10_000);
        page.setDefaultNavigationTimeout(10_000);
      }
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const actorPages = new Set([page]);
      const trackActorPage = (actorPage: Page): void => {
        actorPages.add(actorPage);
      };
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
        expect(expected.actorRoles.length, `${id} must pin every command to an actor role`).toBe(
          observations.length,
        );
        expect(
          observations.map((observation) => observation.outcome).sort(),
          `${id} must record the exact outcome multiset`,
        ).toEqual([...expected.outcomes].sort());
        const identities = actorSessions.get(page);
        const boundObservations = observations.map((observation, observationIndex) => {
          expect(
            observation.actorRole,
            `${id} command ${String(observationIndex)} used the wrong role`,
          ).toBe(expected.actorRoles[observationIndex]);
          const roleIdentity = identities?.get(observation.actorRole);
          const requestIdentity = requestActorFor(actorPages, observation.requestId);
          if (requestIdentity) {
            expect(
              requestIdentity.roleKey,
              `${id} command must come from an authenticated session for the expected role`,
            ).toBe(observation.actorRole);
          }
          const identity = requestIdentity ?? roleIdentity;
          if (!identity) throw new Error(`${id} actor session identity is unavailable`);
          return {
            ...observation,
            actorEmployeeId: identity.employeeId,
            testSessionBindingId: identity.sessionId,
          };
        });
        for (const observation of boundObservations) {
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
        steps.push({ id, observations: boundObservations, assertions });
        testInfo.annotations.push({ type: 'mvp-completed-step', description: id });
      };
      await execute({ page, testInfo, viewport, trackActorPage, recordStep });
      expect(
        steps.map((step) => step.id),
        'journey must complete every required step',
      ).toEqual(contract.steps.map((step) => step.id));
      for (const [
        stepAId,
        observationAIndex,
        stepBId,
        observationBIndex,
      ] of contract.distinctActorSteps ?? []) {
        const stepA = steps.find((step) => step.id === stepAId);
        const stepB = steps.find((step) => step.id === stepBId);
        const observationA = stepA?.observations[observationAIndex];
        const observationB = stepB?.observations[observationBIndex];
        expect(
          observationA && observationB,
          'distinct actor contract must reference recorded evidence',
        ).toBeTruthy();
        if (!observationA || !observationB) throw new Error('distinct actor evidence is missing');
        const bindingA = requestActorFor(actorPages, observationA.requestId);
        const bindingB = requestActorFor(actorPages, observationB.requestId);
        expect(bindingA, `${stepAId} must bind to an observed authenticated request`).toBeTruthy();
        expect(bindingB, `${stepBId} must bind to an observed authenticated request`).toBeTruthy();
        if (!bindingA || !bindingB)
          throw new Error('distinct actor request binding is unavailable');
        expect(bindingA.employeeId, 'distinct actors must be different employees').not.toBe(
          bindingB.employeeId,
        );
        expect(
          bindingA.generation,
          'distinct actors must use separate authenticated sessions',
        ).not.toBe(bindingB.generation);
      }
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

export async function signOutBeforeRoleHandoff(page: Page): Promise<void> {
  if (page.url() === 'about:blank') await page.goto('/');
  const profile = page.locator('details.profile-menu');
  const login = page.getByPlaceholder('账号');
  await expect(profile.or(login).first()).toBeVisible();
  if (await login.isVisible()) return;
  if ((await profile.getAttribute('open')) === null) await profile.locator('summary').click();
  const [logout] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v1/auth/logout',
    ),
    profile.getByRole('button', { name: '退出登录', exact: true }).click(),
  ]);
  expect(logout.status(), '角色交接需成功结束当前会话').toBe(204);
  await expect(login).toBeVisible();
}

export async function signInAsRole(
  page: Page,
  roleKey: string,
): Promise<Readonly<{ generation: string; csrfToken: string; employeeId: string }>> {
  const account = roleCredentials(roleKey);
  return signInWithCredentials(page, roleKey, account.login, account.password);
}

/** Authenticate a dedicated synthetic journey actor and bind its real browser requests to a role label. */
export async function signInWithCredentials(
  page: Page,
  roleKey: string,
  login: string,
  password: string,
  expectedEmployeeId?: string,
): Promise<Readonly<{ generation: string; csrfToken: string; employeeId: string }>> {
  expect(roleKey, 'synthetic actor role label is required').toMatch(/^[A-Z][A-Z0-9_]{2,63}$/u);
  expect(login, 'synthetic actor login is required').not.toBe('');
  expect(password, 'synthetic actor password is required').not.toBe('');
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(login);
  await page.getByPlaceholder('密码').fill(password);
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
  const sessionIdentity = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include' });
    return {
      status: response.status,
      body: (await response.json()) as { employeeId?: unknown },
    };
  });
  expect(sessionIdentity.status, 'authenticated session identity must be readable').toBe(200);
  if (
    typeof sessionIdentity.body.employeeId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      sessionIdentity.body.employeeId,
    )
  )
    throw new Error('Authenticated session did not expose a valid employee identity');
  let expectedEmployees: Record<string, string> = {};
  if (expectedEmployeeId === undefined) {
    try {
      const parsed: unknown = JSON.parse(process.env.MVP_JOURNEY_ACTOR_EMPLOYEES ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      expectedEmployees = parsed as Record<string, string>;
    } catch {
      throw new Error('synthetic actor identity roster is unavailable');
    }
  }
  const expectedId = expectedEmployeeId ?? expectedEmployees[roleKey];
  expect(
    sessionIdentity.body.employeeId,
    `${roleKey} authenticated employee must match the seeded role roster`,
  ).toBe(expectedId);
  const identity = {
    roleKey,
    employeeId: sessionIdentity.body.employeeId,
    sessionId: randomUUID(),
    generation: session.generation,
  };
  const sessions = actorSessions.get(page) ?? new Map<string, AuthenticatedActorBinding>();
  sessions.set(roleKey, identity);
  actorSessions.set(page, sessions);
  const generations =
    sessionsByGeneration.get(page) ?? new Map<string, AuthenticatedActorBinding>();
  generations.set(session.generation, identity);
  sessionsByGeneration.set(page, generations);
  if (!observedPages.has(page)) {
    page.on('response', (response) => {
      const request = response.request();
      const correlationId =
        response.headers()['x-correlation-id'] ?? request.headers()['x-correlation-id'];
      const generation = request.headers()['x-kingturf-session-generation'];
      if (!correlationId || !generation) return;
      const requestIdentity = sessionsByGeneration.get(page)?.get(generation);
      if (!requestIdentity) return;
      const requestBindings =
        actorRequests.get(page) ?? new Map<string, AuthenticatedActorBinding | null>();
      const existing = requestBindings.get(correlationId);
      requestBindings.set(
        correlationId,
        existing === undefined || existing === requestIdentity ? requestIdentity : null,
      );
      actorRequests.set(page, requestBindings);
    });
    observedPages.add(page);
  }
  return {
    generation: session.generation,
    csrfToken: session.csrfToken,
    employeeId: sessionIdentity.body.employeeId,
  };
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
