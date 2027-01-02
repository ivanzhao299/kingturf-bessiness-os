import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

export const coverageRoots = Object.freeze([
  'apps/api',
  'apps/web',
  'packages/config',
  'packages/database',
  'packages/domain',
  'packages/types',
  // ADR-0014/U1：组件基座包纳入覆盖率度量（第七根；tsx 同为生产运行时源）。
  'packages/ui',
]);

export const coverageToolVersions = Object.freeze({ vitest: '5.1.2', provider: '5.1.2' });

const slash = (value) => value.split(sep).join('/');
export const sourceHash = (value) => createHash('sha256').update(value).digest('hex');
// ADR-0014/U1：.tsx 与 .ts 同为受测运行时源（排除口径一致）。
const runtimeSource = (path) =>
  /\.tsx?$/u.test(path) && !path.endsWith('.d.ts') && !/\.(?:test|spec)\.tsx?$/u.test(path);

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    assert(
      !entry.isSymbolicLink(),
      'production source symlinks require an explicit inventory review',
    );
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

export function productionInventory(root) {
  const canonicalRoot = realpathSync(root);
  return coverageRoots.flatMap((owner) => {
    const sources = walk(resolve(canonicalRoot, owner, 'src'));
    // ADR-0014/U1 覆盖率范围评审：.tsx 为组件层显式批准的运行时扩展（jsx react-jsx + preact），
    // 其余新扩展仍 fail-closed。
    assert(
      sources.every((path) => !/\.[cm]?[jt]sx?$/u.test(path) || /\.tsx?$/u.test(path)),
      'new runtime extension requires a coverage scope review; it must not be silently omitted',
    );
    return sources
      .filter(runtimeSource)
      .sort()
      .map((absolute) => {
        const path = slash(relative(canonicalRoot, absolute));
        return {
          path,
          owner,
          hash: sourceHash(readFileSync(absolute)),
          repository:
            owner === 'apps/api' &&
            (/(?:^|\/)repositories\.[cm]?[jt]s$/u.test(path) ||
              /-repositories\.[cm]?[jt]s$/u.test(path) ||
              path.startsWith('apps/api/src/repositories/')),
        };
      });
  });
}

export function isPureTypeSource(source) {
  const { outputText, diagnostics } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
    reportDiagnostics: true,
  });
  assert(
    !diagnostics.some((entry) => entry.category === ts.DiagnosticCategory.Error),
    'invalid source cannot be classified as pure type',
  );
  const emitted = ts.createSourceFile('emitted.js', outputText, ts.ScriptTarget.Latest, true);
  return emitted.statements.every(
    (statement) =>
      ts.isEmptyStatement(statement) ||
      (ts.isExportDeclaration(statement) &&
        !statement.moduleSpecifier &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length === 0),
  );
}

// Istanbul's line semantics: statements starting on the same line share the maximum hit count.
// A multi-line statement is not a hit for every line in its source span.
export function executableLines(data) {
  assert(data && typeof data === 'object' && !Array.isArray(data), 'missing file coverage');
  const statements = data.statementMap;
  const hits = data.s;
  assert(statements && hits && typeof statements === 'object' && typeof hits === 'object');
  assert(!Array.isArray(statements) && !Array.isArray(hits), 'coverage maps must be records');
  assert.deepEqual(Object.keys(statements).sort(), Object.keys(hits).sort());
  const lines = new Map();
  for (const [id, statement] of Object.entries(statements)) {
    const line = statement?.start?.line;
    const count = hits[id];
    assert(Number.isSafeInteger(line) && line > 0, 'invalid executable line');
    assert(Number.isSafeInteger(count) && count >= 0, 'invalid execution count');
    lines.set(line, Math.max(lines.get(line) ?? 0, count));
  }
  return {
    covered: [...lines.values()].filter((count) => count > 0).length,
    total: lines.size,
  };
}

