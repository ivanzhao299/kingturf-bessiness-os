import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Response } from '@playwright/test';
import {
  journeyFixtures,
  signInAsRole,
  signInWithCredentials,
  testJourneyAcrossViewports,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from './journey-driver';

// Browser traces and screenshots can capture input values or credential request bodies.
test.use({ trace: 'off', screenshot: 'off' });

type EmployeeFixture = Readonly<{
  companyId: string;
  viewportId: string;
  employeeId: string;
  employeeNumber: string;
  displayName: string;
}>;
type A01Fixture = Readonly<{
  companyId: string;
  viewportId: string;
  targets: Readonly<Record<'A01' | 'A02' | 'A03', EmployeeFixture>>;
}>;

const ADMIN = 'KT_TEST_ADMIN';
const READER = 'KT_EMPLOYEE_READER';
const RESET_TARGET = 'KT_ACCOUNT_RESET_TARGET';
const CHANGE_TARGET = 'KT_ACCOUNT_CHANGE_TARGET';
const correlationIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function requiredBaseURL(): string {
  const value = process.env.KINGTURF_BASE_URL;
  expect(value, 'isolated local browser URL is required').toBeTruthy();
  return value ?? '';
}

function assertion(
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
) {
  return { name, expected, actual } satisfies EvidenceAssertion;
}

async function observation(
  response: Response,
  outcome: EvidenceObservation['outcome'],
  actorRole: string,
  objectId: string,
  capturedErrorCode?: string,
): Promise<EvidenceObservation> {
  const requestId = response.headers()['x-correlation-id'];
  expect(requestId, 'API response should return its correlation ID').toMatch(correlationIdPattern);
  if (!requestId) throw new Error('API response omitted its correlation ID');
  let errorCode: string | undefined;
  if (outcome === 'rejected' || outcome === 'rolled-back') {
    let rawCode = capturedErrorCode;
    if (rawCode === undefined) {
      const body = (await response.json()) as { error?: { code?: unknown } };
      rawCode = typeof body.error?.code === 'string' ? body.error.code : '';
    }
    const normalizedCode = rawCode.toUpperCase();
    expect(normalizedCode, 'rejected API response must contain a structured error code').toMatch(
      /^[A-Z][A-Z0-9_]{1,63}$/u,
    );
    if (!normalizedCode) throw new Error('rejected API response omitted its error code');
    errorCode = normalizedCode;
  }
  return {
    outcome,
    actorRole,
    objectId,
    requestId,
    statusCode: response.status(),
    ...(errorCode ? { errorCode } : {}),
  };
}

function responseFor(page: Page, path: string, method: string): Promise<Response> {
  const expected = new URL(path, requiredBaseURL());
  return page.waitForResponse((response) => {
    const actual = new URL(response.url());
    return (
      actual.origin === expected.origin &&
      actual.pathname === expected.pathname &&
      (!expected.search || actual.search === expected.search) &&
      response.request().method() === method
    );
  });
}

function employeeFixture(journeyId: 'A01' | 'A02' | 'A03', viewportId: string): EmployeeFixture {
  if (journeyId === 'A01') {
    const fixture = journeyFixtures<A01Fixture>('A01');
    expect(fixture.viewportId).toBe(viewportId);
    return fixture.targets[journeyId];
  }
  const fixture = journeyFixtures<EmployeeFixture>(journeyId);
  expect(fixture.viewportId).toBe(viewportId);
  return fixture;
}

async function openIdentityEmployee(
  page: Page,
  employee: EmployeeFixture,
  status: 'unprovisioned' | 'accounts' = 'unprovisioned',
) {
  await page.goto('/#/governance/identity');
  const host = page.getByTestId('kt-identity-page');
  const statusFilter = host.getByLabel('账号状态');
  if ((await statusFilter.inputValue()) !== status) {
    const statusRead = responseFor(page, '/api/v1/user-access-profiles', 'GET');
    await statusFilter.selectOption(status);
    expect((await statusRead).status()).toBe(200);
  }
  const query = host.getByRole('searchbox', { name: '账号查询' });
  await query.fill(employee.employeeNumber);
  const listResponse = responseFor(page, '/api/v1/user-access-profiles', 'GET');
  await host.getByRole('button', { name: '查询', exact: true }).click();
  const response = await listResponse;
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { items?: { employeeId?: string }[] };
  expect(body.items?.filter((item) => item.employeeId === employee.employeeId)).toHaveLength(1);
  const row = host.getByRole('row').filter({ hasText: employee.employeeNumber });
  await row.getByTestId('kt-identity-open').click();
  const drawer = page.getByRole('dialog').filter({ hasText: '用户 360' });
  await expect(drawer).toContainText(employee.displayName);
  return { drawer, readResponse: response };
}

async function provision(
  page: Page,
  employee: EmployeeFixture,
  login: string,
  password: string,
): Promise<Response> {
  const { drawer } = await openIdentityEmployee(page, employee);
  await drawer.getByTestId('kt-identity-action-provision').click();
  const form = drawer.getByTestId('kt-identity-form-provision').locator('form');
  await form.getByLabel('登录名').fill(login);
  await form.getByLabel('临时密码').fill(password);
  const responsePromise = responseFor(
    page,
    `/api/v1/employees/${employee.employeeId}/identity`,
    'PUT',
  );
  await form.getByRole('button', { name: '开通登录账号', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(204);
  const closeDetails = page.getByRole('button', { name: '关闭详情', exact: true });
  if (await closeDetails.isVisible()) await closeDetails.click();
  return response;
}

async function firstLoginChange(
  page: Page,
  currentPassword: string,
  newPassword: string,
): Promise<Response> {
  await expect(page.getByRole('heading', { name: '首次登录请修改密码' })).toBeVisible();
  const form = page.locator('form.password-change-form');
  await form.getByLabel('临时密码').fill(currentPassword);
  await form.getByLabel('新密码', { exact: true }).fill(newPassword);
  await form.getByLabel('确认新密码', { exact: true }).fill(newPassword);
  const responsePromise = responseFor(page, '/api/v1/auth/credential', 'PUT');
  await form.getByRole('button', { name: '更新密码', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(204);
  await expect(form.getByRole('button', { name: '使用新密码重新登录' })).toBeVisible();
  await form.getByRole('button', { name: '使用新密码重新登录' }).click();
  await expect(page.getByPlaceholder('账号')).toBeVisible();
  return response;
}

async function forceReloadedSession(
  page: Page,
  roleKey: string,
  login: string,
  password: string,
  employeeId: string,
) {
  return signInWithCredentials(page, roleKey, login, password, employeeId);
}

async function fetchSession(
  page: Page,
  generation?: string,
): Promise<Readonly<{ response: Response; status: number; errorCode?: string }>> {
  const pending = responseFor(page, '/api/v1/auth/session', 'GET');
  const result = await page.evaluate(async (sessionGeneration) => {
    const response = await fetch('/api/v1/auth/session', {
      credentials: 'include',
      headers: sessionGeneration ? { 'x-kingturf-session-generation': sessionGeneration } : {},
    });
    let errorCode: string | undefined;
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { code?: unknown };
      } | null;
      if (typeof body?.error?.code === 'string') errorCode = body.error.code;
    } else {
      await response.json();
    }
    return { status: response.status, ...(errorCode ? { errorCode } : {}) };
  }, generation);
  return { response: await pending, ...result };
}

async function isolatedActorPage(
  page: Page,
  viewport: Readonly<{ width: number; height: number }>,
  trackActorPage: (page: Page) => void,
) {
  const browser = page.context().browser();
  if (!browser) throw new Error('browser context is required for an independent login session');
  const context = await browser.newContext({
    baseURL: requiredBaseURL(),
    viewport: { width: viewport.width, height: viewport.height },
  });
  const actorPage = await context.newPage();
  trackActorPage(actorPage);
  return { context, page: actorPage };
}

async function resetCredential(page: Page, employee: EmployeeFixture, password: string) {
  const { drawer } = await openIdentityEmployee(page, employee, 'accounts');
  const commands = drawer.locator('.governance-object-actions');
  await commands.getByRole('button', { name: '重置登录凭据', exact: true }).click();
  const form = commands
    .locator('form')
    .filter({ has: page.getByRole('heading', { name: '重置登录凭据' }) });
  await expect(form).toBeVisible();
  await form.getByLabel('临时密码').fill(password);
  page.once('dialog', (dialog) => dialog.accept());
  const responsePromise = responseFor(
    page,
    `/api/v1/employees/${employee.employeeId}/identity`,
    'PUT',
  );
  await form.getByRole('button', { name: '重置登录凭据', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(204);
  return response;
}

async function openOwnProfile(
  page: Page,
): Promise<{ drawer: ReturnType<Page['getByTestId']>; response: Response }> {
  const menu = page.getByTestId('kt-profile-menu');
  await menu.click();
  const read = responseFor(page, '/api/v1/me/profile', 'GET');
  await page.getByRole('button', { name: '个人资料', exact: true }).click();
  const response = await read;
  expect(response.status()).toBe(200);
  const drawer = page.getByTestId('kt-profile-self-service');
  await expect(drawer.getByTestId('kt-profile-preferred-name')).toBeEnabled();
  return { drawer, response };
}

async function saveProfile(
  drawer: Awaited<ReturnType<typeof openOwnProfile>>['drawer'],
  page: Page,
) {
  const responsePromise = responseFor(page, '/api/v1/me/profile', 'PATCH');
  await drawer.getByTestId('kt-profile-save').click();
  return responsePromise;
}

async function fetchOne(page: Page, path: string): Promise<Response> {
  const pending = responseFor(page, path, 'GET');
  await page.evaluate(async (url) => {
    await fetch(url, { credentials: 'include' });
  }, path);
  return pending;
}

async function runA01({ page, viewport, recordStep }: JourneyRunContext) {
  const employee = employeeFixture('A01', viewport.id);
  await signInAsRole(page, ADMIN);
  const { drawer } = await openIdentityEmployee(page, employee);
  await drawer.getByTestId('kt-identity-action-provision').click();
  const form = drawer.getByTestId('kt-identity-form-provision').locator('form');
  const login = `as-${viewport.id}-a01-${randomUUID().slice(0, 8)}`;
  const fourteenCodePoints = '🟦'.repeat(14);
  await form.getByLabel('登录名').fill(login);
  await form.getByLabel('临时密码').fill(fourteenCodePoints);
  let provisionRequests = 0;
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      new URL(request.url()).pathname === `/api/v1/employees/${employee.employeeId}/identity`
    )
      provisionRequests++;
  });
  await form.getByRole('button', { name: '开通登录账号', exact: true }).click();
  await expect(form.getByText(/临时密码至少 15/u)).toBeVisible();
  expect(provisionRequests).toBe(0);
  recordStep(
    'provision.reject-14',
    [],
    [
      assertion(
        'fourteen_unicode_code_points_rejected_before_request',
        true,
        provisionRequests === 0,
      ),
    ],
  );

  const fifteenCodePoints = '🟦'.repeat(15);
  await form.getByLabel('临时密码').fill(fifteenCodePoints);
  const responsePromise = responseFor(
    page,
    `/api/v1/employees/${employee.employeeId}/identity`,
    'PUT',
  );
  await form.getByRole('button', { name: '开通登录账号', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(204);
  recordStep(
    'provision.create-15',
    [await observation(response, 'committed', ADMIN, employee.employeeId)],
    [assertion('fifteen_unicode_code_points_created', true, true)],
  );

  const readback = await fetchOne(
    page,
    `/api/v1/user-access-profiles?status=accounts&q=${encodeURIComponent(employee.employeeNumber)}&limit=25`,
  );
  const records = (await readback.json()) as {
    items?: { employeeId?: string; loginName?: string | null }[];
  };
  const created = records.items?.find((item) => item.employeeId === employee.employeeId);
  expect(created?.loginName).toBe(login);
  recordStep(
    'provision.readback',
    [await observation(readback, 'observed', ADMIN, employee.employeeId)],
    [assertion('identity_login_matches_created_account', login, created?.loginName ?? '')],
  );
}

async function runA02({ page, viewport, recordStep, trackActorPage }: JourneyRunContext) {
  const employee = employeeFixture('A02', viewport.id);
  await signInAsRole(page, ADMIN);
  const login = `as-${viewport.id}-a02-${randomUUID().slice(0, 8)}`;
  const initialTemporary = `Initial-${randomUUID()}!`;
  const initialPermanent = `First-${randomUUID()}!`;
  const resetTemporary = `Reset-${randomUUID()}!`;
  const created = await provision(page, employee, login, initialTemporary);
  recordStep(
    'reset.target-create',
    [await observation(created, 'committed', ADMIN, employee.employeeId)],
    [assertion('synthetic_target_identity_created', true, true)],
  );

  const targetContext = await isolatedActorPage(page, viewport, trackActorPage);
  const target = targetContext.page;
  await forceReloadedSession(target, RESET_TARGET, login, initialTemporary, employee.employeeId);
  const firstChange = await firstLoginChange(target, initialTemporary, initialPermanent);
  recordStep(
    'reset.initial-change',
    [await observation(firstChange, 'committed', RESET_TARGET, employee.employeeId)],
    [assertion('initial_temporary_credential_replaced', true, true)],
  );
  const activePreReset = await forceReloadedSession(
    target,
    RESET_TARGET,
    login,
    initialPermanent,
    employee.employeeId,
  );

  const reset = await resetCredential(page, employee, resetTemporary);
  recordStep(
    'reset.admin-reset',
    [await observation(reset, 'committed', ADMIN, employee.employeeId)],
    [assertion('reset_returns_success', 204, reset.status())],
  );

  const expired = await fetchSession(target, activePreReset.generation);
  expect(expired.status).toBe(401);
  recordStep(
    'reset.old-session',
    [
      await observation(
        expired.response,
        'rejected',
        RESET_TARGET,
        employee.employeeId,
        expired.errorCode,
      ),
    ],
    [assertion('pre-reset_session_is_revoked', 401, expired.status)],
  );

  await target.goto('/');
  await forceReloadedSession(target, RESET_TARGET, login, resetTemporary, employee.employeeId);
  const finalPassword = `Final-${randomUUID()}!`;
  const forcedChange = await firstLoginChange(target, resetTemporary, finalPassword);
  recordStep(
    'reset.forced-change',
    [await observation(forcedChange, 'committed', RESET_TARGET, employee.employeeId)],
    [assertion('reset_credential_requires_change', true, true)],
  );
  const finalLogin = await forceReloadedSession(
    target,
    RESET_TARGET,
    login,
    finalPassword,
    employee.employeeId,
  );
  const newSession = await fetchSession(target, finalLogin.generation);
  expect(newSession.status).toBe(200);
  recordStep(
    'reset.new-session',
    [await observation(newSession.response, 'observed', RESET_TARGET, employee.employeeId)],
    [
      assertion(
        'new_credential_opens_authenticated_session',
        true,
        finalLogin.employeeId === employee.employeeId,
      ),
    ],
  );
  await targetContext.context.close();
}

async function runA03({ page, viewport, recordStep, trackActorPage }: JourneyRunContext) {
  const employee = employeeFixture('A03', viewport.id);
  await signInAsRole(page, ADMIN);
  const login = `as-${viewport.id}-a03-${randomUUID().slice(0, 8)}`;
  const temporary = `Initial-${randomUUID()}!`;
  const initialPermanent = `First-${randomUUID()}!`;
  const changedPassword = `Changed-${randomUUID()}!`;
  const created = await provision(page, employee, login, temporary);
  recordStep(
    'change.target-create',
    [await observation(created, 'committed', ADMIN, employee.employeeId)],
    [assertion('synthetic_target_identity_created', true, true)],
  );

  const actorContext = await isolatedActorPage(page, viewport, trackActorPage);
  const actor = actorContext.page;
  await forceReloadedSession(actor, CHANGE_TARGET, login, temporary, employee.employeeId);
  const firstChange = await firstLoginChange(actor, temporary, initialPermanent);
  recordStep(
    'change.initial-change',
    [await observation(firstChange, 'committed', CHANGE_TARGET, employee.employeeId)],
    [assertion('initial_temporary_credential_replaced', true, true)],
  );
  const primaryLogin = await forceReloadedSession(
    actor,
    CHANGE_TARGET,
    login,
    initialPermanent,
    employee.employeeId,
  );

  const secondContext = await isolatedActorPage(page, viewport, trackActorPage);
  const secondSession = secondContext.page;
  const secondLogin = await signInWithCredentials(
    secondSession,
    CHANGE_TARGET,
    login,
    initialPermanent,
    employee.employeeId,
  );
  expect(primaryLogin.generation).not.toBe(secondLogin.generation);

  const menu = actor.getByTestId('kt-profile-menu');
  await menu.click();
  await actor.getByRole('button', { name: '修改密码', exact: true }).click();
  const drawer = actor.getByRole('dialog', { name: '修改密码' });
  const form = drawer.locator('form.password-change-form');
  await form.getByLabel('当前密码').fill('wrong-current-password');
  const wrongResponsePromise = responseFor(actor, '/api/v1/auth/credential', 'PUT');
  await form.getByLabel('新密码', { exact: true }).fill(changedPassword);
  await form.getByLabel('确认新密码', { exact: true }).fill(changedPassword);
  await form.getByRole('button', { name: '更新密码', exact: true }).click();
  const wrongResponse = await wrongResponsePromise;
  expect(wrongResponse.status()).toBe(403);
  await expect(form.getByText('当前密码不正确，请重新输入')).toBeVisible();
  const newPasswordPreserved =
    (await form.getByLabel('新密码', { exact: true }).inputValue()) === changedPassword;
  expect(newPasswordPreserved).toBe(true);
  recordStep(
    'change.reject-current',
    [await observation(wrongResponse, 'rejected', CHANGE_TARGET, employee.employeeId)],
    [
      assertion(
        'wrong_current_password_feedback_preserves_new_password',
        true,
        newPasswordPreserved,
      ),
    ],
  );

  await form.getByLabel('当前密码').fill(initialPermanent);
  const commitPromise = responseFor(actor, '/api/v1/auth/credential', 'PUT');
  await form.getByRole('button', { name: '更新密码', exact: true }).click();
  const changed = await commitPromise;
  expect(changed.status()).toBe(204);
  recordStep(
    'change.commit',
    [await observation(changed, 'committed', CHANGE_TARGET, employee.employeeId)],
    [assertion('successful_change_returns_no_content', 204, changed.status())],
  );

  const [oldPrimary, oldSecondary] = await Promise.all([
    fetchSession(actor, primaryLogin.generation),
    fetchSession(secondSession, secondLogin.generation),
  ]);
  expect([oldPrimary.status, oldSecondary.status]).toEqual([401, 401]);
  recordStep(
    'change.old-sessions',
    [
      await observation(
        oldPrimary.response,
        'rejected',
        CHANGE_TARGET,
        employee.employeeId,
        oldPrimary.errorCode,
      ),
      await observation(
        oldSecondary.response,
        'rejected',
        CHANGE_TARGET,
        employee.employeeId,
        oldSecondary.errorCode,
      ),
    ],
    [
      assertion(
        'both_independent_old_sessions_revoked',
        true,
        oldPrimary.status === 401 && oldSecondary.status === 401,
      ),
      assertion(
        'old_sessions_used_distinct_generations',
        true,
        primaryLogin.generation !== secondLogin.generation,
      ),
    ],
  );

  await actor.goto('/');
  const newLogin = await signInWithCredentials(
    actor,
    CHANGE_TARGET,
    login,
    changedPassword,
    employee.employeeId,
  );
  const active = await fetchSession(actor, newLogin.generation);
  expect(active.status).toBe(200);
  recordStep(
    'change.new-session',
    [await observation(active.response, 'observed', CHANGE_TARGET, employee.employeeId)],
    [
      assertion(
        'new_credential_opens_authenticated_session',
        true,
        newLogin.employeeId === employee.employeeId,
      ),
    ],
  );
  await Promise.all([actorContext.context.close(), secondContext.context.close()]);
}

async function runA04({ page, viewport, recordStep, trackActorPage }: JourneyRunContext) {
  const identity = await signInAsRole(page, READER);
  const { drawer, response: initial } = await openOwnProfile(page);
  const initialProfile = (await initial.json()) as {
    displayName: string | null;
    employeeNumber: string;
    version: number;
  };
  const unchangedEnterpriseIdentity = {
    displayName: initialProfile.displayName,
    employeeNumber: initialProfile.employeeNumber,
  };
  const preferred = `自助称呼-${randomUUID().slice(0, 8)}`;
  await drawer.getByTestId('kt-profile-preferred-name').fill(preferred);
  const saved = await saveProfile(drawer, page);
  expect(saved.status()).toBe(200);
  const savedBody = (await saved.json()) as { preferredName: string | null; version: number };
  expect(savedBody.preferredName).toBe(preferred);
  recordStep(
    'profile.save',
    [await observation(saved, 'committed', READER, identity.employeeId)],
    [assertion('preferred_name_saved', preferred, savedBody.preferredName ?? '')],
  );

  await page.reload();
  const { drawer: refreshedDrawer, response: refreshed } = await openOwnProfile(page);
  const refreshedProfile = (await refreshed.json()) as typeof initialProfile & {
    preferredName: string | null;
  };
  expect(refreshedProfile.preferredName).toBe(preferred);
  expect(refreshedProfile.displayName).toBe(unchangedEnterpriseIdentity.displayName);
  expect(refreshedProfile.employeeNumber).toBe(unchangedEnterpriseIdentity.employeeNumber);
  recordStep(
    'profile.reload',
    [await observation(refreshed, 'observed', READER, identity.employeeId)],
    [
      assertion(
        'profile_persisted_without_changing_enterprise_identity',
        true,
        refreshedProfile.preferredName === preferred &&
          refreshedProfile.displayName === unchangedEnterpriseIdentity.displayName &&
          refreshedProfile.employeeNumber === unchangedEnterpriseIdentity.employeeNumber,
      ),
    ],
  );

  await refreshedDrawer.getByTestId('kt-profile-clear').click();
  const cleared = await saveProfile(refreshedDrawer, page);
  expect(cleared.status()).toBe(200);
  const clearedBody = (await cleared.json()) as { preferredName: string | null };
  expect(clearedBody.preferredName).toBeNull();
  recordStep(
    'profile.clear',
    [await observation(cleared, 'committed', READER, identity.employeeId)],
    [assertion('clearing_name_restores_enterprise_name', null, clearedBody.preferredName)],
  );

  const browser = page.context().browser();
  if (!browser) throw new Error('browser context is required for an independent profile session');
  const secondContext = await browser.newContext({
    baseURL: requiredBaseURL(),
    viewport: { width: viewport.width, height: viewport.height },
  });
  const secondPage = await secondContext.newPage();
  trackActorPage(secondPage);
  await secondPage.setViewportSize({ width: viewport.width, height: viewport.height });
  const secondIdentity = await signInAsRole(secondPage, READER);
  const secondProfile = await openOwnProfile(secondPage);
  const secondVersion = ((await secondProfile.response.json()) as { version: number }).version;
  const concurrentName = `并发更新-${randomUUID().slice(0, 8)}`;
  await secondProfile.drawer.getByTestId('kt-profile-preferred-name').fill(concurrentName);
  const concurrentUpdate = await saveProfile(secondProfile.drawer, secondPage);
  expect(concurrentUpdate.status()).toBe(200);

  const staleDraft = `保留草稿-${randomUUID().slice(0, 8)}`;
  await refreshedDrawer.getByTestId('kt-profile-preferred-name').fill(staleDraft);
  const stale = await saveProfile(refreshedDrawer, page);
  expect(stale.status()).toBe(409);
  await expect(refreshedDrawer.getByTestId('kt-profile-preferred-name')).toHaveValue(staleDraft);
  await expect(refreshedDrawer.getByText(/个人资料已在别处更新/u)).toBeVisible();
  const ownSessionGeneration = identity.generation;
  expect(ownSessionGeneration).not.toBe(secondIdentity.generation);
  recordStep(
    'profile.stale-version',
    [
      await observation(concurrentUpdate, 'committed', READER, identity.employeeId),
      await observation(stale, 'rejected', READER, identity.employeeId),
    ],
    [
      assertion('stale_write_conflicts', 409, stale.status()),
      assertion(
        'stale_draft_is_preserved',
        staleDraft,
        await refreshedDrawer.getByTestId('kt-profile-preferred-name').inputValue(),
      ),
      assertion(
        'concurrent_writer_uses_an_independent_session',
        true,
        ownSessionGeneration !== secondIdentity.generation,
      ),
      assertion('version_before_concurrent_write_was_positive', true, secondVersion > 0),
    ],
  );
  await secondContext.close();
}

async function runA05({ page, viewport, recordStep }: JourneyRunContext) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  const actor = await signInAsRole(page, READER);
  const { response: profileRead } = await openOwnProfile(page);
  recordStep(
    'reader.self-profile',
    [await observation(profileRead, 'observed', READER, actor.employeeId)],
    [assertion('limited_reader_can_read_own_profile', 200, profileRead.status())],
  );

  await page.getByTestId('kt-profile-close').click();
  await page.goto('/');
  await expect(page.getByRole('link', { name: '身份与授权', exact: true })).toHaveCount(0);
  const deniedPromise = responseFor(page, '/api/v1/user-access-profiles', 'GET');
  const deniedStatus = await page.evaluate(async (generation) => {
    const response = await fetch('/api/v1/user-access-profiles', {
      credentials: 'include',
      headers: { 'x-kingturf-session-generation': generation },
    });
    return response.status;
  }, actor.generation);
  const denied = await deniedPromise;
  expect(deniedStatus).toBe(403);
  expect(denied.status()).toBe(403);
  recordStep(
    'reader.admin-directory-denied',
    [await observation(denied, 'rejected', READER, actor.employeeId)],
    [assertion('limited_role_cannot_read_identity_directory', 403, denied.status())],
  );

  await page.goto('/');
  const menu = page.getByTestId('kt-profile-menu');
  const menuDetails = page.locator('details.profile-menu');
  await menu.focus();
  await page.keyboard.press('Enter');
  await expect(menuDetails).toHaveAttribute('open', '');
  await page.keyboard.press('Tab');
  const personalProfile = page.getByRole('button', { name: '个人资料', exact: true });
  const profileButtonFocused = await personalProfile.evaluate(
    (element) => element === document.activeElement,
  );
  expect(profileButtonFocused).toBe(true);
  const profileReadPromise = responseFor(page, '/api/v1/me/profile', 'GET');
  await page.keyboard.press('Enter');
  const ownProfile = page.getByTestId('kt-profile-self-service');
  await expect(ownProfile).toBeVisible();
  await profileReadPromise;
  await ownProfile.getByTestId('kt-profile-close').click();
  await menu.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const passwordButton = page.getByRole('button', { name: '修改密码', exact: true });
  const passwordButtonFocused = await passwordButton.evaluate(
    (element) => element === document.activeElement,
  );
  expect(passwordButtonFocused).toBe(true);
  await page.keyboard.press('Enter');
  const passwordDrawer = page.getByRole('dialog', { name: '修改密码' });
  const current = passwordDrawer.getByLabel('当前密码');
  const newPassword = passwordDrawer.getByLabel('新密码', { exact: true });
  await expect(current).toHaveAttribute('autocomplete', 'current-password');
  await expect(newPassword).toHaveAttribute('autocomplete', 'new-password');
  const autocompleteValid =
    (await current.getAttribute('autocomplete')) === 'current-password' &&
    (await newPassword.getAttribute('autocomplete')) === 'new-password';
  await current.focus();
  const currentHasFocus = await current.evaluate((element) => element === document.activeElement);
  expect(currentHasFocus).toBe(true);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const pasted = `Paste-${randomUUID()}!`;
  await page.evaluate(async (value) => navigator.clipboard.writeText(value), pasted);
  await page.keyboard.press('Control+V');
  const pasteSucceeded = (await current.inputValue()) === pasted;
  expect(pasteSucceeded).toBe(true);
  recordStep(
    'reader.keyboard-paste',
    [],
    [
      assertion(
        'menu_keyboard_navigation_reaches_self_service',
        true,
        profileButtonFocused && passwordButtonFocused,
      ),
      assertion('password_manager_autocomplete_semantics', true, autocompleteValid),
      assertion('password_paste_is_supported', true, pasteSucceeded),
      assertion('password_field_receives_focus', true, currentHasFocus),
    ],
  );
}

testJourneyAcrossViewports('account-self-service', 'A01', runA01);
testJourneyAcrossViewports('account-self-service', 'A02', runA02);
testJourneyAcrossViewports('account-self-service', 'A03', runA03);
testJourneyAcrossViewports('account-self-service', 'A04', runA04);
testJourneyAcrossViewports('account-self-service', 'A05', runA05);
