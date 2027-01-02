import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  coverageRoots,
  coverageToolVersions,
  coverageDeficits,
  productionInventory,
  sourceHash,
  summarizeReports,
  validateRunManifest,
} from './coverage-inventory.mjs';
import { runOwned } from './coverage-process.mjs';
import { checkCoverageExemptions } from './coverage-exemptions.mjs';
import { loadAdmission } from './kt-coverage-admission.mjs';
import { acceptHistorical, aggregateIncremental } from './kt-coverage-aggregate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Set only from the first real six-package measurement; never auto-update a baseline.
const baselineDigest = '73bf74135208cdba109401f2d37507ac81ac7ba03cd9beb497feec849bc6a8ed';
const mode = process.argv[2];
assert(['measure', 'check'].includes(mode), 'use coverage-run.mjs measure|check');
const controller = new AbortController();
const handlers = new Map(
  ['SIGINT', 'SIGTERM'].map((signal) => [
    signal,
    () => controller.abort(Error('coverage interrupted')),
  ]),
);
for (const [signal, handler] of handlers) process.on(signal, handler);
const head = () =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const version = (name) =>
  JSON.parse(readFileSync(resolve(root, 'node_modules', name, 'package.json'), 'utf8')).version;

async function run(args, cwd) {
  controller.signal.throwIfAborted();
  const result = await runOwned('pnpm', args, {
    cwd,
    env: { ...process.env, NODE_ENV: 'test' },
    signal: controller.signal,
    onSpawn: (child) => {
      console.log(
        JSON.stringify({
          event: 'coverage-child-owned',
          group: child.pid,
          owner: relative(root, cwd) || 'guard',
        }),
      );
    },
  });
  assert(
    !result.forcedCleanup,
    'coverage leader left live descendants; inspect retained PG fixtures',
  );
  controller.signal.throwIfAborted();
  return result;
}