export function validateLocations(data, source) {
  const lines = source.split(/\r?\n/u);
  for (const statement of Object.values(data.statementMap)) {
    const { start, end } = statement;
    for (const position of [start, end]) {
      assert(position && Number.isSafeInteger(position.line), 'invalid statement line');
      assert(position.line > 0 && position.line <= lines.length, 'statement line outside source');
    }
    // The V8 source-map remapper uses Infinity for an end-of-line column.
    // JSON serializes it as null. Start positions must still be explicit.
    const endColumn = end.column === null ? lines[end.line - 1].length : end.column;
    for (const [line, column] of [
      [start.line, start.column],
      [end.line, endColumn],
    ]) {
      assert(Number.isSafeInteger(column), 'invalid statement column');
      assert(column >= 0 && column <= lines[line - 1].length, 'statement column outside source');
    }
    assert(
      end.line > start.line || (end.line === start.line && endColumn >= start.column),
      'reversed statement range',
    );
  }
}

function reexportLineCount(source) {
  const module = ts.createSourceFile('reexports.ts', source, ts.ScriptTarget.Latest, true);
  const declarations = module.statements.filter(
    (node) => ts.isExportDeclaration(node) && node.moduleSpecifier,
  );
  if (declarations.length !== module.statements.length) return 0;
  return new Set(
    declarations
      .filter((node) => !node.isTypeOnly)
      .map((node) => module.getLineAndCharacterOfPosition(node.getStart(module)).line),
  ).size;
}

function ownedPath(root, owner, value) {
  assert(typeof value === 'string' && isAbsolute(value), 'report path must be absolute');
  const path = slash(relative(realpathSync(root), realpathSync(value)));
  assert(path.startsWith(owner + '/src/'), 'foreign or wrong-owner coverage');
  return path;
}

export function summarizeReports(root, inventory, reports) {
  assert.deepEqual(
    Object.keys(reports).sort(),
    [...coverageRoots].sort(),
    'missing package report',
  );
  const expected = new Map(inventory.map((file) => [file.path, file]));
  assert.equal(expected.size, inventory.length, 'duplicate production inventory');
  const files = new Map();
  for (const owner of coverageRoots) {
    const report = reports[owner];
    assert(
      report && typeof report === 'object' && !Array.isArray(report),
      'invalid package report',
    );
    for (const [key, value] of Object.entries(report)) {
      const path = ownedPath(root, owner, key);
      assert.equal(ownedPath(root, owner, value.path), path, 'coverage key/path mismatch');
      assert(expected.has(path), 'coverage outside the production inventory');
      assert.equal(expected.get(path).owner, owner);
      assert(!files.has(path), 'duplicate reported production file');
      const source = readFileSync(resolve(root, path), 'utf8');
      assert.equal(sourceHash(source), expected.get(path).hash);
      const counts = executableLines(value);
      validateLocations(value, source);
      if (counts.total === 0 && !isPureTypeSource(source)) {
        // Vitest 5 drops re-export declarations from statementMap. Retain their
        // executable lines as uncovered when the report has no counters for them.
        counts.total = reexportLineCount(source);
        assert(
          counts.total > 0,
          'executable production source cannot disappear as an empty coverage map',
        );
      }
      files.set(path, counts);
    }
  }
  assert.equal(files.size, expected.size, 'missing unimported production source coverage');
  for (const path of expected.keys()) assert(files.has(path), 'missing production file');
  const sum = (select) => {
    let covered = 0;
    let total = 0;
    for (const file of inventory) {
      if (!select(file)) continue;
      const counts = files.get(file.path);
      covered += counts.covered;
      total += counts.total;
    }
    assert(Number.isSafeInteger(covered) && Number.isSafeInteger(total));
    return { covered, total };
  };
  return {
    overall: sum(() => true),
    domain: sum((file) => file.owner === 'packages/domain'),
    repositories: sum((file) => file.repository),
    packages: Object.fromEntries(
      coverageRoots.map((owner) => [owner, sum((file) => file.owner === owner)]),
    ),
    files: Object.fromEntries(files),
  };
}

