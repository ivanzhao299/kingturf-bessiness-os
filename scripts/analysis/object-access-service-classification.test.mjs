import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const gate = resolve('scripts/analysis/service-boundary-gate.mjs');
const base = {
  'apps/api/src/routes/types.ts': 'export function defineRoute<T>(route: T): T { return route; }',
  'apps/api/tsconfig.json':
    '{"compilerOptions":{"target":"ES2023","module":"NodeNext","moduleResolution":"NodeNext","allowImportingTsExtensions":true,"strict":true}}',
  'apps/api/src/a-repositories.ts': 'export class ARepository { read() { return 1; } }',
  'apps/api/src/b-repositories.ts': 'export class BRepository { write() { return 2; } }',
  'packages/domain/src/index.ts':
    'export type ObjectAccessAuthorizer = { authorize(objectId: string): Promise<boolean> };',
};
function run(appSource, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kingturf-object-access-gate-'));
  try {
    const files = {
      ...base,
      'apps/api/src/app.ts': appSource,
      ...extra,
    };
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return spawnSync(process.execPath, [gate, '--root', root, '--inventory'], {
      encoding: 'utf8',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('accepts only canonical domain ObjectAccessAuthorizer as a cross-cutting service port', () => {
  const result = run(`import type { ARepository } from './a-repositories.ts';
import type { BRepository } from './b-repositories.ts';
import type { ObjectAccessAuthorizer } from '../../../packages/domain/src/index.ts';
export type ApiDependencies = Readonly<{ a: ARepository; b: BRepository; objectAccess?: ObjectAccessAuthorizer }>;
`);
  assert.equal(result.status, 0, result.stderr);
});

test('rejects a lookalike authorization port declared outside the canonical domain contract', () => {
  const result = run(
    `import type { ARepository } from './a-repositories.ts';
import type { BRepository } from './b-repositories.ts';
import type { ObjectAccessAuthorizer } from './object-access.ts';
export type ApiDependencies = Readonly<{ a: ARepository; b: BRepository; objectAccess?: ObjectAccessAuthorizer }>;
`,
    {
      'apps/api/src/object-access.ts':
        'export type ObjectAccessAuthorizer = { authorize(objectId: string): Promise<boolean> };',
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid objectAccess authorization service port/u);
});
