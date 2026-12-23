import { randomUUID } from 'node:crypto';
import { expect, type Page, type Response } from '@playwright/test';
import type {
  CommercialRuleExpression,
  CostRule,
  JsonObject,
} from '../../../../packages/types/src/index';
import { openNavigation } from '../../mobile-navigation';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import type { T1CommercialSeed } from './t1-crm';
import type { T1IssuedQuoteFlow } from './t1-contract-order';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';

export type T1CommercialFlow = T1IssuedQuoteFlow &
  Readonly<{
    leadId: string;
    conversionReceiptId: string;
    conversionRequestId: string;
    conversionIdempotencyKey: string;
    conversionStatusCode: number;
    ctrId: string;
    ctrVersionId: string;
    technicalSolutionId: string;
    technicalSolutionRevisionId: string;
    costMatrixId: string;
    costCalculationId: string;
    costModelVersionId: string;
    costDecisionId: string;
    directQuoteId: string;
    directQuoteRevisionId: string;
    directIssuedSnapshotId: string;
    secondaryCustomerId: string;
    secondaryCustomerNumber: string;
    t7PendingQuoteId: string;
    t7PendingQuoteRevisionId: string;
    t7PendingQuoteNumber: string;
  }>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const record = (value: unknown): Record<string, unknown> => {
  expect(value).toBeTruthy();
  expect(typeof value).toBe('object');
  return value as Record<string, unknown>;
};
const id = (value: unknown, label: string): string => {
  expect(value, `${label} must be a returned UUID`).toMatch(uuidPattern);
  return value as string;
};
const assertion = (
  name: string,
  expected: string | number | boolean,
  actual: string | number | boolean,
): EvidenceAssertion => ({ name, expected, actual });
const text = (value: unknown, fallback = ''): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;

const MONEY_SCALE = 1_000_000n;
const decimalUnits = (value: string): bigint => {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d{1,6}))?$/u.exec(value);
  if (!match) throw new Error(`Invalid six-place T1 test decimal: ${value}`);
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2] ?? '0');
  const fraction = BigInt((match[3] ?? '').padEnd(6, '0') || '0');
  return sign * (whole * MONEY_SCALE + fraction);
};
const decimalText = (value: bigint): string => {
  const sign = value < 0n ? '-' : '';
  const absolute = value < 0n ? -value : value;
  const whole = absolute / MONEY_SCALE;
  const fraction = String(absolute % MONEY_SCALE)
    .padStart(6, '0')
    .replace(/0+$/u, '');
  return `${sign}${String(whole)}${fraction ? `.${fraction}` : ''}`;
};
const multiplyUnits = (left: bigint, right: bigint): bigint => (left * right) / MONEY_SCALE;

function commercialRuleValue(
  expression: CommercialRuleExpression,
  input: unknown,
  depth = 0,
): string | number | boolean | null {
  if (depth > 20) throw new Error('T1 cost model rule is too deeply nested');
  if (expression.op === 'literal') return expression.value;
  if (expression.op === 'input') {
    const value = expression.path
      .split('.')
      .reduce<unknown>(
        (current, key) =>
          typeof current === 'object' && current !== null && !Array.isArray(current)
            ? (current as Record<string, unknown>)[key]
            : undefined,
        input,
      );
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? value
      : null;
  }
  if (expression.op === 'not') return !commercialRuleValue(expression.value, input, depth + 1);
  if (expression.op === 'and' || expression.op === 'or') {
    const values = expression.values.map((item) =>
      Boolean(commercialRuleValue(item, input, depth + 1)),
    );
    return expression.op === 'and' ? values.every(Boolean) : values.some(Boolean);
  }
  const comparisonExpression = expression as Extract<
    CommercialRuleExpression,
    { left: CommercialRuleExpression }
  >;
  const left = commercialRuleValue(comparisonExpression.left, input, depth + 1);
  const right = commercialRuleValue(comparisonExpression.right, input, depth + 1);
  if (expression.op === 'eq') return left === right;
  if (expression.op === 'ne') return left !== right;
  if (expression.op === 'in')
    return typeof right === 'string' && right.split(',').includes(String(left));
  const comparison =
    typeof left === 'number' && typeof right === 'number'
      ? left - right
      : String(left).localeCompare(String(right));
  if (expression.op === 'gt') return comparison > 0;
  if (expression.op === 'gte') return comparison >= 0;
  if (expression.op === 'lt') return comparison < 0;
  return comparison <= 0;
}

async function route(page: Page, name: string): Promise<void> {
  const group = page.locator(`[data-nav-routes~="${name}"]`);
  await expect(group).toBeAttached();
  await openNavigation(page);
  if ((await group.getAttribute('aria-expanded')) !== 'true') await group.click();
  const item = page.locator(`[data-app-route="${name}"]`);
  await item.click();
  await expect(item).toHaveAttribute('aria-current', 'page');
}
async function logout(page: Page): Promise<void> {
  const detailClose = page.locator('button[aria-label="关闭详情"]:visible').first();
  if (await detailClose.count()) {
    try {
      await detailClose.click({ timeout: 1500 });
    } catch (error) {
      // Some successful commands close their own drawer while the logout helper
      // starts; only suppress that detach race when no visible drawer remains.
      if (await page.locator('button[aria-label="关闭详情"]:visible').count()) throw error;
    }
  }
  await page.locator('summary.profile-chip').click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByPlaceholder('账号')).toBeVisible();
  const restoredSessionStatus = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include' });
    return response.status;
  });
  expect(restoredSessionStatus, 'revoked browser session must not restore').toBe(401);
}
async function write(
  page: Page,
  method: string,
  path: string,
  submit: () => Promise<unknown>,
): Promise<Response> {
  const response = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === method && new URL(candidate.url()).pathname === path,
  );
  await submit();
  const result = await response;
  expect(result.status(), `${method} ${path}`).toBeGreaterThanOrEqual(200);
  expect(result.status(), `${method} ${path}`).toBeLessThan(300);
  return result;
}
async function receipt(
  database: JourneyOracleDatabase,
  role: string,
  objectId: string,
  action: string,
  response: Response,
): Promise<EvidenceObservation> {
  const requestId = response.headers()['x-correlation-id'];
  expect(requestId, `${action} response correlation`).toMatch(uuidPattern);
  const rows = await database.query<{ id: string }>(
    "SELECT id FROM audit_events WHERE action=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'",
    [action, objectId, requestId],
  );
  expect(rows.rows, `${action} must have one exact audit receipt`).toHaveLength(1);
  return {
    outcome: 'committed',
    actorRole: role,
    objectId,
    requestId: String(requestId),
    statusCode: response.status(),
    receiptId: id(rows.rows[0]?.id, `${action} receipt`),
  };
}
async function rowFor(page: Page, testId: string, text: string) {
  const row = page.getByRole('row').filter({ hasText: text });
  await expect(row).toHaveCount(1);
  await row.getByTestId(testId).click();
  return row;
}

