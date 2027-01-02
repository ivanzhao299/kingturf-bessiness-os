import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  coverageRoots,
  coverageDeficits,
  productionInventory,
  sourceHash,
  summarizeReports,
  validateRunManifest,
} from './coverage-inventory.mjs';
import { issue, envelope, tree } from './kt-coverage-plan.mjs';
import { prepare, loadAdmission, prContext } from './kt-coverage-admission.mjs';
import { acceptHistorical, aggregateIncremental } from './kt-coverage-aggregate.mjs';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const self = dirname(fileURLToPath(import.meta.url));
const repo = { id: 1330662188, full_name: 'ivanzhao299/kingturf-bessiness-os' };
function zipOne(payload) {
  const bytes = Buffer.from(payload),
    filename = Buffer.from('kt-native-coverage.json'),
    local = Buffer.alloc(30),
    central = Buffer.alloc(46),
    end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(bytes.length, 18);
  local.writeUInt32LE(bytes.length, 22);
  local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(bytes.length, 20);
  central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(filename.length, 28);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + bytes.length, 16);
  return Buffer.concat([local, filename, bytes, central, filename, end]);
}
const map = (path, hit = 1) => ({
  [path]: {
    path,
    statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } } },
    s: { 0: hit },
  },
});
function fixture(t, change = 'web') {
  const dir = realpathSync(mkdtempSync(resolve(tmpdir(), 'kt-paired-contract-'))),
    root = resolve(dir, 'repo');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(root);
  const git = (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Fixture']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.hooksPath', '.fixture-no-hooks']);
  mkdirSync(resolve(root, 'scripts/analysis'), { recursive: true });
  for (const name of ['kt-coverage-plan.mjs', 'kt-coverage-admission.mjs'])
    writeFileSync(resolve(root, 'scripts/analysis', name), readFileSync(resolve(self, name)));
  const reports = {};
  for (const owner of coverageRoots) {
    const src = resolve(root, owner, 'src');
    mkdirSync(src, { recursive: true });
    const file = resolve(src, owner === 'apps/api' ? 'fixture-repositories.ts' : 'index.ts');
    writeFileSync(file, 'export const original=1;\n');
    reports[owner] = map(file);
  }
  mkdirSync(resolve(root, 'docs/development-environment'), { recursive: true });
  writeFileSync(resolve(root, 'docs/development-environment/task-lifecycle.md'), 'source docs\n');
  writeFileSync(resolve(root, 'pnpm-lock.yaml'), 'lock: original\n');
  git(['add', '.']);
  git(['commit', '-qm', 'synthetic protected main evidence']);
  const base = git(['rev-parse', 'HEAD']);
  const inventory0 = productionInventory(root),
    baseTree = tree(root, base);
  const now = Date.now() - 5000,
    versions = { vitest: '5.1.2', provider: '5.1.2' };
  const raw0 = Object.fromEntries(
    coverageRoots.map((o) => [o, Buffer.from(JSON.stringify(reports[o]))]),
  );
  const runtime = {
    runnerImage: 'ubuntu/fixture',
    os: 'linux',
    arch: 'x64',
    node: '24.13.0',
    pnpm: '10.33.4',
    postgresImageDigest: 'sha256:' + 'a'.repeat(64),
    postgresVersion: 'PostgreSQL 17.7',
    ...versions,
    workspace: root,
    workflowHash: 'b'.repeat(64),
    fixtureHash: 'c'.repeat(64),
  };
  const proof0 = issue({
    repo: repo.full_name,
    commit: base,
    runId: 7,
    attempt: 1,
    env: runtime,
    entries: baseTree,
    now,
    reports: raw0,
    result: {
      deficits: [],
      inventory: inventory0,
      manifest: {
        head: base,
        schemaVersion: 1,
        versions,
        runId: 'old-native-fixture',
        inventoryHash: sourceHash(JSON.stringify(inventory0)),
        startedAtMs: now - 1000,
        finishedAtMs: now - 10,
        packages: coverageRoots.map((owner) => ({
          owner,
          runId: 'old-native-fixture',
          exit: 0,
          signal: null,
          groupDrained: true,
          forcedCleanup: false,
          aborted: false,
          startedAtMs: now - 900,
          finishedAtMs: now - 11,
          reportHash: sha(raw0[owner]),
        })),
      },
    },
  });
  git(['checkout', '-qb', 'feature']);
  const file =
    change === 'docs'
      ? resolve(root, 'docs/development-environment/task-lifecycle.md')
      : change === 'shared'
        ? resolve(root, 'pnpm-lock.yaml')
        : change === 'control'
          ? resolve(root, 'scripts/analysis/kt-coverage-plan.mjs')
          : resolve(root, 'apps/web/src/index.ts');
  writeFileSync(file, change === 'web' ? 'export const changed=2;\n' : 'updated\n');
  git(['add', '.']);
  git(['commit', '-qm', 'isolated change']);
  const prHead = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', 'main']);
  git(['merge', '--no-ff', '-qm', 'synthetic PR merge', 'feature']);
  const head = git(['rev-parse', 'HEAD']);
  const eventPath = resolve(dir, 'event.json'),
    output = resolve(dir, 'output');
  writeFileSync(
    eventPath,
    JSON.stringify({
      repository: repo,
      pull_request: { base: { repo, ref: 'main', sha: base }, head: { repo, sha: prHead } },
    }),
  );
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: repo.full_name,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_SHA: head,
    GITHUB_EVENT_PATH: eventPath,
    RUNNER_TEMP: dir,
    GITHUB_OUTPUT: output,
  };
  const api = (proof = proof0, raw = raw0) => {
    const archive = zipOne(envelope(proof, raw));
    const run = {
      id: 7,
      run_attempt: 1,
      path: '.github/workflows/ci.yml',
      workflow_id: 334022252,
      event: 'push',
      head_branch: 'main',
      head_sha: base,
      status: 'completed',
      conclusion: 'success',
      repository: repo,
      head_repository: repo,
    };
    const job = {
      name: 'quality',
      run_id: 7,
      run_attempt: 1,
      head_sha: base,
      status: 'completed',
      conclusion: 'success',
    };
    const a = {
      id: 11,
      name: 'kt-native-coverage-7-1',
      expired: false,
      digest: 'sha256:' + sha(archive),
      size_in_bytes: archive.length,
      workflow_run: {
        id: 7,
        head_sha: base,
        head_branch: 'main',
        repository_id: repo.id,
        head_repository_id: repo.id,
      },
    };
    return (path, binary) => {
      if (path.includes('/workflows/334022252/runs?'))
        return JSON.stringify({ workflow_runs: [run] });
      if (path.includes('/attempts/1/jobs?'))
        return JSON.stringify({ total_count: 1, jobs: [job] });
      if (path.includes('/runs/7/artifacts?'))
        return JSON.stringify({ total_count: 1, artifacts: [a] });
      if (path.endsWith('/artifacts/11/zip') && binary) return archive;
      throw Error('unexpected API');
    };
  };
  const options = { runtime: () => runtime, read: api() };
  const admit = (o = options) => {
    const prepared = prepare(root, env, o);
    if (!prepared) return null;
    return {
      prepared,
      selection: loadAdmission(
        root,
        {
          ...env,
          KT_COVERAGE_RECEIPT_PATH: prepared.path,
          KT_COVERAGE_RECEIPT_SHA256: prepared.digest,
        },
        o,
      ),
    };
  };
  const inventory = productionInventory(root);
  function current(selection, { webHit = 1 } = {}) {
    const dirRun = mkdtempSync(resolve(dir, 'current-run-')),
      start = Date.now() - 2000,
      finish = Date.now() - 100;
    const manifest = {
      schemaVersion: 1,
      head,
      runId: 'fresh-fixture',
      inventoryHash: sourceHash(JSON.stringify(inventory)),
      versions,
      startedAtMs: start,
      finishedAtMs: finish,
      packages: [],
    };
    const currentReports = {};
    for (const owner of selection.run) {
      const ownerDir = resolve(dirRun, owner.replaceAll('/', '-'));
      mkdirSync(ownerDir);
      const path = resolve(ownerDir, 'coverage-final.json'),
        filename = resolve(
          root,
          owner,
          'src',
          owner === 'apps/api' ? 'fixture-repositories.ts' : 'index.ts',
        );
      currentReports[owner] = map(filename, owner === 'apps/web' ? webHit : 1);
      const bytes = JSON.stringify(currentReports[owner]);
      writeFileSync(path, bytes);
      utimesSync(path, new Date(start + 100), new Date(start + 100));
      manifest.packages.push({
        owner,
        runId: manifest.runId,
        exit: 0,
        signal: null,
        groupDrained: true,
        forcedCleanup: false,
        aborted: false,
        startedAtMs: start,
        finishedAtMs: finish,
        report: path,
        reportHash: sourceHash(bytes),
      });
    }
    const expected = {
      runId: manifest.runId,
      head,
      inventoryHash: manifest.inventoryHash,
      startedAtMs: start,
      versions,
    };
    return { dirRun, manifest, expected, currentReports };
  }
  return { root, env, options, api, admit, inventory, current, proof0, raw0, runtime };
}
test('paired verified native fixture for Web reruns Web/UI and recomputes current seven-owner coverage', (t) => {
  const f = fixture(t),
    a = f.admit();
  assert(a?.selection);
  const s = a.selection;
  assert.deepEqual(s.run, ['apps/web', 'packages/ui']);
  assert.equal(s.reuse.length, 5);
  assert.equal(acceptHistorical(f.root, f.inventory, s), s);
  const n = f.current(s);
  const x = aggregateIncremental(
    f.root,
    f.inventory,
    n.manifest,
    n.expected,
    n.dirRun,
    n.currentReports,
    s,
  );
  assert.equal(x.manifest.schemaVersion, 2);
  assert.equal(x.manifest.reusedPackages.length, 5);
  assert.equal(x.manifest.packages.length, 2);
  assert(x.manifest.packages.every((x) => x.origin === 'current-executed' && x.executed === true));
  assert(
    x.manifest.reusedPackages.every(
      (x) =>
        x.origin === 'historical-native' &&
        x.executed === false &&
        x.nativeCoverageRunId === 'old-native-fixture',
    ),
  );
  assert.equal(x.summary.overall.total, 7);
  assert.equal(x.summary.overall.covered, 7);
  assert.deepEqual(coverageDeficits(x.summary), []);
  assert.throws(() => validateRunManifest(x.manifest, n.expected, f.inventory, n.dirRun)); // release/native-full cannot consume the incremental record
});
test('paired docs-only proof reuses seven owners but still rechecks all current source inventory and gate', (t) => {
  const f = fixture(t, 'docs'),
    a = f.admit();
  assert(a?.selection);
  assert.deepEqual(a.selection.run, []);
  assert.equal(a.selection.reuse.length, 7);
  const n = f.current(a.selection),
    x = aggregateIncremental(
      f.root,
      f.inventory,
      n.manifest,
      n.expected,
      n.dirRun,
      n.currentReports,
      a.selection,
    );
  assert.equal(x.summary.overall.total, 7);
  assert.deepEqual(coverageDeficits(x.summary), []);
  assert.equal(x.manifest.packages.length, 0);
});
test('new coverage regression from executed Web cannot be concealed by history or rounded gate', (t) => {
  const f = fixture(t),
    a = f.admit();
  assert(a?.selection);
  const n = f.current(a.selection, { webHit: 0 });
  const x = aggregateIncremental(
    f.root,
    f.inventory,
    n.manifest,
    n.expected,
    n.dirRun,
    n.currentReports,
    a.selection,
  );
  const baseline = {
    overall: { covered: 7, total: 7 },
    domain: { covered: 1, total: 1 },
    repositories: { covered: 1, total: 1 },
  };
  assert(coverageDeficits(x.summary, baseline).includes('overall: baseline decreased'));
});
test('shared changed input, wrong event/fork and missing prepared receipt fail closed', (t) => {
  const f = fixture(t, 'shared');
  assert.equal(f.admit(), null);
  assert.equal(prContext(f.root, { ...f.env, GITHUB_EVENT_NAME: 'workflow_dispatch' }), null);
  const event = JSON.parse(readFileSync(f.env.GITHUB_EVENT_PATH, 'utf8'));
  event.pull_request.head.repo = { id: 5, full_name: 'fork/demo' };
  writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify(event));
  assert.equal(prContext(f.root, f.env), null);
  assert.equal(loadAdmission(f.root, f.env, f.options), null);
});
test('changed receipt digest, changed environment, corrupt archive do not activate reuse', (t) => {
  const f = fixture(t),
    a = f.admit();
  assert(a?.selection);
  const env = {
    ...f.env,
    KT_COVERAGE_RECEIPT_PATH: a.prepared.path,
    KT_COVERAGE_RECEIPT_SHA256: a.prepared.digest,
  };
  assert.equal(
    loadAdmission(f.root, { ...env, KT_COVERAGE_RECEIPT_SHA256: '0'.repeat(64) }, f.options),
    null,
  );
  assert.equal(
    loadAdmission(f.root, env, {
      ...f.options,
      runtime: () => ({ ...f.runtime, postgresVersion: '17.8' }),
    }),
    null,
  );
  writeFileSync(resolve(dirname(a.prepared.path), 'native-proof.zip'), 'corrupt');
  assert.equal(loadAdmission(f.root, env, f.options), null);
});
test('historical incomplete/foreign raw inventory takes full path before executing subset', (t) => {
  const f = fixture(t),
    bad = { ...f.raw0, 'apps/api': Buffer.from('{}') };
  const p = {
    ...f.proof0,
    packages: f.proof0.packages.map((x) =>
      x.owner === 'apps/api' ? { ...x, reportHash: sha(bad['apps/api']) } : x,
    ),
  };
  const a = f.admit({ ...f.options, read: f.api(p, bad) });
  assert(a?.selection);
  assert.equal(acceptHistorical(f.root, f.inventory, a.selection), null);
});
test('failed executed package and missing current raw cannot become a passing merged result', (t) => {
  const f = fixture(t),
    a = f.admit();
  assert(a?.selection);
  const n = f.current(a.selection);
  const bad = {
    ...n.manifest,
    packages: n.manifest.packages.map((p, i) => (i === 0 ? { ...p, exit: 1 } : p)),
  };
  assert.throws(() =>
    aggregateIncremental(
      f.root,
      f.inventory,
      bad,
      n.expected,
      n.dirRun,
      n.currentReports,
      a.selection,
    ),
  );
  const report = { ...n.currentReports };
  delete report['apps/web'];
  assert.throws(() =>
    aggregateIncremental(
      f.root,
      f.inventory,
      n.manifest,
      n.expected,
      n.dirRun,
      report,
      a.selection,
    ),
  );
  const full = summarizeReports(f.root, f.inventory, {
    ...n.currentReports,
    ...a.selection.historicalReports,
  });
  assert.equal(full.overall.covered, 7);
});

test('changed PR verification control cannot use base preflight; main push and manual release remain full', (t) => {
  const f = fixture(t, 'control');
  assert.equal(f.admit(), null);
  for (const event of ['push', 'workflow_dispatch', 'workflow_call'])
    assert.equal(prContext(f.root, { ...f.env, GITHUB_EVENT_NAME: event }), null);
});
test('in-memory historical map and executed current raw bytes cannot be relabeled', (t) => {
  const f = fixture(t),
    a = f.admit();
  assert(a?.selection);
  const original = a.selection.historicalReports['apps/api'];
  a.selection.historicalReports['apps/api'] = {};
  assert.equal(acceptHistorical(f.root, f.inventory, a.selection), null);
  a.selection.historicalReports['apps/api'] = original;
  const n = f.current(a.selection);
  const path = Object.keys(n.currentReports['apps/web'])[0];
  const tampered = { ...n.currentReports, 'apps/web': map(path, 0) };
  assert.throws(
    () =>
      aggregateIncremental(
        f.root,
        f.inventory,
        n.manifest,
        n.expected,
        n.dirRun,
        tampered,
        a.selection,
      ),
    /current raw coverage map/,
  );
});