async function collect() {
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(),
    '',
    'coverage must start from a committed clean test/config/runner/dependency snapshot',
  );
  assert.equal(process.env.NODE_ENV, 'test', 'coverage requires NODE_ENV=test and guarded test DB');
  assert(process.env.DATABASE_URL, 'coverage requires DATABASE_URL for the existing test guard');
  const inventory = productionInventory(root);
  checkCoverageExemptions(root, inventory);
  const guard = await run(['ci:database:guard'], root);
  assert.equal(guard.exit, 0, 'coverage test database guard failed');
  const expected = {
    runId: randomUUID(),
    head: head(),
    inventoryHash: sourceHash(JSON.stringify(inventory)),
    startedAtMs: Date.now(),
    versions: { vitest: version('vitest'), provider: version('@vitest/coverage-v8') },
  };
  assert.deepEqual(
    expected.versions,
    coverageToolVersions,
    'unsupported installed coverage tool versions',
  );
  const directory = resolve(root, 'coverage', 'run-' + expected.runId);
  mkdirSync(resolve(root, 'coverage'), { recursive: true });
  mkdirSync(directory); // Exclusive new run: never reuse a previous report directory.
  writeFileSync(
    resolve(directory, 'start.json'),
    JSON.stringify({ ...expected, inventory }, null, 2),
  );
  const manifest = { schemaVersion: 1, ...expected, packages: [] };
  // PR-only, exact trusted evidence. A missing/invalid/changed proof takes the unchanged native full path.
  const admission =
    mode === 'check' ? acceptHistorical(root, inventory, loadAdmission(root)) : null;
  const executedOwners = admission ? admission.run : coverageRoots;
  const reports = {};
  for (const owner of executedOwners) {
    const output = resolve(directory, owner.replaceAll('/', '-'));
    assert(!existsSync(output), 'package output must not exist before its real execution');
    const result = await run(
      [
        'exec',
        'vitest',
        'run',
        '--coverage.enabled',
        '--coverage.provider=v8',
        '--coverage.allowExternal=false',
        '--coverage.include=src/**/*.ts',
        '--coverage.include=src/**/*.tsx',
        '--coverage.exclude=src/**/*.test.ts',
        '--coverage.exclude=src/**/*.test.tsx',
        '--coverage.exclude=src/**/*.spec.ts',
        '--coverage.exclude=src/**/*.spec.tsx',
        '--coverage.exclude=src/**/*.d.ts',
        '--coverage.reporter=json',
        '--coverage.reportsDirectory=' + output,
      ],
      resolve(root, owner),
    );
    assert.equal(result.exit, 0, 'coverage package failed: ' + owner);
    assert.equal(result.signal, null, 'coverage package interrupted: ' + owner);
    const report = resolve(output, 'coverage-final.json');
    const bytes = readFileSync(report);
    manifest.packages.push({
      owner,
      runId: expected.runId,
      ...result,
      report,
      reportHash: sourceHash(bytes),
    });
    reports[owner] = JSON.parse(bytes.toString('utf8'));
  }
  manifest.finishedAtMs = Date.now();
  controller.signal.throwIfAborted();
  assert.equal(head(), expected.head, 'HEAD changed during coverage');
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(),
    '',
    'test/config/runner/dependency worktree changed during coverage',
  );
  assert.deepEqual(
    productionInventory(root),
    inventory,
    'production sources changed during coverage',
  );
  let summary, resultManifest;
  if (admission) {
    const combined = aggregateIncremental(
      root,
      inventory,
      manifest,
      expected,
      directory,
      reports,
      admission,
    );
    summary = combined.summary;
    resultManifest = combined.manifest;
  } else {
    validateRunManifest(manifest, expected, inventory, directory);
    summary = summarizeReports(root, inventory, reports);
    resultManifest = manifest;
  }
  const baselinePath = resolve(
    root,
    'docs/evidence/harness-stage5-coverage-baseline-2026-10-17.json',
  );
  let baseline;
  if (mode === 'check') {
    assert.equal(
      baselineDigest.length,
      64,
      'verified first coverage measurement is not registered',
    );
    const baselineBytes = readFileSync(baselinePath);
    assert.equal(
      sourceHash(baselineBytes),
      baselineDigest,
      'baseline changed without a reviewed pin',
    );
    const fixed = JSON.parse(baselineBytes.toString('utf8'));
    assert.equal(fixed.schemaVersion, 1);
    baseline = fixed.summary;
  }
  const deficits = coverageDeficits(summary, baseline);
  const record = { manifest: resultManifest, inventory, summary, deficits };
  writeFileSync(resolve(directory, 'result.json'), JSON.stringify(record, null, 2));
  console.log(
    JSON.stringify({
      event: 'coverage-result',
      mode,
      runId: expected.runId,
      head: expected.head,
      inventory: inventory.length,
      repositories: inventory.filter((file) => file.repository).length,
      overall: summary.overall,
      domain: summary.domain,
      repositoryLines: summary.repositories,
      deficits,
      report: relative(root, resolve(directory, 'result.json')),
      execution: admission ? 'incremental' : 'native-full',
      executedOwners: [...executedOwners],
      reusedOwners: admission?.reuse ?? [],
      priorRun: admission?.provenance ?? null,
    }),
  );
  if (
    mode === 'check' &&
    deficits.length === 0 &&
    process.env.GITHUB_ACTIONS === 'true' &&
    process.env.GITHUB_EVENT_NAME === 'pull_request' &&
    process.env.KT_COVERAGE_RECEIPT_PATH
  ) {
    // A proof candidate requires a retained actual outcome even when it falls back to native-full.
    // The preflight output, not a PR-controlled "incremental=true" flag, makes upload mandatory.
    assert(process.env.GITHUB_OUTPUT, 'PR coverage result output missing');
    writeFileSync(
      process.env.GITHUB_OUTPUT,
      'incremental=' +
        Boolean(admission) +
        '\ncoverage_result_path=' +
        resolve(directory, 'result.json') +
        '\n',
      { flag: 'a' },
    );
  }
  if (mode === 'check' && deficits.length > 0) {
    console.error(
      'Coverage gate failed. Inspect result.json uncovered files, add real execution tests or restore ' +
        'regressed implementation. Do not shrink the source inventory, lower baseline/targets or add ' +
        'unapproved exclusions. Required: overall 75%, domain 90%, API repositories 70%, no baseline decrease.',
    );
    process.exitCode = 1;
  }
}

try {
  await collect();
} catch (error) {
  console.error('Coverage collection failed: ' + error.message);
  process.exitCode = 1;
} finally {
  for (const [signal, handler] of handlers) process.off(signal, handler);
}
