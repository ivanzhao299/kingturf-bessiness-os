import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
// A-F1（A1-P3-1/2、A2-F4①，第四/五/七次人裁授权）：fixture 基线已按已批行为变更重钉（calendarDate 回验/uuid 归一/credentials authorizeOneOf）。

const parse = (path: string) =>
  ts.createSourceFile(
    path,
    readFileSync(new URL(path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
const old = parse('./fixtures/app-batch4-f3.ts.fixture');
function findAll(root: ts.Node, predicate: (node: ts.Node) => boolean) {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}
function tokens(fragment: string) {
  const file = ts.createSourceFile(
    'proof.ts',
    'async function proof(){' + fragment + '}',
    ts.ScriptTarget.Latest,
    true,
  );
  const serialize = (node: ts.Node): unknown => {
    if (ts.isParenthesizedTypeNode(node)) return serialize(node.type);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node))
      return [node.kind, node.types.map(serialize)];
    if (
      node.kind === ts.SyntaxKind.CommaToken &&
      file.text.slice(node.end).trimStart().startsWith(')')
    )
      return undefined;
    const children = node.getChildren(file);
    return children.length
      ? [node.kind, children.map(serialize).filter((value) => value !== undefined)]
      : [node.kind, node.getText(file)];
  };
  return serialize(file);
}
function omitFieldPilotProperty(source: string, name: string, expected: string): string {
  const file = ts.createSourceFile('pilot-property.ts', source, ts.ScriptTarget.Latest, true);
  const properties = findAll(
    file,
    (node) => ts.isPropertyAssignment(node) && node.name.getText(file) === name,
  );
  expect(properties).toHaveLength(1);
  const property = properties[0];
  if (!property) throw new Error(`Missing field quote pilot property ${name}`);
  expect(tokens(`const proof = { ${property.getText(file)}, };`)).toEqual(
    tokens(`const proof = { ${expected}, };`),
  );
  expect(source[property.end]).toBe(',');
  return source.slice(0, property.pos) + source.slice(property.end + 1);
}

function firstDifference(a: unknown, b: unknown, path = ''): unknown {
  if (Object.is(a, b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    const left = a as unknown[],
      right = b as unknown[];
    if (left.length !== right.length)
      return {
        path,
        actualLength: left.length,
        expectedLength: right.length,
        actualTail: left.slice(-3),
        expectedTail: right.slice(-3),
      };
    for (let i = 0; i < left.length; i++) {
      const difference = firstDifference(left[i], right[i], path + '/' + String(i));
      if (difference) return difference;
    }
    return null;
  }
  return { path, actual: a, expected: b };
}
function removeShipmentRequestBranch(text: string): string {
  const file = ts.createSourceFile('shipment-branch.ts', text, ts.ScriptTarget.Latest, true);
  const branch = findAll(
    file,
    (node) =>
      ts.isIfStatement(node) &&
      node.getText(file).includes('/api/v1/shipment-releases') &&
      node.getText(file).includes('requestNumber'),
  ).sort((a, b) => a.getText(file).length - b.getText(file).length)[0];
  if (!branch) throw new Error('Shipment request branch missing');
  return text.slice(0, branch.pos) + text.slice(branch.end);
}
function normalizeApprovedDispatchSource(file: string, source: string): string {
  if (file === 'qtcreads.ts')
    return source
      .replace(/\s*\|\s*'order-release-options'/u, '')
      .replace(
        /\s*\['\/api\/v1\/sales-order-release-options',\s*\['sales-order:create',\s*'order-release-options'\]\],?/u,
        '',
      );
  if (file === 'qtcpost.ts')
    return source
      .replace(
        /const contractPlan = [^;]+;\s*if \(request\.pathname === '\/api\/v1\/contracts' \|\| contractPlan\)/u,
        "if (request.pathname === '/api/v1/contracts')",
      )
      .replace("'createContract' | 'addContractPaymentPlan'", "'createContract'")
      .replace(/\.\.\.\(contractPlan \? \{ rawId: contractPlan\[1\] \} : \{\}\),?\s*/u, '')
      .replace(
        'parsers: { allow, uuid, string, jsonObject, array, objectBody, decimal, idempotency }',
        'parsers: { allow, uuid, string, jsonObject, idempotency }',
      )
      .replace(
        /if \(\s*request\.pathname === '\/api\/v1\/reconciliation-runs' \|\|\s*request\.pathname === '\/api\/v1\/reconciliation-previews'\s*\)/u,
        "if (request.pathname === '/api/v1/reconciliation-runs')",
      )
      .replace("'reconcile' | 'previewReconciliation'", "'reconcile'")
      .replace(
        /parsers: \{\s*allow,\s*uuid,\s*idempotency,\s*fingerprint: \(value\) => \{[\s\S]*?\n\s*\},\s*\}/u,
        'parsers: { allow, uuid, idempotency }',
      );
  if (file === 'commercial.ts') {
    let normalized = source.replace(
      /mutationDto: \(value, capability = 'quote:read'\) =>\s*mutationDto\(value, context, capability\)/u,
      "mutationDto: (value) => mutationDto(value, context, 'quote:read')",
    );
    const removeNamedParser = (
      factory: string,
      proof: string,
      parser: 'idempotency' | 'decimal' = 'idempotency',
    ) => {
      const current = ts.createSourceFile(
        'commercial.ts',
        normalized,
        ts.ScriptTarget.Latest,
        true,
      );
      const calls = findAll(
        current,
        (node) => ts.isCallExpression(node) && node.expression.getText(current) === factory,
      );
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (!call) throw new Error(`Missing ${factory} call`);
      const parserProperties = findAll(
        call,
        (node) =>
          ts.isPropertyAssignment(node) &&
          node.name.getText(current) === 'parsers' &&
          ts.isObjectLiteralExpression(node.initializer),
      );
      expect(parserProperties).toHaveLength(1);
      const parsers = (parserProperties[0] as ts.PropertyAssignment).initializer;
      if (parser === 'decimal') {
        expect(factory).toBe('costMatrixCalculationRoutes');
        expect(tokens(`const parsers = ${parsers.getText(current)};`)).toEqual(
          tokens('const parsers = { objectBody, allow, uuid, string, decimal, idempotency };'),
        );
      }
      const properties = findAll(
        parsers,
        (node) => ts.isShorthandPropertyAssignment(node) && node.name.text === parser,
      );
      expect(properties).toHaveLength(1);
      expect(readFileSync(new URL(proof, import.meta.url), 'utf8').length).toBeGreaterThan(0);
      const property = properties[0];
      if (!property) throw new Error(`Missing ${parser} parser in ${factory}`);
      const previousComma = normalized.lastIndexOf(',', property.pos);
      const nextComma = normalized.indexOf(',', property.end);
      if (previousComma < 0 || nextComma < 0)
        throw new Error(`Expected comma-delimited ${parser} parser in ${factory}`);
      normalized = normalized.slice(0, previousComma + 1) + normalized.slice(nextComma + 1);
    };
    // J10 makes opportunity and quote writes require the canonical idempotency parser.
    // Their route-contract proofs cover these new inputs; the evaluator parser remains
    // identical to the frozen baseline and is deliberately not normalized.
    removeNamedParser('dispatchOpportunityRoutes', './opportunity-route-contract.test.ts');
    removeNamedParser('quoteWriteRoutes', './quote-write-contract.test.ts');
    // The matrix decision now parses area and add-on quantities and unit costs.
    // Verify its exact parser list, then compare the entire original call against f3.
    removeNamedParser(
      'costMatrixCalculationRoutes',
      './cost-matrix-calculation-contract.test.ts',
      'decimal',
    );
    return normalized;
  }
  if (file === 'documents.ts')
    return source.replace(
      /Pick<\s*NonNullable<ApiDependencies\['businessDocuments'\]>,\s*'list'\s*>\s*&\s*Partial<Pick<NonNullable<ApiDependencies\['businessDocuments'\]>,\s*'listPage'\s*>>/u,
      "Pick<NonNullable<ApiDependencies['businessDocuments']>, 'listConnectors' | 'activityLog' | 'list' | 'referenceData' | 'get'>",
    );
  if (file === 'commission.ts')
    return source
      .replace(
        /const repository = \(\) => \{\s*const current = dependencies\.commissions;\s*if \(!current\) throw new Error\('Commission repository unavailable'\);\s*return current;\s*\};/u,
        '',
      )
      .replace(
        /\brepository,/gu,
        "repository: () => dependencies.commissions as Pick<NonNullable<ApiDependencies['commissions']>, 'listPolicies' | 'listCases'>,",
      );
  if (file === 'catalog.ts')
    return source
      .replace(
        "const grant = authorizeQuery(context, 'workflow:start');",
        "authorizeQuery(context, 'workflow:start');",
      )
      .replace(
        /const grant = authorizeQuery\(context, 'workflow:decide'\);/gu,
        "authorizeQuery(context, 'workflow:decide');",
      )
      .replace(
        /(workflowRuntimeStartRoutes\(\{[\s\S]*?parsers: \{ objectBody, allow, uuid, string), version(\s*\})/u,
        '$1$2',
      )
      .replace(/(workflowRuntimeTaskListRoutes\(\{[\s\S]*?),\s*parsers: \{ uuid \},/u, '$1,')
      .replace(/\s*scopes: grant\.scopes,\s*anchors: grant\.anchors,/gu, '');
  return source;
}
function expand(file: ts.SourceFile, symbol: string, bindings: string[]): string {
  const functions = new Map(
    file.statements.filter(ts.isFunctionDeclaration).map((n) => [n.name?.text, n]),
  );
  const fn = functions.get(symbol);
  if (!fn?.body) throw new Error('Attempt factory missing');
  expect(fn.asteriskToken).toBeDefined();
  expect(findAll(fn, ts.isAwaitExpression)).toHaveLength(0);
  expect(findAll(fn, (n) => ts.isTryStatement(n) && !!n.finallyBlock)).toHaveLength(0);
  const statements = fn.body.statements.filter(
    (n) =>
      !(
        ts.isVariableStatement(n) &&
        n.declarationList.declarations.some(
          (d) => ts.isObjectBindingPattern(d.name) && d.initializer?.getText(file) === 'scope',
        )
      ),
  );
  let body = statements
    .map((n) => n.getText(file))
    .join('\n')
    .replace(/dependencyPresent\(scope, ['"]([A-Za-z]+)['"]\)/gu, 'dependencies.$1');
  const edits: { start: number; end: number; text: string }[] = [];
  let cursor = 0;
  for (const statement of statements)
    for (const n of findAll(
      statement,
      (n) => ts.isExpressionStatement(n) && ts.isYieldExpression(n.expression),
    )) {
      if (!ts.isExpressionStatement(n) || !ts.isYieldExpression(n.expression))
        throw new Error('Invalid yield');
      const yielded = n.expression;
      if (!yielded.expression || !ts.isCallExpression(yielded.expression))
        throw new Error('Attempt must call a typed factory');
      const call = yielded.expression;
      let restored: string;
      if (yielded.asteriskToken) {
        const child = functions.get(call.expression.getText(file));
        if (!child) throw new Error('Delegated attempt missing');
        const actualArguments = call.arguments.map((n) => n.getText(file));
        const expectedParameters = child.parameters.map((n) => n.name.getText(file));
        if (symbol === 'catalogPart3' && call.expression.getText(file) === 'catalogRuleVersion') {
          // D1's catalog split keeps the route context as a single value while this
          // pre-existing rule-version helper destructures the same four fields.
          expect(actualArguments).toEqual(['scope']);
          expect(child.parameters).toHaveLength(1);
          const parameter = child.parameters[0];
          if (!parameter || !ts.isObjectBindingPattern(parameter.name))
            throw new Error('catalogRuleVersion context destructuring changed');
          expect(parameter.name.elements.map((element) => element.name.getText(file))).toEqual([
            'request',
            'dependencies',
            'context',
            'correlationId',
          ]);
        } else {
          expect(
            actualArguments,
            `${symbol} delegates to ${call.expression.getText(file)}`,
          ).toEqual(expectedParameters);
        }
        restored = expand(file, call.expression.getText(file), bindings);
      } else if (call.expression.getText(file) === 'projectedReply') {
        const pending = call.arguments[0],
          projector = call.arguments[1];
        if (
          !pending ||
          !projector ||
          !ts.isArrowFunction(projector) ||
          !ts.isBlock(projector.body) ||
          projector.parameters.length !== 1
        )
          throw new Error('Projection shape changed');
        const parameter = projector.parameters[0];
        if (!parameter) throw new Error('Projection parameter missing');
        const name = parameter.name.getText(file);
        const tail = projector.body.statements.map((n) => n.getText(file)).join('\n');
        if (name === 'resolvedBody') {
          // Only the two reviewed literal-status/body await returns use this exact form.
          expect(projector.body.statements).toHaveLength(1);
          expect(
            findAll(projector.body, (n) => ts.isIdentifier(n) && n.text === name),
          ).toHaveLength(1);
          restored = tail.replace(/\bresolvedBody\b/u, 'await ' + pending.getText(file));
        } else {
          expect(bindings.shift()).toBe(name);
          restored = 'const ' + name + '=await ' + pending.getText(file) + ';' + tail;
        }
      } else if (call.expression.getText(file) === 'directReply') {
        const value = call.arguments[0];
        if (!value) throw new Error('Immediate response missing');
        restored = 'return ' + value.getText(file) + ';';
      } else if (call.expression.getText(file) === 'unavailableWorkflow') {
        expect(call.arguments.map((argument) => argument.getText(file))).toEqual(['correlationId']);
        const helper = declaration(file, 'unavailableWorkflow');
        expect(helper.body?.statements).toHaveLength(1);
        const helperReturn = helper.body?.statements[0];
        if (!helperReturn || !ts.isReturnStatement(helperReturn) || !helperReturn.expression)
          throw new Error('unavailableWorkflow response shape changed');
        if (!ts.isCallExpression(helperReturn.expression))
          throw new Error('unavailableWorkflow return expression changed');
        expect(helperReturn.expression.expression.getText(file)).toBe('directReply');
        expect(helperReturn.expression.arguments).toHaveLength(1);
        const errorCall = helperReturn.expression.arguments[0];
        if (!errorCall || !ts.isCallExpression(errorCall))
          throw new Error('unavailableWorkflow error response changed');
        expect(errorCall.expression.getText(file)).toBe('error');
        expect(errorCall.arguments.map((argument) => argument.getText(file))).toEqual([
          '503',
          "'internal_error'",
          "'Workflow repository unavailable'",
          'correlationId',
        ]);
        restored =
          "return error(503, 'internal_error', 'Workflow repository unavailable', correlationId);";
      } else {
        expect(call.expression.getText(file)).toBe('routeReply');
        const pending = call.arguments[0];
        if (!pending) throw new Error('Pending expression missing');
        const mode = call.arguments[1]?.getText(file);
        const binding = bindings.shift();
        if (!binding) throw new Error('Original binding missing');
        restored = `const ${binding}=await ${pending.getText(file)};if(${mode === "'truthy'" ? binding : binding + '!==null'})return ${binding};`;
      }
      // Operate on statement text positions through a unique marker, preserving nested block structure.
      const immediateBlock =
        ts.isCallExpression(call) &&
        call.expression.getText(file) === 'directReply' &&
        ts.isBlock(n.parent) &&
        n.parent.statements.length === 2 &&
        !!n.parent.statements[1] &&
        ts.isReturnStatement(n.parent.statements[1]) &&
        !n.parent.statements[1].expression
          ? n.parent
          : undefined;
      const unavailableGuard =
        ts.isCallExpression(call) &&
        call.expression.getText(file) === 'unavailableWorkflow' &&
        ts.isBlock(n.parent) &&
        n.parent.statements.length === 2 &&
        !!n.parent.statements[1] &&
        ts.isReturnStatement(n.parent.statements[1]) &&
        !n.parent.statements[1].expression &&
        ts.isIfStatement(n.parent.parent) &&
        n.parent.parent.thenStatement === n.parent &&
        n.parent.parent.expression.getText(file) === '!dependencies.workflows'
          ? n.parent.parent
          : undefined;
      const text = (immediateBlock ?? unavailableGuard ?? n).getText(file);
      if (unavailableGuard) {
        restored =
          "if (!dependencies.workflows) return error(503, 'internal_error', 'Workflow repository unavailable', correlationId);";
      }
      const start = body.indexOf(text, cursor);
      cursor = start + text.length;
      if (start < 0) throw new Error('Yield not in factory body');
      edits.push({ start, end: start + text.length, text: restored });
    }
  for (const edit of edits.sort((a, b) => b.start - a.start))
    body = body.slice(0, edit.start) + edit.text + body.slice(edit.end);
  return body;
}
const groups = JSON.parse(
  readFileSync(new URL('./fixtures/app-dispatch-groups.json', import.meta.url), 'utf8'),
) as {
  name: string;
  symbol: string;
  file: string;
  property?: string;
  baselineSpan?: [number, number];
}[];
const APPROVED_ADDITIONS: Record<
  string,
  readonly { call: string; proof: string; route: string }[]
> = {
  'commercial.ts': [
    {
      call: 'quoteApprovalTaskRoutes',
      proof: 'quote-approval-task-repository.test.ts',
      route: '/api/v1/quote-approval-tasks',
    },
  ],
  'commission.ts': [
    {
      call: 'commissionPeriodRoutes',
      proof: 'commission-postgres.integration.test.ts',
      route: '/api/v1/commission-periods',
    },
  ],
  'crm.ts': [
    {
      call: 'leadConversionRoutes',
      proof: 'crm-postgres.integration.test.ts',
      route: '/api/v1/leads/',
    },
    {
      call: 'leadSourceInquiryRoutes',
      proof: 'crm-read-postgres.integration.test.ts',
      route: '/website-inquiry',
    },
  ],
  'catalog.ts': [
    {
      call: 'workflowRuntimeSourceListRoutes',
      proof: 'workflow-runtime-route-contract.test.ts',
      route: '/api/v1/workflow-sources/employees',
    },
    {
      call: 'workflowRuntimeRebindRoutes',
      proof: 'workflow-runtime-route-contract.test.ts',
      route: 'source-rebind',
    },
    {
      call: 'workflowRuntimeChoiceRoutes',
      proof: 'workflow-runtime-route-contract.test.ts',
      route: '/api/v1/workflow-sources/definitions',
    },
    {
      call: 'workflowRuntimeTaskHistoryRoutes',
      proof: 'workflow-runtime-route-contract.test.ts',
      route: 'workflow-tasks',
    },
  ],
  'documents.ts': [
    {
      call: 'businessDocumentArchiveRoutes',
      proof: 'business-document-route-contract.test.ts',
      route: '/business-documents/archived',
    },
  ],
};
describe('dispatch group inverse source preservation against fixed f3', () => {
  // B2（TD-API-003，行为变更已批）：治理列表 list 调用新增 parsePageFilter(request.query)
  // 分页实参（冻结 f3 基线为单实参/四实参且无 filter）；比对前仅将该已批实参从展开
  // 文本中归一化移除，其余谓词/解析/调用/续行/返回仍逐字节冻结。
  const PAGE_FILTER_ARG =
    /,(?:[^\S\n]*(?:\/\/[^\n]*)?\n)*[^\S\n]*parsePageFilter\(request\.query\)/gu;
  // UI-M2（加性契约已批）：employees.list 的可选 organization 过滤实参块，对拍前剥离。
  // 两条正则均按完整行消费注释，避免把同一注释里的多个 // 拆成多段。
  const ORGANIZATION_ARG =
    /,(?:[^\S\n]*(?:\/\/[^\n]*)?\n)*[^\S\n]*request\.query\?\.organization\s*\?\s*uuid\(request\.query\.organization, 'organization'\)\s*:\s*undefined/gu;
  for (const group of groups)
    it(
      group.name + ' keeps every original predicate, parser, call, continuation and return',
      () => {
        const oldBlock = findAll(old, ts.isTryStatement).sort(
          (a, b) => b.end - b.pos - (a.end - a.pos),
        )[0];
        if (!oldBlock || !ts.isTryStatement(oldBlock)) throw new Error('Frozen dispatch missing');
        const originalRows = group.baselineSpan
          ? [...oldBlock.tryBlock.statements].slice(...group.baselineSpan)
          : undefined;
        const original = originalRows
          ? undefined
          : findAll(
              old,
              (n) =>
                ts.isIfStatement(n) &&
                n.expression.getText(old) === 'dependencies.' + String(group.property),
            )[0];
        if (!originalRows && !original) throw new Error('Frozen group missing');
        const nodes = originalRows ?? (original ? [original] : []);
        let originalText = nodes.map((n) => n.getText(old)).join('\n');
        const bindings = nodes
          .flatMap((node) =>
            findAll(
              node,
              (n) =>
                ts.isVariableDeclaration(n) &&
                !!n.initializer &&
                ts.isAwaitExpression(n.initializer),
            ),
          )
          .map((n) => {
            if (!ts.isVariableDeclaration(n)) throw new Error('Binding missing');
            return n.name.getText(old);
          });
        // D5（ADR-0013，已批新增）：catalogPart1 顶部新增 tenant-settings 分支；展开前
        // 先把该已批分支从源文本剥离再重解析，使冻结绑定的消费顺序保持不变。
        const rawPath = '../src/routes/dispatch/' + group.file;
        const raw = ts.createSourceFile(
          rawPath,
          readFileSync(new URL(rawPath, import.meta.url), 'utf8'),
          ts.ScriptTarget.Latest,
          true,
        );
        const added = findAll(
          raw,
          (n) => ts.isIfStatement(n) && n.expression.getText(raw).includes('tenant-settings'),
        ).sort((a, b) => b.pos - a.pos);
        let source = readFileSync(new URL(rawPath, import.meta.url), 'utf8');
        for (const node of added) source = source.slice(0, node.pos) + source.slice(node.end);
        const current = ts.createSourceFile(rawPath, source, ts.ScriptTarget.Latest, true);
        if (group.file === 'catalog.ts') {
          // Pin every D1 route's capability-scoped grant before removing only new
          // route branches from the frozen-baseline comparison. The task list
          // itself predates D1; only its scope forwarding is additive.
          expect([...source.matchAll(/scopes: grant\.scopes,/gu)]).toHaveLength(5);
          expect([...source.matchAll(/anchors: grant\.anchors,/gu)]).toHaveLength(5);
          const scopedRoutes = [
            ['workflowRuntimeStartRoutes', 'workflow:start'],
            ['workflowRuntimeTaskListRoutes', 'workflow:decide'],
            ['workflowRuntimeSourceListRoutes', 'workflow:start'],
            ['workflowRuntimeDecisionRoutes', 'workflow:decide'],
            ['workflowRuntimeRebindRoutes', 'workflow:decide'],
          ] as const;
          for (const [routeFactory, capability] of scopedRoutes) {
            const routeCalls = findAll(
              current,
              (node) =>
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                node.expression.text === routeFactory,
            );
            expect(routeCalls, `${routeFactory} scope binding`).toHaveLength(1);
            const [routeCall] = routeCalls;
            if (!routeCall) throw new Error(`Missing ${routeFactory} call`);
            const routeBlock = routeCall.parent.getText(current);
            expect(routeBlock).toContain('scopes: grant.scopes');
            expect(routeBlock).toContain('anchors: grant.anchors');
            if (routeFactory === 'workflowRuntimeStartRoutes')
              expect(routeBlock).toContain('parsers: { objectBody, allow, uuid, string, version }');
            if (routeFactory === 'workflowRuntimeTaskListRoutes')
              expect(routeBlock).toContain('parsers: { uuid }');

            const grantStart = source.lastIndexOf(
              'const grant = authorizeQuery(context,',
              routeCall.getStart(current),
            );
            if (grantStart < 0) throw new Error(`Missing grant for ${routeFactory}`);
            expect(
              source.slice(grantStart, routeCall.getStart(current)),
              `${routeFactory} capability`,
            ).toContain(`'${capability}'`);
          }

          const choiceCalls = findAll(
            current,
            (node) =>
              ts.isCallExpression(node) &&
              ts.isIdentifier(node.expression) &&
              node.expression.text === 'workflowRuntimeChoiceRoutes',
          );
          expect(choiceCalls, 'workflow definition choice source grant').toHaveLength(1);
          const [choiceCall] = choiceCalls;
          if (!choiceCall) throw new Error('Missing workflow definition choice route');
          const choiceBranch = findAll(
            current,
            (node) =>
              ts.isIfStatement(node) &&
              node.getText(current).includes('workflowRuntimeChoiceRoutes('),
          )[0] as ts.IfStatement | undefined;
          if (!choiceBranch) throw new Error('Workflow definition choice route branch missing');
          const choiceBranchText = choiceBranch.getText(current);
          expect(choiceBranchText).toContain("'/api/v1/workflow-sources/definitions'");
          expect(choiceBranchText).toContain("authorizeQuery(context, 'workflow:start')");
          expect(
            choiceBranchText.indexOf("authorizeQuery(context, 'workflow:start')"),
          ).toBeLessThan(choiceBranchText.indexOf('workflowRuntimeChoiceRoutes('));
        }
        // D8/J additions are checked by their named route/repository contracts, while this
        // inverse proof continues to pin every original branch. Strip only the exact new branch
        // that calls the reviewed route factory; an unrelated predicate or legacy branch cannot
        // be removed by this normalization.
        const additions = APPROVED_ADDITIONS[group.file] ?? [];
        const additionNodes = additions.map(({ call, proof, route }) => {
          const candidate = findAll(
            current,
            (node) => ts.isIfStatement(node) && node.getText(current).includes(call),
          ).sort((a, b) => a.getText(current).length - b.getText(current).length)[0];
          if (!candidate || !ts.isIfStatement(candidate))
            throw new Error('Approved route addition missing: ' + call);
          expect(current.text).toContain(route);
          expect(
            readFileSync(new URL('./' + proof, import.meta.url), 'utf8').length,
          ).toBeGreaterThan(0);
          return candidate;
        });
        const additionNodesToRemove: ts.Node[] = [...additionNodes];
        if (group.file === 'complaints.ts') {
          for (const { name, factory, routes, proof } of [
            {
              name: 'complaintSourceOptionAttempts',
              factory: 'complaintSourceOptionRoutes',
              routes: ['/api/v1/complaint-customer-options', '/api/v1/complaint-source-options'],
              proof: 'complaint-source-options-route-contract.test.ts',
            },
            {
              name: 'complaintAssignmentOptionAttempts',
              factory: 'complaintAssignmentOptionRoutes',
              routes: ['/api/v1/complaint-assignment-options'],
              proof: 'complaint-assignment-options-route.test.ts',
            },
            {
              name: 'capaWorkAttempts',
              factory: 'capaWorkRoutes',
              routes: ['/api/v1/capa-work'],
              proof: 'fastify/capa-work.test.ts',
            },
          ]) {
            const helper = current.statements.find(
              (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
            );
            if (!helper) throw new Error('Approved complaint attempt helper missing: ' + name);
            const helperText = helper.getText(current);
            expect(helperText).toContain(factory + '(');
            expect(helperText).toContain("request.method !== 'GET'");
            for (const route of routes) expect(helperText.replaceAll('\\', '')).toContain(route);
            const calls = findAll(
              current,
              (node) =>
                ts.isExpressionStatement(node) &&
                node.getText(current) === `yield* ${name}(scope);`,
            );
            expect(calls).toHaveLength(1);
            const [call] = calls;
            if (!call) throw new Error('Approved complaint attempt call missing: ' + name);
            expect(
              readFileSync(new URL('./' + proof, import.meta.url), 'utf8').length,
            ).toBeGreaterThan(0);
            additionNodesToRemove.push(helper, call);
          }
        }
        if (group.file === 'catalog.ts') {
          const historyBinding = findAll(
            current,
            (node) =>
              ts.isVariableDeclaration(node) && node.name.getText(current) === 'taskHistory',
          )[0];
          if (!historyBinding || !ts.isVariableDeclaration(historyBinding))
            throw new Error('Approved workflow task-history matcher missing');
          const declaration = historyBinding.parent.parent;
          if (!ts.isVariableStatement(declaration))
            throw new Error('Task-history matcher statement missing');
          expect(historyBinding.initializer?.getText(current)).toContain('workflow-tasks');
          additionNodesToRemove.push(declaration);

          const rebindBinding = findAll(
            current,
            (node) => ts.isVariableDeclaration(node) && node.name.getText(current) === 'rebind',
          )[0];
          if (!rebindBinding || !ts.isVariableDeclaration(rebindBinding))
            throw new Error('Approved source-rebind matcher missing');
          expect(rebindBinding.initializer?.getText(current)).toContain(
            '^\\/api\\/v1\\/workflow-tasks\\/([0-9a-f-]+)\\/source-rebind$',
          );
          expect(rebindBinding.initializer?.getText(current)).toContain('.exec(request.pathname)');
          const rebindDeclaration = rebindBinding.parent.parent;
          if (!ts.isVariableStatement(rebindDeclaration))
            throw new Error('Source-rebind matcher statement missing');
          additionNodesToRemove.push(rebindDeclaration);
        }
        let sourceWithoutApprovedAdditions = source;
        for (const node of additionNodesToRemove.sort((a, b) => b.pos - a.pos))
          sourceWithoutApprovedAdditions =
            sourceWithoutApprovedAdditions.slice(0, node.pos) +
            sourceWithoutApprovedAdditions.slice(node.end);
        if (group.file === 'commercial.ts') {
          sourceWithoutApprovedAdditions = omitFieldPilotProperty(
            sourceWithoutApprovedAdditions,
            'requireFieldPilot',
            `requireFieldPilot: async () => {
              if (!(await dependencies.tenantSettings?.canUseFieldQuotePilot(context.actor)))
                throw new DomainError('forbidden', '当前账号未获场地报价试点权限');
            }`,
          );
        }
        const currentWithoutApprovedAdditions = ts.createSourceFile(
          rawPath,
          sourceWithoutApprovedAdditions,
          ts.ScriptTarget.Latest,
          true,
        );
        if (group.file === 'commercial.ts') {
          expect(currentWithoutApprovedAdditions.text).toMatch(/expectedVersion,\s*idempotency,/u);
          expect(
            readFileSync(
              new URL('./technical-solution-route-contract.test.ts', import.meta.url),
              'utf8',
            ).length,
          ).toBeGreaterThan(0);
          expect(
            readFileSync(new URL('./quote-write-contract.test.ts', import.meta.url), 'utf8').length,
          ).toBeGreaterThan(0);
        }
        if (group.file === 'catalog.ts')
          expect([
            ...currentWithoutApprovedAdditions.text.matchAll(/scopes: grant\.scopes,/gu),
          ]).toHaveLength(3);
        let expanded = expand(currentWithoutApprovedAdditions, group.symbol, bindings);
        if (group.file === 'employees.ts') {
          expect([...expanded.matchAll(ORGANIZATION_ARG)]).toHaveLength(1);
          expanded = expanded.replace(ORGANIZATION_ARG, '');
        }
        if (group.file === 'organizations.ts') {
          expect([...expanded.matchAll(PAGE_FILTER_ARG)]).toHaveLength(1);
          expanded = expanded.replace(PAGE_FILTER_ARG, '');
        }
        if (group.file === 'shipments.ts') {
          originalText = removeShipmentRequestBranch(originalText);
          expanded = removeShipmentRequestBranch(expanded);
        }
        expanded = normalizeApprovedDispatchSource(group.file, expanded);
        if (group.file === 'shipments.ts') {
          // ops1-5: only the exact POD key produced by the legacy receipt form is accepted.
          const trackingKey =
            /shipmentTrackingKey\(\s*string\(body\.idempotencyKey, 'idempotencyKey'\),\s*trackCommand\[1\],\s*trackCommand\[2\],?\s*\)/gu;
          expect([...expanded.matchAll(trackingKey)]).toHaveLength(1);
          expanded = expanded.replace(
            trackingKey,
            "assertStableCode(string(body.idempotencyKey, 'idempotencyKey'))",
          );
        }
        expect(firstDifference(tokens(expanded), tokens(originalText))).toBeNull();
        expect(bindings).toHaveLength(0);
      },
    );
  it('B2 pagination forwards the parsed page filter in list attempts (TD-API-003)', () => {
    expect(parse('../src/routes/dispatch/organizations.ts').text).toMatch(
      /\.list\([^)]*parsePageFilter\(request\.query\)/u,
    );
    expect(parse('../src/routes/dispatch/employees.ts').text).toMatch(
      /\.list\([^)]*peopleFilter\(request\.query, false, fields\)/u,
    );
    expect(parse('../src/people-filter.ts').text).toContain('const page = parsePageFilter(query)');
  });
});

it('proof normalization preserves value grouping, type hierarchy and array holes', () => {
  expect(tokens('type X=(string);')).toEqual(tokens('type X=string;'));
  expect(tokens("type X=('a'|'b')[];")).not.toEqual(tokens("type X='a'|'b'[];"));
  expect(tokens('const x=a*(b+c);')).not.toEqual(tokens('const x=a*b+c;'));
  expect(tokens("const x=['a',,];")).not.toEqual(tokens("const x=['a',];"));
});

function declaration(file: ts.SourceFile, name: string) {
  const fn = file.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body)
    throw new Error('Function missing: ' + name);
  return fn;
}
it('composition covers every frozen business statement exactly once in original order', () => {
  const frozenTry = findAll(old, ts.isTryStatement).sort(
    (a, b) => b.end - b.pos - (a.end - a.pos),
  )[0];
  if (!frozenTry || !ts.isTryStatement(frozenTry)) throw new Error('Frozen root missing');
  const rows = [...frozenTry.tryBlock.statements];
  const ordered = groups
    .map((g) => {
      const at = rows.findIndex(
        (n) =>
          ts.isIfStatement(n) && n.expression.getText(old) === 'dependencies.' + String(g.property),
      );
      const span: [number, number] = g.baselineSpan ?? [at, at + 1];
      return { ...g, span };
    })
    .sort((a, b) => a.span[0] - b.span[0]);
  expect(
    ordered.flatMap((g) => Array.from({ length: g.span[1] - g.span[0] }, (_x, i) => g.span[0] + i)),
  ).toEqual(Array.from({ length: 114 }, (_x, i) => 20 + i));
  const composition = parse('../src/routes/dispatch/business.ts'),
    fn = declaration(composition, 'businessAttempts');
  expect(fn.asteriskToken).toBeDefined();
  expect(fn.body?.statements.map((n) => n.getText(composition).replaceAll(/\s/gu, ''))).toEqual(
    ordered.map((g) => 'yield*' + g.symbol + '(scope);'),
  );
  for (const g of ordered) {
    const imp = composition.statements.find(
      (n) =>
        ts.isImportDeclaration(n) &&
        ts.isStringLiteral(n.moduleSpecifier) &&
        n.moduleSpecifier.text === './' + g.file,
    );
    if (!imp || !ts.isImportDeclaration(imp)) throw new Error('Group import missing');
    expect(imp.importClause?.namedBindings?.getText(composition).replaceAll(/\s/gu, '')).toBe(
      '{' + g.symbol + '}',
    );
  }
});
it('root authentication, errors, lifecycle, completion and acceptance modes inverse-expand to fixed f3', () => {
  const current = parse('../src/app.ts'),
    fn = declaration(current, 'buildApp'),
    original = declaration(old, 'buildApp');
  const loops = findAll(fn, ts.isForOfStatement);
  expect(loops).toHaveLength(1);
  const loop = loops[0];
  if (!loop) throw new Error('Root loop missing');
  const scaffold = `for (const pending of businessAttempts({request,dependencies,context,correlationId,securedAuthContext,})) {
 if(pending.kind==='immediate')return pending.value;
 if(pending.accept==='always')return pending.project(await pending.pending);
 const response=pending.project(await pending.pending);
 if(pending.accept==='truthy'){if(response)return response;}else if(response!==null)return response;
 }`;
  expect(firstDifference(tokens(loop.getText(current)), tokens(scaffold))).toBeNull();
  const oldTry = findAll(original, ts.isTryStatement)[0];
  if (!oldTry || !ts.isTryStatement(oldTry)) throw new Error('Original try missing');
  const middle = [...oldTry.tryBlock.statements]
    .slice(20, 134)
    .map((n) => n.getText(old))
    .join('\n');
  const tail = fn.body?.statements.at(-1);
  if (!tail) throw new Error('Completion invocation missing');
  expect(
    firstDifference(
      tokens(tail.getText(current)),
      tokens(
        'return completeApplication(application,dependencies,security,telemetry,browserSession);',
      ),
    ),
  ).toBeNull();
  const completion = parse('../src/application-completion.ts'),
    complete = declaration(completion, 'completeApplication');
  expect(complete.parameters.map((p) => p.name.getText(completion))).toEqual([
    'application',
    'dependencies',
    'security',
    'telemetry',
    'browserSession',
  ]);
  const completionBody = complete.body?.statements.map((n) => n.getText(completion)).join('\n');
  if (!completionBody) throw new Error('Completion missing');
  // A1（TD-SEC-011，行为变更已批）：try 内新增 MUST_CHANGE 会话门 if 语句；比对前仅
  // 从展开文本中删除该已批语句（注释不入 AST token），其余须逐 token 逆展开等于冻结 f3。
  const gate = findAll(fn, ts.isIfStatement).find(
    (node): node is ts.IfStatement =>
      ts.isIfStatement(node) &&
      node.expression.getText(current).includes("credentialState === 'MUST_CHANGE'"),
  );
  if (!gate) throw new Error('Approved A1 must-change gate missing');
  // U3-COM-2（ADR-0015 接线，主协调已批）：try 内新增 Fastify 路由组挂载 if 语句；
  // 比对前同样从展开文本中删除该已批语句，其余逐 token 等于冻结 f3。
  const fastifyMount = findAll(fn, ts.isIfStatement).find(
    (node): node is ts.IfStatement =>
      ts.isIfStatement(node) &&
      node.thenStatement.getText(current).includes('dispatchFastifyRouteGroup'),
  );
  if (!fastifyMount) throw new Error('Approved U3-COM-2 fastify mount missing');
  const ledgerMounts = findAll(fn, ts.isIfStatement).filter(
    (node): node is ts.IfStatement =>
      ts.isIfStatement(node) &&
      node.expression.getText(current) === "request.pathname.startsWith('/api/v1/business-data/')",
  );
  expect(ledgerMounts).toHaveLength(1);
  const ledgerMount = ledgerMounts[0];
  if (!ledgerMount) throw new Error('Business data mount missing');
  // Only the approved additive route is excluded; all existing auth and dispatch tokens stay frozen.
  expect(
    firstDifference(
      tokens(ledgerMount.getText(current)),
      tokens(
        "if (request.pathname.startsWith('/api/v1/business-data/')) return await dispatchBusinessData(request, dependencies.businessData, context, correlationId);",
      ),
    ),
  ).toBeNull();
  expect(ledgerMount.getStart(current)).toBeGreaterThan(gate.end);
  expect(ledgerMount.end).toBeLessThan(fastifyMount.getStart(current));
  // TD-API-004（主协调已批，行为变更）：catch 内新增未预期异常日志语句——此前 catch 直接
  // 丢弃 cause，生产上的 500 无任何可诊断记录。比对前同样从展开文本中删除该已批语句，
  // 其余逐 token 等于冻结 f3。只允许这一条：catch 的响应信封与状态码映射保持冻结原样。
  const failureLog = findAll(fn, ts.isExpressionStatement).find(
    (node): node is ts.ExpressionStatement =>
      ts.isExpressionStatement(node) && node.getText(current).startsWith('recordRequestFailure('),
  );
  if (!failureLog) throw new Error('Approved TD-API-004 failure log missing');
  if (!fn.body) throw new Error('Current root missing');
  const expanded = omitFieldPilotProperty(
    fn.body.getText(current),
    'fieldQuotePilot',
    `fieldQuotePilot: (actor: typeof context.actor) =>
      Object.hasOwn(dependencies, 'tenantSettings')
        ? dependencies.tenantSettings?.canUseFieldQuotePilot(actor)
        : undefined`,
  )
    .replace(loop.getText(current), middle)
    .replace(tail.getText(current), completionBody)
    .replace(gate.getText(current), '')
    .replace(ledgerMount.getText(current), '')
    .replace(fastifyMount.getText(current), '')
    .replace(failureLog.getText(current), '');
  expect(firstDifference(tokens(expanded), tokens(original.body?.getText(old) ?? ''))).toBeNull();
  expect(fn.parameters.map((p) => tokens(p.getText(current)))).toEqual(
    original.parameters.map((p) => tokens(p.getText(old))),
  );
});