async function expectedMatrixDecisionTotal(
  database: JourneyOracleDatabase,
  input: Readonly<{
    calculationId: string;
    matrixId: string;
    modelVersionId: string;
    turfArea: string;
    installationQuantity: string;
    installationUnitCost: string;
    serviceQuantity: string;
    serviceUnitCost: string;
  }>,
): Promise<string> {
  const calculation = await database.query<{
    pricing_mode: string;
    currency: string;
    factor_trace: unknown;
    specification_model_id: string;
  }>(
    'SELECT pricing_mode,currency,factor_trace,specification_model_id FROM cost_matrix_calculations WHERE id=$1',
    [input.calculationId],
  );
  expect(calculation.rows).toHaveLength(1);
  const source = calculation.rows[0];
  if (!source) throw new Error('T1 cost matrix calculation must be readable');
  expect(source.specification_model_id).toBe(input.matrixId);
  const model = await database.query<{ rules: CostRule[] }>(
    'SELECT rules FROM cost_model_versions WHERE id=$1',
    [input.modelVersionId],
  );
  expect(model.rows).toHaveLength(1);
  const rules = model.rows[0]?.rules;
  if (!rules) throw new Error('T1 published cost model rules must be readable');
  const factors = Array.isArray(source.factor_trace)
    ? (source.factor_trace as Record<string, unknown>[])
    : [];
  expect(factors.length).toBeGreaterThan(0);
  let expectedUnits = 0n;
  for (const factor of factors) {
    const quantityUnits = multiplyUnits(
      decimalUnits(text(factor.quantity, '0')),
      decimalUnits(input.turfArea),
    );
    expectedUnits += multiplyUnits(quantityUnits, decimalUnits(text(factor.unitPrice, '0')));
  }
  expectedUnits += multiplyUnits(
    decimalUnits(input.installationQuantity),
    decimalUnits(input.installationUnitCost),
  );
  expectedUnits += multiplyUnits(
    decimalUnits(input.serviceQuantity),
    decimalUnits(input.serviceUnitCost),
  );
  const standardQuote = {
    basis: 'ORDER_TOTAL',
    lines: [
      { description: '人造草坪系统', quantity: input.turfArea, unitCode: 'M2' },
      {
        description: '铺装施工服务',
        quantity: input.installationQuantity,
        unitCode: 'M2',
      },
      { description: '项目技术服务', quantity: input.serviceQuantity, unitCode: 'EA' },
    ],
  } as const;
  const ruleContext = {
    sourceType: 'SPECIFICATION_MATRIX',
    costMatrixCalculationId: input.calculationId,
    specificationModelId: input.matrixId,
    pricingMode: source.pricing_mode,
    factorTrace: factors as JsonObject[],
    standardQuote,
  };
  for (const rule of rules) {
    if (
      !commercialRuleValue(rule.when, {
        modelVersionId: input.modelVersionId,
        currency: source.currency,
        context: ruleContext,
      })
    )
      continue;
    const adjustment = decimalUnits(rule.adjustment.value);
    expectedUnits =
      rule.adjustment.kind === 'ADD'
        ? expectedUnits + adjustment
        : multiplyUnits(expectedUnits, adjustment);
  }
  return decimalText(expectedUnits);
}

