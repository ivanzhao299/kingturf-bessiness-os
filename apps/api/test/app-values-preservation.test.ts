import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { mutationDto } from '../src/app-values.js';
import type { AuthorizationContext } from '@kingturf/domain';
// A-F1（A1-P3-1/2、A2-F4①，第四/五/七次人裁授权）：fixture 基线已按已批行为变更重钉（calendarDate 回验/uuid 归一/credentials authorizeOneOf）。

function declarations(path: string, exportedOnly: boolean) {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = new Map<string, string[]>();
  const tokens = (node: ts.Node) => {
    const result: string[] = [];
    const visit = (current: ts.Node) => {
      const children = current.getChildren(file);
      if (children.length) children.forEach(visit);
      else if (current.getText(file)) result.push(current.getText(file));
    };
    visit(node);
    return result.filter((token, index) => !(token === ',' && result[index + 1] === ')'));
  };
  for (const node of file.statements) {
    if (
      exportedOnly &&
      (!ts.canHaveModifiers(node) ||
        !ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
    )
      continue;
    if (ts.isVariableStatement(node)) {
      expect(node.declarationList.flags & ts.NodeFlags.Const).toBeTruthy();
      for (const declaration of node.declarationList.declarations)
        found.set(declaration.name.getText(file), tokens(declaration));
    } else if (ts.isTypeAliasDeclaration(node) && node.name.text.startsWith('Risk'))
      found.set(node.name.text, tokens(node.type));
  }
  return found;
}
it('moves every original pure parser/projection declaration without body, type, literal or order changes', () => {
  const old = declarations('./fixtures/app-batch4-f3.ts.fixture', false);
  const current = declarations('../src/app-values.ts', true);
  expect([...current].filter(([name]) => name !== 'mutationDto')).toEqual(
    [...old].filter(([name]) => name !== 'mutationDto'),
  );
  const variable = (path: string, name: string) => {
    const file = ts.createSourceFile(
      path,
      readFileSync(new URL(path, import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const statement of file.statements)
      if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (declaration.name.getText(file) === name) return { file, declaration };
    throw new Error('Missing declaration ' + name);
  };
  const oldMutation = variable('./fixtures/app-batch4-f3.ts.fixture', 'mutationDto');
  const currentMutation = variable('../src/app-values.ts', 'mutationDto');
  const arrow = (node: ts.VariableDeclaration): ts.ArrowFunction => {
    if (!node.initializer || !ts.isArrowFunction(node.initializer))
      throw new Error('Expected arrow initializer');
    return node.initializer;
  };
  const oldArrow = arrow(oldMutation.declaration);
  const currentArrow = arrow(currentMutation.declaration);
  if (!ts.isBlock(oldArrow.body) || !ts.isBlock(currentArrow.body))
    throw new Error('Expected block bodies');
  const oldReturn = oldArrow.body.statements[1];
  const visible = currentArrow.body.statements[1];
  if (
    !oldReturn ||
    !ts.isReturnStatement(oldReturn) ||
    !oldReturn.expression ||
    !visible ||
    !ts.isVariableStatement(visible)
  )
    throw new Error('Original mutation projection missing');
  const visibleValue = visible.declarationList.declarations[0]?.initializer;
  if (!visibleValue) throw new Error('Projected response initializer missing');
  const printer = ts.createPrinter({ removeComments: true });
  expect(printer.printNode(ts.EmitHint.Expression, visibleValue, currentMutation.file)).toBe(
    printer.printNode(ts.EmitHint.Expression, oldReturn.expression, oldMutation.file),
  );
  // D8/J10 named addition: carry only a data-property command receipt through an otherwise
  // unchanged read-field projection; null/full-read behavior and all old parser declarations stay frozen.
  expect(
    currentArrow.body.statements
      .slice(2)
      .map((statement) =>
        printer.printNode(ts.EmitHint.Unspecified, statement, currentMutation.file),
      ),
  ).toEqual([
    'if (visible === value)\n    return visible;',
    "const receipt: unknown = Object.getOwnPropertyDescriptor(value, 'receiptId')?.value;",
    "return withCommandReceipt(visible, typeof receipt === 'string' ? receipt : undefined);",
  ]);
});

it('retains all public HTTP types and the canonical injected repository contract', () => {
  const types = (paths: readonly string[]) => {
    const entries: [string, string][] = [];
    for (const path of paths) {
      const file = ts.createSourceFile(
        path,
        readFileSync(new URL(path, import.meta.url), 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      for (const node of file.statements)
        if (
          ts.isTypeAliasDeclaration(node) &&
          (node.name.text === 'Json' || node.name.text.startsWith('Api'))
        )
          entries.push([
            node.name.text,
            ts
              .createPrinter({ removeComments: true })
              .printNode(ts.EmitHint.Unspecified, node.type, file),
          ]);
    }
    return Object.fromEntries(entries);
  };
  const current = types(['../src/app.ts', '../src/api-types.ts']);
  const old = types(['./fixtures/app-batch4-f3.ts.fixture']);
  const currentWithoutApprovedDependencies = { ...current };
  const dep = currentWithoutApprovedDependencies.ApiDependencies;
  if (typeof dep !== 'string') throw new Error('ApiDependencies contract missing');
  const approved = [
    /\n\s*businessData\?: import\('\.\/business-data\/repository\.ts'\)\.BusinessDataRepository;/u,
    /\n\s*workbenchLogin\?: WorkbenchLoginService;/u,
    /\n\s*objectAccess\?: ObjectAccessAuthorizer;/u,
    /\n\s*quoteApprovalTasks\?: PostgresQuoteApprovalTaskRepository;/u,
    /\n\s*businessDocumentArchive\?: PostgresBusinessDocumentArchiveRepository;/u,
  ];
  let normalized = dep;
  for (const declaration of approved) {
    expect([...normalized.matchAll(new RegExp(declaration.source, 'gu'))]).toHaveLength(1);
    normalized = normalized.replace(declaration, '');
  }
  currentWithoutApprovedDependencies.ApiDependencies = normalized;
  expect(currentWithoutApprovedDependencies).toEqual(old);
});

it('D8/J10 mutation receipts remain visible without widening fields; accessor receipts cannot leak', () => {
  const actor = {
    employeeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    companyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  };
  const context = (fields: readonly string[] | null | undefined): AuthorizationContext => ({
    actor,
    permissions: new Map(
      fields === undefined ? [] : [['customer:read', { scopes: ['COMPANY'], fields }]],
    ),
  });
  const original = {
    id: 'object-1',
    name: 'visible',
    secret: 'private',
    version: 3,
    receiptId: 'audit-event-1',
  };
  const projected = mutationDto(original, context(['name']), 'customer:read');
  expect(projected).toEqual({ id: 'object-1', name: 'visible', receiptId: 'audit-event-1' });
  expect(Object.getOwnPropertyDescriptor(projected, 'receiptId')).toMatchObject({
    enumerable: true,
    writable: false,
    value: 'audit-event-1',
  });
  expect(Reflect.set(projected, 'receiptId', 'forged')).toBe(false);
  expect(projected.receiptId).toBe('audit-event-1');
  expect(projected).not.toHaveProperty('secret');

  const noReceipt = mutationDto(
    { id: 'object-2', version: 4, secret: 'private' },
    context(undefined),
    'customer:read',
  );
  expect(noReceipt).toEqual({ id: 'object-2', version: 4 });
  expect(noReceipt).not.toHaveProperty('receiptId');

  const getter = vi.fn(() => 'forged-event');
  const accessorResult = Object.defineProperty({ id: 'object-3', name: 'visible' }, 'receiptId', {
    enumerable: false,
    get: getter,
  });
  expect(mutationDto(accessorResult, context(['name']), 'customer:read')).toEqual({
    id: 'object-3',
    name: 'visible',
  });
  expect(getter).not.toHaveBeenCalled();
});