export function atLeastRatio(actual, required) {
  for (const value of [actual, required]) {
    assert(Number.isSafeInteger(value.covered) && Number.isSafeInteger(value.total));
    assert(value.total > 0 && value.covered >= 0 && value.covered <= value.total);
  }
  return (
    BigInt(actual.covered) * BigInt(required.total) >=
    BigInt(required.covered) * BigInt(actual.total)
  );
}

export const coverageTargets = Object.freeze({
  overall: { covered: 75, total: 100 },
  domain: { covered: 90, total: 100 },
  repositories: { covered: 70, total: 100 },
});

export function coverageDeficits(summary, baseline) {
  const failures = [];
  for (const [group, target] of Object.entries(coverageTargets)) {
    if (!atLeastRatio(summary[group], target)) failures.push(group + ': target not met');
    if (baseline && !atLeastRatio(summary[group], baseline[group]))
      failures.push(group + ': baseline decreased');
  }
  return failures;
}

// expected is minted in memory before this invocation launches Vitest, not reconstructed
// from a report found on disk. Each package owns a previously absent output directory.
export function validateRunManifest(manifest, expected, inventory, reportsDirectory) {
  return validateExecutedCoverage(manifest, expected, inventory, reportsDirectory, coverageRoots);
}

// The native full entry above still requires all seven actual process executions.
// The incremental caller must separately prove the complementary historical package set.
export function validateExecutedCoverage(
  manifest,
  expected,
  inventory,
  reportsDirectory,
  executedOwners,
) {
  assert(
    Array.isArray(executedOwners) &&
      new Set(executedOwners).size === executedOwners.length &&
      executedOwners.every((owner) => coverageRoots.includes(owner)),
    'invalid current execution owners',
  );
  assert.equal(manifest.schemaVersion, 1);
  for (const key of ['runId', 'head', 'inventoryHash', 'startedAtMs'])
    assert.equal(manifest[key], expected[key], 'coverage provenance mismatch: ' + key);
  assert.deepEqual(manifest.versions, expected.versions);
  assert.deepEqual(manifest.versions, coverageToolVersions, 'unsupported coverage tool versions');
  assert.equal(manifest.inventoryHash, sourceHash(JSON.stringify(inventory)));
  assert(Number.isSafeInteger(manifest.finishedAtMs));
  assert(manifest.finishedAtMs >= manifest.startedAtMs);
  assert.deepEqual(
    manifest.packages.map((entry) => entry.owner).sort(),
    [...executedOwners].sort(),
    'missing or duplicate package execution',
  );
  for (const entry of manifest.packages) {
    assert.equal(entry.runId, expected.runId, 'old package report');
    assert.equal(entry.exit, 0, 'coverage requires actual successful package completion');
    assert.equal(entry.signal, null, 'interrupted coverage is not a result');
    assert.equal(entry.groupDrained, true, 'owned process group drain was not verified');
    assert.equal(entry.forcedCleanup, false, 'successful leader left live descendants');
    assert.equal(entry.aborted, false, 'cancelled coverage is not a result');
    assert(Number.isSafeInteger(entry.startedAtMs) && Number.isSafeInteger(entry.finishedAtMs));
    assert(entry.startedAtMs >= expected.startedAtMs);
    assert(entry.finishedAtMs >= entry.startedAtMs && entry.finishedAtMs <= manifest.finishedAtMs);
    const wanted = resolve(
      reportsDirectory,
      entry.owner.replaceAll('/', '-'),
      'coverage-final.json',
    );
    assert.equal(realpathSync(entry.report), realpathSync(wanted), 'wrong run or package report');
    const stat = statSync(wanted);
    assert(stat.size > 0 && stat.mtimeMs >= entry.startedAtMs, 'empty or old report timestamp');
    assert.equal(sourceHash(readFileSync(wanted)), entry.reportHash, 'coverage report changed');
  }
}
