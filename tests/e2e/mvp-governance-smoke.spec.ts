import { expect } from '@playwright/test';
import {
  signInAsRole,
  testJourneyAcrossViewports,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyViewport,
} from './journey-driver';

function fixtureEmployeeNumber(viewport: JourneyViewport): string {
  return viewport.id === 'desktop' ? 'GOV-101' : 'GOV-102';
}

function correlation(response: { headers(): Record<string, string> }) {
  const value = response.headers()['x-correlation-id'];
  expect(value, 'API response should return its correlation ID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  if (!value) throw new Error('API response omitted its correlation ID');
  return value;
}

function observation(
  outcome: EvidenceObservation['outcome'],
  actorRole: string,
  objectId: string,
  requestId: string,
  statusCode: number,
): EvidenceObservation {
  return { outcome, actorRole, objectId, requestId, statusCode };
}

function assertion(
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion {
  return { name, expected, actual };
}

testJourneyAcrossViewports(
  'm0-governance-smoke',
  'M0-GOV-PEOPLE',
  async ({ page, viewport, recordStep }) => {
    const baseUrl = new URL(process.env.KINGTURF_BASE_URL ?? '');
    expect(['127.0.0.1', 'web']).toContain(baseUrl.hostname);

    const employeeNumber = fixtureEmployeeNumber(viewport);

    await signInAsRole(page, 'KT_TEST_ADMIN');
    await page.goto('/#/governance/organization');
    const organization = page.getByTestId('kt-org-page');
    const employeeSearch = organization.getByRole('searchbox', { name: '员工查询' });
    await employeeSearch.fill(employeeNumber);
    await expect(employeeSearch).toHaveValue(employeeNumber);
    const searchResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/employees' &&
        new URL(response.url()).searchParams.get('q') === employeeNumber &&
        response.ok()
      );
    });
    await organization.getByRole('button', { name: '查询', exact: true }).click();
    const searchResponse = await searchResponsePromise;
    const pageData = (await searchResponse.json()) as {
      items: { id: string; employeeNumber: string; displayName: string }[];
    };
    const employee = pageData.items.find((row) => row.employeeNumber === employeeNumber);
    expect(
      employee,
      `the isolated governance fixture should contain ${employeeNumber}`,
    ).toBeTruthy();
    expect(pageData.items).toHaveLength(1);
    const employeeId = employee?.id ?? '';
    recordStep(
      'employee.search',
      [observation('observed', 'KT_TEST_ADMIN', employeeId, correlation(searchResponse), 200)],
      [assertion('employee_count', 1, pageData.items.length)],
    );

    const updatedName = `M0-${viewport.id}-handoff`;
    const updateResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.method() === 'PATCH' &&
        new URL(response.url()).pathname === `/api/v1/employees/${employeeId}`
      );
    });
    await organization.getByRole('button', { name: '编辑员工' }).click();
    const employeeEditor = page.getByRole('dialog');
    await employeeEditor.getByLabel('显示名称').fill(updatedName);
    await employeeEditor.getByRole('button', { name: '保存员工变更' }).click();
    const updateResponse = await updateResponsePromise;
    expect(updateResponse.status()).toBe(200);
    const updated = (await updateResponse.json()) as { id: string; version: number };
    expect(updated.id).toBe(employeeId);
    expect(updated.version).toBeGreaterThan(0);
    recordStep(
      'employee.update',
      [
        observation(
          'committed',
          'KT_TEST_ADMIN',
          updated.id,
          correlation(updateResponse),
          updateResponse.status(),
        ),
      ],
      [
        assertion('employee_id_matches', employeeId, updated.id),
        assertion('response_version_is_positive', true, updated.version > 0),
      ],
    );

    await page.locator('summary.profile-chip').click();
    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByPlaceholder('账号')).toBeVisible();
    const reviewerSession = await signInAsRole(page, 'KT_EMPLOYEE_READER');
    await page.goto('/#/governance/organization');
    const reviewerOrganization = page.getByTestId('kt-org-page');
    const reviewerSearch = reviewerOrganization.getByRole('searchbox', { name: '员工查询' });
    await reviewerSearch.fill(employeeNumber);
    await expect(reviewerSearch).toHaveValue(employeeNumber);
    const reviewerResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/employees' &&
        new URL(response.url()).searchParams.get('q') === employeeNumber &&
        response.ok()
      );
    });
    await reviewerSearch.press('Enter');
    const reviewerResponse = await reviewerResponsePromise;
    const reviewerData = (await reviewerResponse.json()) as {
      items: { id: string; employeeNumber: string; displayName: string }[];
    };
    const visibleEmployee = reviewerData.items.find((row) => row.id === employeeId);
    expect(visibleEmployee?.id).toBe(employeeId);
    const visibleEmployeeRow = reviewerOrganization
      .getByRole('row')
      .filter({ hasText: employeeNumber });
    await expect(visibleEmployeeRow).toContainText(updatedName);
    recordStep(
      'reviewer.find-updated-employee',
      [
        observation(
          'observed',
          'KT_EMPLOYEE_READER',
          employeeId,
          correlation(reviewerResponse),
          reviewerResponse.status(),
        ),
      ],
      [
        assertion('updated_employee_id_visible', employeeId, visibleEmployee?.id ?? null),
        assertion('updated_name_visible', true, true),
      ],
    );

    await expect(reviewerOrganization.getByRole('button', { name: '编辑员工' })).toHaveCount(0);
    const deniedUpdate = await page.evaluate(
      async ({ id, displayName, version, generation, csrfToken }) => {
        const response = await fetch(`/api/v1/employees/${id}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            'x-kingturf-session-generation': generation,
            'x-kingturf-csrf': csrfToken,
            'x-correlation-id': crypto.randomUUID(),
          },
          body: JSON.stringify({ displayName, version }),
        });
        const body = (await response.json()) as { error?: { code?: string } };
        return {
          statusCode: response.status,
          requestId: response.headers.get('x-correlation-id'),
          errorCode: body.error?.code,
        };
      },
      {
        id: employeeId,
        displayName: updatedName,
        version: updated.version,
        generation: reviewerSession.generation,
        csrfToken: reviewerSession.csrfToken,
      },
    );
    expect(deniedUpdate.statusCode).toBe(403);
    expect(deniedUpdate.errorCode).toBe('forbidden');
    expect(deniedUpdate.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    recordStep(
      'reviewer.cannot-edit',
      [
        {
          ...observation(
            'rejected',
            'KT_EMPLOYEE_READER',
            employeeId,
            deniedUpdate.requestId ?? '',
            deniedUpdate.statusCode,
          ),
          errorCode: 'FORBIDDEN',
        },
      ],
      [
        assertion('edit_action_hidden', true, true),
        assertion('update_api_forbidden', true, deniedUpdate.statusCode === 403),
      ],
    );
  },
);
