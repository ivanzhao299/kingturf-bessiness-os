import { randomUUID } from 'node:crypto';
import { expect, type Browser, type Page } from '@playwright/test';
import { pilotApi } from './quote-pilot';

type Account = { login: string; password: string };
export type FieldRole =
  | 'engineer'
  | 'cost'
  | 'policy'
  | 'editor'
  | 'outside'
  | 'approval'
  | 'issuer'
  | 'credit'
  | 'contract'
  | 'order';
const permitted = ['engineer', 'cost', 'policy', 'editor', 'approval', 'issuer'];
const roles = () =>
  JSON.parse(process.env.MVP_JOURNEY_ROLE_CREDENTIALS ?? '{}') as Record<string, Account>;
export const hasFieldPilotRoles = () => Object.hasOwn(roles(), 'FIELD_editor');

export function fieldPilotEmployeeIds(): string[] {
  const data = JSON.parse(process.env.MVP_JOURNEY_ACTOR_EMPLOYEES ?? '{}') as Record<
    string,
    string
  >;
  return permitted.map((role) => {
    const employee = data['FIELD_' + role];
    if (!employee) throw new Error('Missing field pilot employee ' + role);
    return employee;
  });
}

export async function fieldPilotPage(browser: Browser, role: FieldRole, width: number) {
  const account = roles()['FIELD_' + role];
  const baseURL = new URL(process.env.KINGTURF_BASE_URL ?? '');
  if (!account || !process.env.E2E_LOCAL_RESULTS || baseURL.hostname !== '127.0.0.1')
    throw new Error('Missing isolated field pilot account ' + role);
  const context = await browser.newContext({
    baseURL: baseURL.origin,
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(account.login);
  await page.getByPlaceholder('密码').fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
  return page;
}

type QuotePins = {
  customerId: unknown;
  opportunityId: unknown;
  quoteRevisionId: string;
  quoteSnapshotId: unknown;
};
export type FieldPilotDownstreamPages = {
  credit: Page;
  contract: Page;
  order: Page;
  editor: Page;
  approver: Page;
  issuer: Page;
};

async function approvedQuoteDocument(pages: FieldPilotDownstreamPages, pins: QuotePins) {
  const document = await pilotApi(pages.editor, 'business-documents', {
    templateKey: '01-quote-pilot',
    title: '试点合成报价文件',
    route: 'quotes',
    subjectType: 'quote-revision',
    subjectId: pins.quoteRevisionId,
    customerId: pins.customerId,
    content: { reference: '只用于一次性测试环境' },
  });
  expect(document.status, JSON.stringify(document.body)).toBe(201);
  const root = 'business-documents/' + String(document.body.id);
  const review = { expectedVersion: 1, reason: '合成业务验收' };
  expect((await pilotApi(pages.editor, root + '/submit', review)).status).toBe(201);
  expect((await pilotApi(pages.approver, root + '/approve', review)).status).toBe(201);
  return root;
}

const sendInput = {
  expectedVersion: 1,
  channel: 'EMAIL',
  recipientName: '合成客户',
  recipientAddress: 'pilottest@example.test',
  subject: '试点测试',
  message: '一次性测试栈',
};
export async function expectFieldQuoteStops(
  pages: FieldPilotDownstreamPages,
  quote: Record<string, unknown>,
  revision: string,
) {
  const pins = {
    customerId: quote.customerId,
    opportunityId: quote.opportunityId,
    quoteRevisionId: revision,
    quoteSnapshotId: quote.issuedSnapshotId,
  };
  expect(pins.quoteSnapshotId).toMatch(/^[a-f0-9-]+$/u);
  const credit = await pilotApi(pages.credit, 'credit-decisions', {
    customerId: pins.customerId,
    quoteRevisionId: revision,
    quoteSnapshotId: pins.quoteSnapshotId,
    creditLimitId: randomUUID(),
    validUntil: '2099-06-30T00:00:00.000Z',
  });
  const contract = await pilotApi(pages.contract, 'contracts', {
    ...pins,
    contractNumber: 'CP-' + randomUUID().slice(0, 8),
    content: {},
    paymentPlanStages: [
      {
        stageCode: 'FULL',
        dueEvent: 'ORDER_RELEASE',
        cumulativeKind: 'RATIO',
        cumulativeRatio: '1',
      },
    ],
  });
  const order = await pilotApi(pages.order, 'sales-orders', {
    ...pins,
    orderNumber: 'QP-NO-' + randomUUID().slice(0, 8),
    creditDecisionId: randomUUID(),
    contractRevisionId: randomUUID(),
    signatureEvidenceId: randomUUID(),
    currency: 'CNY',
    total: '15294.05',
    lines: [
      { description: '拒绝汇总转单', quantity: '1', unitPrice: '15294.05', total: '15294.05' },
    ],
  });
  const document = await approvedQuoteDocument(pages, pins);
  const send = await pilotApi(pages.issuer, document + '/send', sendInput);
  for (const [action, result] of Object.entries({ credit, contract, order, send })) {
    expect(result.status, action).toBe(409);
    expect(JSON.stringify(result.body), action).toContain('场地试点报价仅开放至签发');
  }
}

export async function expectStandardDocumentStillQueues(
  admin: Page,
  pages: FieldPilotDownstreamPages,
) {
  const settings = await pilotApi(
    admin,
    'document-connectors/EMAIL',
    {
      provider: 'SMTP',
      displayName: '合成队列夹具',
      senderIdentity: 'test@example.test',
      secretReference: 'KINGTURF_CONNECTOR_PILOT_TEST',
      status: 'READY',
      expectedVersion: 0,
    },
    'PUT',
  );
  expect(settings.status, JSON.stringify(settings.body)).toBe(200);
  const list = await pilotApi(pages.editor, 'quotes');
  const seed = (list.body.items as Record<string, unknown>[]).find(
    (entry) => entry.quoteNumber === 'Q-KT-P1-DEMO' && entry.status === 'ISSUED',
  );
  expect(seed?.id).toMatch(/^[a-f0-9-]+$/u);
  const standard = await pilotApi(pages.editor, 'quotes/' + String(seed?.id));
  expect(standard.status).toBe(200);
  const document = await approvedQuoteDocument(pages, {
    customerId: standard.body.customerId,
    opportunityId: standard.body.opportunityId,
    quoteRevisionId: String(seed?.id),
    quoteSnapshotId: standard.body.issuedSnapshotId,
  });
  expect((await pilotApi(pages.issuer, document + '/send', sendInput)).status).toBe(202);
}
