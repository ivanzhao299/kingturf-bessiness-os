import type { Page } from '@playwright/test';

type ApiResult = { status: number; body: Record<string, unknown> };

export async function pilotApi(
  page: Page,
  path: string,
  payload?: Record<string, unknown>,
  method: 'POST' | 'PUT' = 'POST',
) {
  return page.evaluate(
    async ({ path, payload, method }) => {
      const init: RequestInit = {};
      if (payload !== undefined) {
        const session = await fetch('/api/v1/auth/session', {
          headers: { 'x-kingturf-session-intent': 'restore' },
        });
        const data = (await session.json()) as { csrfToken?: string; generation?: string };
        if (!session.ok || !data.csrfToken || !data.generation) throw new Error('无法恢复测试会话');
        init.method = method;
        init.headers = {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
          'x-kingturf-csrf': data.csrfToken,
          'x-kingturf-session-generation': data.generation,
        };
        init.body = JSON.stringify(payload);
      }
      const response = await fetch('/api/v1/' + path, init);
      const body = (await response.json()) as ApiResult['body'];
      return { status: response.status, body };
    },
    { path, payload, method },
  );
}

export async function configureFieldQuotePilot(page: Page, employees?: readonly string[]) {
  const current = await pilotApi(page, 'auth/session');
  const employeeId = current.body.employeeId;
  if (current.status !== 200 || typeof employeeId !== 'string')
    throw new Error('无法确认试点配置账号');
  const key = 'commercial.fieldQuotePilotEmployees';
  const draft = await pilotApi(
    page,
    'tenant-settings',
    {
      key,
      value: (employees ?? [employeeId]).join(','),
    },
    'PUT',
  );
  if (draft.status !== 201) throw new Error('无法保存试点名单');
  const published = await pilotApi(page, 'tenant-settings/publish', {
    key,
    expectedVersion: draft.body.version,
  });
  if (published.status !== 200) throw new Error('无法发布试点名单');
}

export async function createApprovalPilotPolicy(page: Page, code: string) {
  const result = await pilotApi(page, 'sales-policies', {
    code,
    name: '合成试点审批政策',
    publish: true,
    rules: [
      {
        when: {
          op: 'lt',
          left: { op: 'input', path: 'marginBasisPoints' },
          right: { op: 'literal', value: 2200 },
        },
        effect: { passed: false, minimumMarginBasisPoints: 2200 },
        reason: '毛利率低于 22% 红线',
      },
      {
        when: { op: 'literal', value: true },
        effect: { approvalRequired: true },
        reason: '合成样单验证正式审批',
      },
    ],
  });
  if (result.status !== 201) throw new Error('合成审批政策创建失败');
  return code;
}