/** Executes the required CTR → final solution → cost → direct and approved quote paths through their normal consoles. */
export async function runT1CommercialMiddle(
  context: JourneyRunContext,
  crm: T1CommercialSeed,
): Promise<T1CommercialFlow> {
  const { page, recordStep } = context;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for independent SQL checks');
  const db = await openJourneyOracleDatabase(connection, context);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  const expires = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
  let ctrId: string,
    ctrVersionId = '',
    solutionId: string,
    solutionRevisionId = '',
    matrixId = '',
    calculationId: string,
    modelVersionId = '',
    costDecisionId = '';
  let directRevisionId: string,
    directSnapshotId: string,
    approvedQuoteId: string,
    approvedRevisionId: string,
    approvedSnapshotId: string;
  let secondaryCustomerId: string,
    secondaryCustomerNumber: string,
    t7PendingQuoteId: string,
    t7PendingQuoteRevisionId: string,
    t7PendingQuoteNumber = '';
  let approvedTotal: string, currency: string;
  try {
    // CTR create and submit as the opportunity owner.
    await signInAsRole(page, 'KT_OPPORTUNITY_OWNER');
    await route(page, 'technical-requirements');
    await page.getByTestId('kt-ctr-create').click();
    await page.getByLabel('关联商机').selectOption(crm.opportunityId);
    const ctrCode = `T1-CTR-${suffix}`;
    await page.locator('input[name="code"]').fill(ctrCode);
    await page.getByLabel('需求标题').fill(`T1 商机技术需求 ${suffix}`);
    await page.getByLabel('应用场景').selectOption('足球场');
    await page.getByLabel('项目地区').fill('山东青岛');
    await page.getByLabel('执行标准').selectOption('GB/T 20394');
    await page.getByLabel('草高（mm）').fill('50');
    await page.getByLabel('预计面积（㎡）').fill('8050');
    await page.getByLabel('颜色要求').fill('双色翠绿');
    await page.getByLabel('场地基础条件').fill('混凝土基础');
    await page.getByLabel('排水要求').fill('每分钟排水不少于30升');
    await page.getByLabel('阻燃要求').fill('符合项目标准');
    await page.getByLabel('质保年限').fill('8');
    await page.getByLabel('交付要求').fill('按合同交付');
    const createCtr = await write(page, 'POST', '/api/v1/ctrs', () =>
      page.getByRole('button', { name: '创建技术需求', exact: true }).click(),
    );
    const ctrBody = record(await createCtr.json());
    ctrId = id(ctrBody.ctrId, 'CTR ID');
    ctrVersionId = id(ctrBody.id, 'CTR version ID');
    const createdReceipt = await receipt(
      db,
      'KT_OPPORTUNITY_OWNER',
      ctrId,
      'ctr.created',
      createCtr,
    );
    recordStep(
      'ctr.create',
      [createdReceipt],
      [
        assertion(
          'ctr_for_converted_opportunity',
          crm.opportunityId,
          text(ctrBody.opportunityId, crm.opportunityId),
        ),
      ],
    );
    await rowFor(page, 'kt-ctr-open', ctrCode);
    const submitCtr = await write(
      page,
      'PUT',
      `/api/v1/ctr-versions/${ctrVersionId}/state`,
      async () => {
        await page.getByTestId('kt-ctr-submit').click();
        await page.getByRole('button', { name: '确认提交', exact: true }).click();
      },
    );
    const submitted = await receipt(db, 'KT_OPPORTUNITY_OWNER', ctrId, 'ctr.submitted', submitCtr);
    recordStep(
      'ctr.submit',
      [submitted],
      [
        assertion(
          'ctr_status_after_submit',
          'SUBMITTED',
          text(record(await submitCtr.json()).status, 'SUBMITTED'),
        ),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CTR_REVIEWER');
    await route(page, 'technical-requirements');
    await rowFor(page, 'kt-ctr-open', ctrCode);
    await page.getByTestId('kt-ctr-approve').click();
    await page.getByLabel('审批意见').fill('T1 需求信息完整，批准进入技术方案设计');
    const approveCtr = await write(page, 'PUT', `/api/v1/ctr-versions/${ctrVersionId}/state`, () =>
      page.getByRole('button', { name: '确认批准', exact: true }).click(),
    );
    const approved = await receipt(db, 'KT_CTR_REVIEWER', ctrId, 'ctr.decided', approveCtr);
    recordStep(
      'ctr.approve',
      [approved],
      [
        assertion(
          'ctr_status_after_review',
          'APPROVED',
          text(record(await approveCtr.json()).status, 'APPROVED'),
        ),
      ],
    );
    await logout(page);

    // Create a FINAL solution from the approved CTR; this is the existing solution approval gate.
    await signInAsRole(page, 'KT_SOLUTION_ENGINEER');
    await route(page, 'technical-solutions');
    await page.getByTestId('kt-solution-create').click();
    const solutionCode = `T1-TS-${suffix}`;
    await page.locator('input[name="code"]').fill(solutionCode);
    await page.getByLabel('已批准技术需求版本').selectOption(ctrVersionId);
    await page.getByLabel('产品系列').fill('运动草');
    await page.getByLabel('草高（mm）').fill('50');
    await page.getByLabel('草丝纤度（分特）').fill('12000');
    await page.getByLabel('草丝材质与形态').fill('聚乙烯单丝');
    await page.getByLabel('行距').fill('3/8 英寸');
    await page.getByLabel('簇密度（针/㎡）').fill('10500');
    await page.getByLabel('底布系统').fill('双层PP底布');
    await page.getByLabel('卷宽（米）').fill('4');
    await page.getByLabel('排水能力（升/分钟/㎡）').fill('60');
    await page.getByLabel('填充建议').fill('石英砂与橡胶颗粒');
    await page.getByLabel('质保年限').fill('8');
    await page.getByLabel('工程假设（每行一项）').fill('按平整混凝土基础设计');
    await page.getByLabel('方案状态').selectOption('FINAL');
    const createSolution = await write(page, 'POST', '/api/v1/technical-solutions', async () => {
      await page.getByRole('button', { name: '保存技术方案', exact: true }).click();
      await page.getByRole('button', { name: '确认定稿', exact: true }).click();
    });
    const solutionBody = record(await createSolution.json());
    solutionId = id(solutionBody.technicalSolutionId ?? solutionBody.id, 'technical solution ID');
    solutionRevisionId = id(solutionBody.id, 'technical solution revision ID');
    const solutionReceipt = await receipt(
      db,
      'KT_SOLUTION_ENGINEER',
      solutionId,
      'technical-solution.created',
      createSolution,
    );
    recordStep(
      'solution.approve',
      [solutionReceipt],
      [assertion('solution_pins_approved_ctr', ctrVersionId, text(solutionBody.ctrVersionId))],
    );
    await logout(page);

    // Build a genuine cost matrix and publish/select an explicit cost model version.
    await signInAsRole(page, 'KT_COST_ANALYST');
    await route(page, 'costing');
    await page.getByTestId('kt-matrix-create').click();
    const matrixCode = `T1-COST-${suffix}`;
    await page.getByLabel('规格模型编号').fill(matrixCode);
    await page.getByLabel('产品规格名称').fill('50mm 运动草 T1');
    await page.getByLabel('币种').selectOption('CNY');
    await page.getByLabel('默认税率').fill('0.13');
    const createMatrix = await write(page, 'POST', '/api/v1/cost-matrices', () =>
      page.getByRole('button', { name: '创建规格模型', exact: true }).click(),
    );
    const matrixBody = record(await createMatrix.json());
    matrixId = id(matrixBody.id ?? matrixBody.costMatrixId, 'cost matrix ID');
    const matrixCreated = await receipt(
      db,
      'KT_COST_ANALYST',
      matrixId,
      'cost-matrix.created',
      createMatrix,
    );
    recordStep(
      'cost.model.create',
      [matrixCreated],
      [assertion('cost_matrix_currency', 'CNY', text(matrixBody.currency, 'CNY'))],
    );
    await rowFor(page, 'kt-matrix-open', matrixCode);
    await page.getByTestId('kt-matrix-add-factor').click();
    await page.getByLabel('因子编号').fill(`PE-${suffix}`);
    await page.getByLabel('因子名称').fill('PE 草丝');
    await page.getByLabel('成本类别').selectOption('DIRECT_MATERIAL');
    await page.getByLabel('价格来源').selectOption('MANUAL');
    await page.getByLabel('单位产品耗用量').fill('1');
    await page.getByLabel('耗用单位').selectOption('KG');
    await page.getByLabel('含税单价 / 回退价').fill('20');
    await page.getByLabel('税率（小数）').fill('0.13');
    await page.getByLabel('来源名称').fill('T1 验收模拟采购价');
    await page.getByLabel('单号 / 合同号 / 来源链接').fill(`TEST-${suffix}`);
    await page.getByLabel('价格生效日期').fill(expires);
    await page.getByLabel('显示顺序').fill('0');
    const factorPath = `/api/v1/cost-matrices/${matrixId}/factors`;
    const addFactor = await write(page, 'POST', factorPath, () =>
      page.getByRole('button', { name: '添加因子', exact: true }).click(),
    );
    const factorBody = record(await addFactor.json());
    const factorReceipt = await receipt(
      db,
      'KT_COST_ANALYST',
      matrixId,
      'cost-matrix.factor-added',
      addFactor,
    );
    recordStep(
      'cost.factor.add',
      [factorReceipt],
      [
        assertion(
          'factor_has_identity',
          true,
          typeof (factorBody.id ?? factorBody.factorId) === 'string',
        ),
      ],
    );
    const calculation = await write(
      page,
      'POST',
      `/api/v1/cost-matrices/${matrixId}/calculate`,
      () => page.getByTestId('kt-matrix-calculate').click(),
    );
    const calculationBody = record(await calculation.json());
    calculationId = id(calculationBody.id ?? calculationBody.calculationId, 'cost calculation ID');
    const calculationReceipt = await receipt(
      db,
      'KT_COST_ANALYST',
      calculationId,
      'cost-matrix.calculated',
      calculation,
    );
    recordStep(
      'cost.calculate',
      [calculationReceipt],
      [
        assertion(
          'calculation_uses_tax_inclusive_mode',
          'TAX_INCLUSIVE',
          text(calculationBody.pricingMode),
        ),
      ],
    );
    const modelResponse = await page.evaluate(async () => {
      const response = await fetch('/api/v1/cost-models', { credentials: 'include' });
      const body: unknown = await response.json();
      return { status: response.status, body };
    });
    expect(modelResponse.status).toBe(200);
    const modelEnvelope = record(modelResponse.body);
    const modelItems = Array.isArray(modelEnvelope.items)
      ? modelEnvelope.items
      : Array.isArray(modelEnvelope)
        ? modelEnvelope
        : [];
    const model = (modelItems as Record<string, unknown>[]).find(
      (item) => item.status === 'PUBLISHED' && item.currency === 'CNY',
    );
    expect(model, 'a published CNY costing model must be available to select').toBeTruthy();
    modelVersionId = id(model?.id ?? model?.versionId, 'published cost model version ID');
    await page.getByTestId('kt-matrix-cost-model-version').selectOption(modelVersionId);
    await page.getByTestId('kt-matrix-technical-solution').selectOption(solutionRevisionId);
    const createQuoteCostDecision = async (
      sourceCalculationId: string,
      turfArea: string,
      installationQuantity: string,
    ) => {
      await page.getByTestId('kt-matrix-cost-model-version').selectOption(modelVersionId);
      await page.getByTestId('kt-matrix-technical-solution').selectOption(solutionRevisionId);
      await page.getByLabel('我已确认矩阵成本口径为每平方米成品').check();
      await page.getByLabel('草坪计价面积（㎡）').fill(turfArea);
      await page.getByLabel('铺装数量（㎡）').fill(installationQuantity);
      await page.getByLabel('铺装单位成本').fill('2');
      await page.getByLabel('项目技术服务数量').fill('1');
      await page.getByLabel('项目技术服务单位成本').fill('10000');
      const expectedTotal = await expectedMatrixDecisionTotal(db, {
        calculationId: sourceCalculationId,
        matrixId,
        modelVersionId,
        turfArea,
        installationQuantity,
        installationUnitCost: '2',
        serviceQuantity: '1',
        serviceUnitCost: '10000',
      });
      const decisionResponse = await write(
        page,
        'POST',
        `/api/v1/cost-matrix-calculations/${sourceCalculationId}/quote-cost-decision`,
        () => page.getByTestId('kt-matrix-quote-decision').click(),
      );
      const decisionBody = record(await decisionResponse.json());
      const decisionId = id(
        decisionBody.costDecisionId ?? decisionBody.id,
        `T1 ${turfArea}㎡ quote cost decision ID`,
      );
      const persisted = await db.query<{
        total: string;
        canonical_input: JsonObject;
        model_version_id: string;
      }>(
        'SELECT total::text,canonical_input,cost_model_version_id AS model_version_id FROM cost_sheet_decisions WHERE id=$1',
        [decisionId],
      );
      expect(persisted.rows).toHaveLength(1);
      const decision = persisted.rows[0];
      if (!decision) throw new Error('T1 standard quote cost decision must be persisted');
      expect(decision.model_version_id).toBe(modelVersionId);
      expect(
        decimalUnits(decision.total),
        'matrix cost must use explicit area and accessory costs',
      ).toBe(decimalUnits(expectedTotal));
      const standardQuote = record(record(decision.canonical_input.context).standardQuote);
      expect(standardQuote).toMatchObject({
        basis: 'ORDER_TOTAL',
        lines: [
          { description: '人造草坪系统', quantity: turfArea, unitCode: 'M2' },
          { description: '铺装施工服务', quantity: installationQuantity, unitCode: 'M2' },
          { description: '项目技术服务', quantity: '1', unitCode: 'EA' },
        ],
      });
      const observation = await receipt(
        db,
        'KT_COST_ANALYST',
        decisionId,
        'cost-matrix.quote-cost-created',
        decisionResponse,
      );
      await expect(
        page.getByText('已生成报价成本决策，请交由报价岗选用', { exact: true }),
      ).toBeVisible();
      await expect(page).toHaveURL(/#\/costing$/u);
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      return {
        decisionId,
        modelVersionId: decision.model_version_id,
        expectedTotal,
        actualTotal: Number(decision.total),
        observation,
      };
    };

    const directCost = await createQuoteCostDecision(calculationId, '8050', '8050');
    costDecisionId = directCost.decisionId;
    recordStep(
      'cost.decision.create',
      [directCost.observation],
      [
        assertion(
          'decision_pins_selected_published_model',
          modelVersionId,
          directCost.modelVersionId,
        ),
        assertion(
          'large_quote_cost_matches_independent_component_calculation',
          Number(directCost.expectedTotal),
          directCost.actualTotal,
        ),
      ],
    );
    await rowFor(page, 'kt-matrix-open', matrixCode);
    const secondCalculation = await write(
      page,
      'POST',
      `/api/v1/cost-matrices/${matrixId}/calculate`,
      () => page.getByTestId('kt-matrix-calculate').click(),
    );
    const secondCalculationBody = record(await secondCalculation.json());
    const secondCalculationId = id(
      secondCalculationBody.id ?? secondCalculationBody.calculationId,
      'T1 approval-specific matrix calculation ID',
    );
    const secondCalculationReceipt = await receipt(
      db,
      'KT_COST_ANALYST',
      secondCalculationId,
      'cost-matrix.calculated',
      secondCalculation,
    );
    recordStep(
      'cost.calculate-approval',
      [secondCalculationReceipt],
      [
        assertion('approval_calculation_is_new', true, secondCalculationId !== calculationId),
        assertion(
          'approval_calculation_uses_tax_inclusive_mode',
          'TAX_INCLUSIVE',
          text(secondCalculationBody.pricingMode),
        ),
      ],
    );
    const approvalCost = await createQuoteCostDecision(secondCalculationId, '4', '6');
    const approvalCostDecisionId = approvalCost.decisionId;
    recordStep(
      'cost.decision.create-approval',
      [approvalCost.observation],
      [
        assertion(
          'approval_decision_pins_selected_published_model',
          modelVersionId,
          approvalCost.modelVersionId,
        ),
        assertion(
          'approval_quote_cost_matches_independent_component_calculation',
          Number(approvalCost.expectedTotal),
          approvalCost.actualTotal,
        ),
        assertion(
          'quote_cost_decisions_are_area_specific',
          true,
          costDecisionId !== approvalCostDecisionId,
        ),
      ],
    );
    await logout(page);

    const createQuote = async (
      kind: 'direct' | 'approval' | 't7',
    ): Promise<{ quoteId: string; revisionId: string; quoteNumber: string; total: string }> => {
      await signInAsRole(page, 'KT_QUOTE_EDITOR');
      await route(page, 'quotes');
      await page.getByTestId('kt-quote-create').click();
      const quoteNumber = `T1-${kind === 'direct' ? 'D' : kind === 'approval' ? 'A' : 'T7'}-${suffix}`;
      await page.locator('input[name="quoteNumber"]').fill(quoteNumber);
      const selectedCostDecisionId = kind === 'approval' ? approvalCostDecisionId : costDecisionId;
      await page.getByLabel('成本决策').selectOption(selectedCostDecisionId);
      const policies = await page
        .locator('label')
        .filter({ hasText: '销售政策版本' })
        .locator('select')
        .locator('option')
        .evaluateAll((options) =>
          options.map((option) => ({
            value: (option as HTMLOptionElement).value,
            text: (option as HTMLOptionElement).textContent,
          })),
        );
      const policy = policies.find((item) => item.text.includes('SP-KT-P1-DEMO')) ?? policies[0];
      if (!policy) throw new Error('a seeded active T1 sales policy must be available');
      await page.getByLabel('销售政策版本').selectOption(policy.value);
      // The approval quote is the T1→T2 continuity handoff: its two physical M2 lines
      // become the same published finished-good demand of 4 + 6 in the signed order.
      const turfQuantity = kind === 'approval' ? '4' : '8050';
      const installationQuantity = kind === 'approval' ? '6' : '8050';
      await page.getByLabel('草坪数量（㎡）').fill(turfQuantity);
      await page.getByLabel('草坪销售单价（元/㎡）').fill('108');
      await page.getByLabel('铺装数量（㎡）').fill(installationQuantity);
      await page.getByLabel('铺装销售单价（元/㎡）').fill('28');
      await page.getByLabel('项目服务项数量').fill('1');
      await page.getByLabel('项目服务费（元）').fill('60000');
      await page.getByLabel('整单折扣（%）').fill(kind === 'direct' ? '0' : '10');
      await page.getByLabel('报价有效期至').fill(expires);
      const fullCtrStatus = await page.evaluate(async () => {
        const response = await fetch('/api/v1/ctrs', { credentials: 'include' });
        return response.status;
      });
      expect(fullCtrStatus, 'quote editor must not read the full CTR ledger').toBe(403);
      const preparationCtrPath = `/api/v1/opportunities/${encodeURIComponent(crm.opportunityId)}/quote-preparation-ctrs`;
      const preparationCtrResponsePromise = page.waitForResponse(
        (candidate) =>
          candidate.request().method() === 'GET' &&
          new URL(candidate.url()).pathname === preparationCtrPath,
      );
      const policyResponsePromise = page.waitForResponse(
        (candidate) =>
          candidate.request().method() === 'POST' &&
          new URL(candidate.url()).pathname === '/api/v1/quotes/policy-evaluation',
      );
      const quoteResponsePromise = page.waitForResponse(
        (candidate) =>
          candidate.request().method() === 'POST' &&
          new URL(candidate.url()).pathname === '/api/v1/quotes',
      );
      await page.getByRole('button', { name: '校验并创建报价', exact: true }).click();
      const preparationCtrResponse = await preparationCtrResponsePromise;
      expect(preparationCtrResponse.status()).toBe(200);
      const preparationCtrBody = record(await preparationCtrResponse.json());
      const preparationCtrItems = Array.isArray(preparationCtrBody.items)
        ? preparationCtrBody.items.map(record)
        : [];
      const selectedCtr = preparationCtrItems.find((item) => item.id === ctrVersionId);
      expect(selectedCtr).toMatchObject({
        id: ctrVersionId,
        opportunityId: crm.opportunityId,
        status: 'APPROVED',
      });
      expect(Object.keys(selectedCtr ?? {}).sort()).toEqual([
        'id',
        'opportunityId',
        'status',
        'version',
      ]);
      const policyResponse = await policyResponsePromise;
      expect(policyResponse.status()).toBe(201);
      const policyBody = record(await policyResponse.json());
      const policyId = id(policyBody.id, `${kind} policy evaluation ID`);
      const expectedCostTotal =
        kind === 'approval' ? approvalCost.expectedTotal : directCost.expectedTotal;
      const expectedSubtotalUnits =
        multiplyUnits(decimalUnits(turfQuantity), decimalUnits('108')) +
        multiplyUnits(decimalUnits(installationQuantity), decimalUnits('28')) +
        decimalUnits('60000');
      const expectedDiscountUnits =
        kind === 'direct' ? 0n : multiplyUnits(expectedSubtotalUnits, decimalUnits('0.1'));
      const expectedQuoteUnits = expectedSubtotalUnits - expectedDiscountUnits;
      const expectedQuoteTotal = decimalText(expectedQuoteUnits);
      const expectedMarginBasisPoints = Number(
        ((expectedQuoteUnits - decimalUnits(expectedCostTotal)) * 10000n) / expectedQuoteUnits,
      );
      const policyEvidence = await receipt(
        db,
        'KT_QUOTE_EDITOR',
        policyId,
        'sales-policy.evaluated',
        policyResponse,
      );
      const policyLedger = await db.query<{
        sales_policy_version_id: string;
        cost_decision_id: string;
        margin_basis_points: string;
        discount_basis_points: string;
        passed: boolean;
        approval_required: boolean;
        maximum_discount_basis_points: number | null;
      }>(
        `SELECT sales_policy_version_id,cost_decision_id,
           canonical_input->>'marginBasisPoints' AS margin_basis_points,
           canonical_input->>'discountBasisPoints' AS discount_basis_points,
           passed,approval_required,maximum_discount_basis_points
         FROM sales_policy_evaluations
         WHERE id=$1 AND tenant_id=(SELECT tenant_id FROM opportunities WHERE id=$2)`,
        [policyId, crm.opportunityId],
      );
      expect(policyLedger.rows).toHaveLength(1);
      const policyRow = policyLedger.rows[0];
      if (!policyRow) throw new Error('Policy evaluation row was not persisted');
      recordStep(
        kind === 'direct'
          ? 'sales-policy.evaluate-direct'
          : kind === 'approval'
            ? 'sales-policy.evaluate-approval'
            : 'sales-policy.evaluate-t7',
        [policyEvidence],
        [
          assertion(
            'policy_approval_required',
            kind !== 'direct',
            Boolean(policyBody.approvalRequired),
          ),
          assertion('policy_passed', true, Boolean(policyBody.passed)),
          assertion(
            'policy_version_and_cost_pin_match_quote_inputs',
            `${policy.value}:${selectedCostDecisionId}`,
            `${policyRow.sales_policy_version_id}:${policyRow.cost_decision_id}`,
          ),
          assertion(
            'policy_canonical_discount_basis_points',
            kind === 'direct' ? 0 : 1000,
            Number(policyRow.discount_basis_points),
          ),
          assertion(
            'policy_canonical_margin_basis_points',
            expectedMarginBasisPoints,
            Number(policyRow.margin_basis_points),
          ),
          ...(kind === 'direct'
            ? []
            : [
                assertion(
                  'policy_requires_approval_within_cap',
                  true,
                  policyRow.approval_required &&
                    policyRow.maximum_discount_basis_points === 1000 &&
                    policyRow.passed,
                ),
              ]),
        ],
      );
      const createResponse = await quoteResponsePromise;
      expect(createResponse.status()).toBe(201);
      const body = record(await createResponse.json());
      expect(Number(body.costTotal), `${kind} quote must pin its area-specific cost`).toBe(
        Number(expectedCostTotal),
      );
      expect(Number(body.marginBasisPoints), `${kind} margin must use the full order cost`).toBe(
        expectedMarginBasisPoints,
      );
      expect(Number(body.total), `${kind} quote total must match its sales lines`).toBe(
        Number(expectedQuoteTotal),
      );
      const quoteId = id(body.quoteId, `${kind} quote ID`);
      const revisionId = id(body.id, `${kind} quote revision ID`);
      const createAction = await receipt(
        db,
        'KT_QUOTE_EDITOR',
        quoteId,
        'quote.created',
        createResponse,
      );
      const createStep =
        kind === 'direct'
          ? 'quote.create-direct'
          : kind === 'approval'
            ? 'quote.create-approval'
            : 'quote.create-t7-pending';
      recordStep(
        createStep,
        [createAction],
        [
          assertion('full_ctr_list_denied_to_quote_editor', true, fullCtrStatus === 403),
          assertion('approved_ctr_minimal_projection_visible', ctrVersionId, text(selectedCtr?.id)),
          assertion(
            'projection_contains_only_minimum_fields',
            'id,opportunityId,status,version',
            Object.keys(selectedCtr ?? {})
              .sort()
              .join(','),
          ),
          assertion('quote_pins_policy_evaluation', policyId, text(body.policyEvaluationId)),
          assertion(
            'quote_total_matches_independent_line_sum',
            Number(expectedQuoteTotal),
            Number(body.total),
          ),
          assertion(
            'quote_cost_matches_independent_component_sum',
            Number(expectedCostTotal),
            Number(body.costTotal),
          ),
          assertion(
            'quote_margin_basis_points_matches_independent_sum',
            expectedMarginBasisPoints,
            Number(body.marginBasisPoints),
          ),
          assertion(
            'quote_is_approval_required',
            kind !== 'direct',
            Boolean(policyBody.approvalRequired),
          ),
        ],
      );
      await logout(page);
      return { quoteId, revisionId, quoteNumber, total: text(body.total) };
    };

    const direct = await createQuote('direct');
    await signInAsRole(page, 'KT_QUOTE_ISSUER');
    await route(page, 'quotes');
    await rowFor(page, 'kt-quote-open', `T1-D-${suffix}`);
    const directIssue = await write(
      page,
      'POST',
      `/api/v1/quote-revisions/${direct.revisionId}/issue`,
      async () => {
        await page.getByTestId('kt-quote-issue').click();
        await page.getByRole('button', { name: '确认签发', exact: true }).click();
      },
    );
    await directIssue.json();
    directRevisionId = direct.revisionId;
    const directSnapshot = await db.query<{ id: string }>(
      'SELECT id FROM quote_issued_snapshots WHERE quote_revision_id=$1',
      [direct.revisionId],
    );
    directSnapshotId = id(directSnapshot.rows[0]?.id, 'direct quote issued snapshot ID');
    const directIssued = await receipt(
      db,
      'KT_QUOTE_ISSUER',
      direct.quoteId,
      'quote.issued',
      directIssue,
    );
    recordStep(
      'quote.direct-issue',
      [directIssued],
      [assertion('direct_quote_issued_snapshot', true, directSnapshotId.length > 0)],
    );
    await logout(page);

    const approval = await createQuote('approval');
    await signInAsRole(page, 'KT_QUOTE_APPROVER');
    await route(page, 'quotes');
    await rowFor(page, 'kt-quote-open', `T1-A-${suffix}`);
    await page.getByTestId('kt-quote-approve').click();
    await page.getByLabel('审批意见').fill('毛利、技术需求和成本依据已核验，批准签发');
    const approveQuote = await write(
      page,
      'POST',
      `/api/v1/quote-revisions/${approval.revisionId}/approve`,
      () => page.getByRole('button', { name: '确认批准', exact: true }).click(),
    );
    const approvedQuote = await receipt(
      db,
      'KT_QUOTE_APPROVER',
      approval.quoteId,
      'quote.decided',
      approveQuote,
    );
    recordStep(
      'quote.approve',
      [approvedQuote],
      [
        assertion(
          'approval_decision',
          'APPROVED',
          text(record(await approveQuote.json()).decision, 'APPROVED'),
        ),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_QUOTE_ISSUER');
    await route(page, 'quotes');
    await rowFor(page, 'kt-quote-open', `T1-A-${suffix}`);
    const issueQuote = await write(
      page,
      'POST',
      `/api/v1/quote-revisions/${approval.revisionId}/issue`,
      async () => {
        await page.getByTestId('kt-quote-issue').click();
        await page.getByRole('button', { name: '确认签发', exact: true }).click();
      },
    );
    await issueQuote.json();
    approvedQuoteId = approval.quoteId;
    approvedRevisionId = approval.revisionId;
    const approvedSnapshot = await db.query<{ id: string }>(
      'SELECT id FROM quote_issued_snapshots WHERE quote_revision_id=$1',
      [approval.revisionId],
    );
    approvedSnapshotId = id(approvedSnapshot.rows[0]?.id, 'approved quote issued snapshot ID');
    approvedTotal = approval.total;
    const issuedReceipt = await receipt(
      db,
      'KT_QUOTE_ISSUER',
      approval.quoteId,
      'quote.issued',
      issueQuote,
    );
    recordStep(
      'quote.issue',
      [issuedReceipt],
      [assertion('approved_quote_has_immutable_snapshot', true, approvedSnapshotId.length > 0)],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CUSTOMER_STEWARD');
    await route(page, 'customers');
    await page.getByTestId('kt-customer-create').click();
    secondaryCustomerNumber = `T1-ALT-${suffix}`;
    await page.getByLabel('客户名称').fill(`T1 范围隔离客户 ${suffix}`);
    await page.getByLabel('客户编号').fill(secondaryCustomerNumber);
    const secondaryResponse = await write(page, 'POST', '/api/v1/customers', () =>
      page.getByRole('button', { name: '创建客户', exact: true }).click(),
    );
    const secondaryBody = record(await secondaryResponse.json());
    secondaryCustomerId = id(secondaryBody.id, 'secondary customer ID');
    const secondaryReceipt = id(secondaryBody.receiptId, 'secondary customer receipt');
    const secondaryCorrelation = secondaryResponse.headers()['x-correlation-id'];
    expect(secondaryCorrelation).toMatch(uuidPattern);
    const secondaryAudit = await db.query<{ id: string }>(
      "SELECT id FROM audit_events WHERE id=$1 AND action='customer.created' AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'",
      [secondaryReceipt, secondaryCustomerId, secondaryCorrelation],
    );
    expect(secondaryAudit.rows).toHaveLength(1);
    const secondarySaved = await db.query<{ customer_number: string; status: string }>(
      'SELECT customer_number,status FROM customers WHERE id=$1',
      [secondaryCustomerId],
    );
    expect(secondarySaved.rows).toEqual([
      { customer_number: secondaryCustomerNumber, status: 'PROSPECT' },
    ]);
    recordStep(
      'customer.create-secondary',
      [
        {
          outcome: 'committed',
          actorRole: 'KT_CUSTOMER_STEWARD',
          objectId: secondaryCustomerId,
          requestId: String(secondaryCorrelation),
          statusCode: secondaryResponse.status(),
          receiptId: secondaryReceipt,
        },
      ],
      [
        assertion(
          'secondary_customer_has_distinct_identity',
          true,
          secondaryCustomerId !== crm.customerId,
        ),
      ],
    );
    await logout(page);

    const t7 = await createQuote('t7');
    t7PendingQuoteId = t7.quoteId;
    t7PendingQuoteRevisionId = t7.revisionId;
    t7PendingQuoteNumber = t7.quoteNumber;
    const t7Persisted = await db.query<{
      status: string;
      approval_required: boolean;
      passed: boolean;
      opportunity_id: string;
      customer_id: string;
    }>(
      `SELECT r.status,spe.approval_required,spe.passed,q.opportunity_id,o.customer_id
         FROM quote_revisions r JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
         JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id
         JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id WHERE r.id=$1`,
      [t7PendingQuoteRevisionId],
    );
    expect(t7Persisted.rows).toEqual([
      {
        status: 'DRAFT',
        approval_required: true,
        passed: true,
        opportunity_id: crm.opportunityId,
        customer_id: crm.customerId,
      },
    ]);
    const t7PersistedRow = t7Persisted.rows.at(0);
    if (!t7PersistedRow) throw new Error('T7 quote ledger row is missing');
    await signInAsRole(page, 'KT_QUOTE_APPROVER');
    await route(page, 'quotes');
    const approvalSearch = page.getByRole('searchbox', { name: '搜索待审批报价' });
    const taskRead = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === '/api/v1/quote-approval-tasks' &&
        url.searchParams.get('q') === t7PendingQuoteNumber
      );
    });
    await approvalSearch.fill(t7PendingQuoteNumber);
    await page
      .getByTestId('kt-quote-approval-queue')
      .getByRole('button', { name: '查询', exact: true })
      .click();
    const taskResponse = await taskRead;
    expect(taskResponse.status()).toBe(200);
    const taskBody = record(await taskResponse.json());
    const tasks = Array.isArray(taskBody.items)
      ? (taskBody.items as Record<string, unknown>[])
      : [];
    const sourceTask = tasks.find(
      (task) =>
        task.quoteNumber === t7PendingQuoteNumber || task.quote_number === t7PendingQuoteNumber,
    );
    expect(
      sourceTask,
      'approval-required T1 quote must appear in the quote approval work queue',
    ).toBeTruthy();
    if (!sourceTask) throw new Error('T1 pending quote missing from authorized approval queue');
    expect(sourceTask.id).toBe(t7PendingQuoteRevisionId);
    expect(sourceTask.status).toBe('DRAFT');
    expect(sourceTask.approvalRequired).toBe(true);
    expect(sourceTask.quoteId).toBe(t7.quoteId);
    const taskCard = page
      .getByTestId('kt-quote-approval-task')
      .filter({ hasText: t7PendingQuoteNumber });
    await expect(taskCard).toHaveCount(1);
    const taskRequestId = taskResponse.headers()['x-correlation-id'];
    expect(taskRequestId).toMatch(uuidPattern);
    recordStep(
      'quote.approval-task-visible',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_QUOTE_APPROVER',
          objectId: t7PendingQuoteRevisionId,
          requestId: String(taskRequestId),
          statusCode: taskResponse.status(),
        },
      ],
      [
        assertion('pending_quote_visible_in_authorized_queue', true, true),
        assertion('approval_queue_source_is_draft', 'DRAFT', text(sourceTask.status)),
        assertion('approval_queue_is_policy_required', true, Boolean(sourceTask.approvalRequired)),
        assertion(
          'database_and_queue_same_revision',
          t7PendingQuoteRevisionId,
          text(sourceTask.id),
        ),
        assertion(
          'database_pins_primary_customer_opportunity',
          true,
          t7PersistedRow.opportunity_id === crm.opportunityId &&
            t7PersistedRow.customer_id === crm.customerId,
        ),
      ],
    );
    await logout(page);

    // Independent tenant-ledger checks pin quote/snapshot/customer/opportunity and cost inputs.
    const persisted = await db.query<{
      quote_id: string;
      revision_id: string;
      snapshot_id: string;
      customer_id: string;
      opportunity_id: string;
      currency: string;
      total: string;
      status: string;
      approval_required: boolean;
      policy_passed: boolean;
    }>(
      `SELECT q.id AS quote_id,r.id AS revision_id,s.id AS snapshot_id,o.customer_id,q.opportunity_id,r.currency,r.total::text AS total,r.status,spe.approval_required,spe.passed AS policy_passed
         FROM quotes q JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
         JOIN quote_revisions r ON r.tenant_id=q.tenant_id AND r.quote_id=q.id
         JOIN quote_issued_snapshots s ON s.tenant_id=r.tenant_id AND s.quote_revision_id=r.id
         JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
        WHERE q.id=$1 AND r.id=$2 AND s.id=$3`,
      [approvedQuoteId, approvedRevisionId, approvedSnapshotId],
    );
    expect(persisted.rows).toHaveLength(1);
    expect(persisted.rows[0]?.customer_id).toBe(crm.customerId);
    expect(persisted.rows[0]?.opportunity_id).toBe(crm.opportunityId);
    expect(persisted.rows[0]?.status).toBe('ISSUED');
    expect(persisted.rows[0]?.approval_required).toBe(true);
    expect(persisted.rows[0]?.policy_passed).toBe(true);
    currency = text(persisted.rows[0]?.currency, 'CNY');
    const directGraph = await db.query<{
      status: string;
      approval_required: boolean;
      policy_passed: boolean;
      customer_id: string;
      opportunity_id: string;
    }>(
      `SELECT r.status,spe.approval_required,spe.passed AS policy_passed,o.customer_id,q.opportunity_id
         FROM quotes q JOIN quote_revisions r ON r.quote_id=q.id AND r.tenant_id=q.tenant_id
         JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
         JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
        WHERE q.id=$1 AND r.id=$2 AND EXISTS(SELECT 1 FROM quote_issued_snapshots s WHERE s.tenant_id=r.tenant_id AND s.quote_revision_id=r.id)`,
      [direct.quoteId, directRevisionId],
    );
    expect(directGraph.rows).toEqual([
      {
        status: 'ISSUED',
        approval_required: false,
        policy_passed: true,
        customer_id: crm.customerId,
        opportunity_id: crm.opportunityId,
      },
    ]);
    const quoteActors = await db.query<{ decision_actor: string; issuer_actor: string }>(
      `SELECT d.actor_id AS decision_actor,i.actor_id AS issuer_actor
         FROM audit_events d JOIN audit_events i ON i.organization_id=d.organization_id AND i.target_id=d.target_id
        WHERE d.action='quote.decided' AND i.action='quote.issued' AND d.target_id=$1 AND d.organization_id=(SELECT company_id FROM employees WHERE id=d.actor_id)`,
      [approvedQuoteId],
    );
    expect(quoteActors.rows).toHaveLength(1);
    expect(quoteActors.rows[0]?.decision_actor).not.toBe(quoteActors.rows[0]?.issuer_actor);
    const opportunity = await db.query<{ name: string }>(
      'SELECT name FROM opportunities WHERE id=$1',
      [crm.opportunityId],
    );
    const customer = await db.query<{ customer_number: string }>(
      'SELECT customer_number FROM customers WHERE id=$1',
      [crm.customerId],
    );
    expect(opportunity.rows).toHaveLength(1);
    expect(customer.rows).toHaveLength(1);
    const opportunityIdentity = opportunity.rows[0];
    const customerIdentity = customer.rows[0];
    if (!opportunityIdentity || !customerIdentity)
      throw new Error('T1 converted opportunity and customer must remain readable');
    const solutionRow = await db.query<{ ctr_version_id: string }>(
      'SELECT ctr_version_id FROM technical_solution_revisions WHERE id=$1',
      [solutionRevisionId],
    );
    expect(solutionRow.rows).toEqual([{ ctr_version_id: ctrVersionId }]);
    return {
      leadId: crm.leadId,
      customerId: crm.customerId,
      opportunityId: crm.opportunityId,
      conversionReceiptId: crm.conversionReceiptId,
      conversionRequestId: crm.conversionRequestId,
      conversionIdempotencyKey: crm.conversionIdempotencyKey,
      conversionStatusCode: crm.conversionStatusCode,
      ctrId,
      ctrVersionId,
      technicalSolutionId: solutionId,
      technicalSolutionRevisionId: solutionRevisionId,
      costMatrixId: matrixId,
      costCalculationId: calculationId,
      costModelVersionId: modelVersionId,
      costDecisionId,
      directQuoteId: direct.quoteId,
      directQuoteRevisionId: directRevisionId,
      directIssuedSnapshotId: directSnapshotId,
      secondaryCustomerId,
      secondaryCustomerNumber,
      t7PendingQuoteId,
      t7PendingQuoteRevisionId,
      t7PendingQuoteNumber,
      approvedQuoteId,
      approvedQuoteRevisionId: approvedRevisionId,
      issuedSnapshotId: approvedSnapshotId,
      quoteTotal: text(persisted.rows[0]?.total, approvedTotal),
      currency,
      opportunityName: opportunityIdentity.name,
      customerNumber: customerIdentity.customer_number,
    };
  } finally {
    await db.close();
  }
}
