import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  owners,
  scope,
  closure,
  issue,
  envelope,
  decodeArchive,
  decide,
  findPlatformResult,
} from './kt-coverage-plan.mjs';
const hash = (v, n = 'sha256') => createHash(n).update(v).digest('hex');
const base = '1'.repeat(40),
  head = '2'.repeat(40);
const doc = 'docs/development-environment/task-lifecycle.md';
const web = 'apps/web/src/component.ts';
const initial = new Map(
  [
    [doc, 'doc'],
    [web, 'web'],
    ['packages/types/src/model.ts', 'types'],
    ['packages/ui/test/primitives-static.test.tsx', 'cross-ui'],
    ['apps/api/test/contract.test.ts', 'api'],
    ['packages/database/migrations/0120.sql', 'migration'],
    ['.github/workflows/ci.yml', 'ci'],
    ['pnpm-lock.yaml', 'lock'],
    ['docs/evidence/harness-stage5-coverage-baseline-2026-10-17.json', 'baseline'],
  ].map(([k, v]) => [k, { mode: '100644', oid: hash(v, 'sha1') }]),
);
const updated = (path, mode = '100644') =>
  new Map([...initial, [path, { mode, oid: hash('changed-' + path, 'sha1') }]]);
const env = {
  runnerImage: 'ubuntu-image-sample',
  os: 'linux',
  arch: 'x64',
  node: '24.13.0',
  pnpm: '10.33.4',
  postgresImageDigest: 'sha256:' + 'a'.repeat(64),
  postgresVersion: '17.7',
  vitest: '5.1.2',
  provider: '5.1.2',
  workspace: '/home/runner/work/kingturf-bessiness-os/kingturf-bessiness-os',
  workflowHash: 'b'.repeat(64),
  fixtureHash: 'c'.repeat(64),
};
const now = 100000000,
  runId = 7,
  attempt = 1;
const reports = Object.fromEntries(
  owners.map((o) => [o, Buffer.from(JSON.stringify({ owner: o, fixture: 'test only' }))]),
);
const inventory = [{ path: 'apps/api/src/app.ts', hash: 'a'.repeat(64) }];
const manifest = {
  schemaVersion: 1,
  head: base,
  versions: { vitest: '5.1.2', provider: '5.1.2' },
  runId: 'native-fixture',
  inventoryHash: hash(JSON.stringify(inventory)),
  startedAtMs: now - 1000,
  finishedAtMs: now - 20,
  packages: owners.map((owner) => ({
    owner,
    runId: 'native-fixture',
    exit: 0,
    signal: null,
    groupDrained: true,
    forcedCleanup: false,
    aborted: false,
    startedAtMs: now - 999,
    finishedAtMs: now - 21,
    reportHash: hash(reports[owner]),
  })),
};
const result = { manifest, inventory, deficits: [] };
const proof = issue({
  repo: 'ivanzhao299/kingturf-bessiness-os',
  commit: base,
  runId,
  attempt,
  env,
  result,
  reports,
  entries: initial,
  now: now - 10,
});
function zipOne(payload, name = 'kt-native-coverage.json') {
  const bytes = Buffer.from(payload),
    filename = Buffer.from(name),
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
const artifact = (p = proof, r = reports) => zipOne(envelope(p, r));
const platform = (archive) => ({
  repository: 'ivanzhao299/kingturf-bessiness-os',
  workflowId: 334022252,
  workflowPath: '.github/workflows/ci.yml',
  event: 'push',
  branch: 'main',
  headSha: base,
  runConclusion: 'success',
  qualityConclusion: 'success',
  runId,
  runAttempt: attempt,
  artifactName: 'kt-native-coverage-7-1',
  artifactExpired: false,
  artifactRunId: runId,
  artifactDigest: 'sha256:' + hash(archive),
});
function choose(headTree, options = {}) {
  const arc = options.archive ?? artifact(),
    p = platform(arc);
  return decide({
    base,
    head,
    baseTree: initial,
    headTree,
    env,
    now,
    trustedMainAncestry: true,
    ...options,
    platform: { ...p, ...options.platform },
    artifactArchive: arc,
  });
}
test('only four read-reviewed Markdown modifications are narrow', () => {
  assert.deepEqual(scope(initial, updated(doc)).eligible, owners);
  assert.equal(
    scope(
      initial,
      new Map([...initial, ['docs/unreviewed.md', { mode: '100644', oid: hash('new', 'sha1') }]]),
    ).eligible.length,
    0,
  );
  const removed = new Map(initial);
  removed.delete(doc);
  assert.equal(scope(initial, removed).eligible.length, 0);
});
test('pure web runs Web plus UI cross-read; five other packages eligible', () => {
  assert.deepEqual(
    scope(initial, updated(web)).eligible,
    owners.filter((o) => o !== 'apps/web' && o !== 'packages/ui'),
  );
  assert.notEqual(closure('packages/ui', initial), closure('packages/ui', updated(web)));
  assert.equal(closure('apps/api', initial), closure('apps/api', updated(web)));
});
for (const path of [
  'packages/types/src/model.ts',
  'packages/database/migrations/0120.sql',
  '.github/workflows/ci.yml',
  'pnpm-lock.yaml',
  'docs/evidence/harness-stage5-coverage-baseline-2026-10-17.json',
  'apps/web/package.json',
  'apps/api/src/a.ts',
  'scripts/analysis/coverage-run.mjs',
  'AGENTS.md',
  'unknown',
])
  test('shared/unknown input forces full: ' + path, () => {
    assert.equal(scope(initial, updated(path)).eligible.length, 0);
    assert.equal(choose(updated(path)).reuse.length, 0);
  });
test('symlink or executable web input forces full', () => {
  assert.equal(choose(updated(web, '120000')).reuse.length, 0);
  assert.equal(choose(updated(web, '100755')).reuse.length, 0);
});
test('exact native fixture permits package reuse with provenance, not new execution', () => {
  const x = choose(updated(doc));
  assert.deepEqual(x.reuse, owners);
  assert.deepEqual(x.run, []);
  assert.deepEqual(x.provenance, { base, head, runId, attempt });
});
test('pure Web exact fixture reuses only API/config/db/domain/types', () => {
  const x = choose(updated(web));
  assert.deepEqual(
    x.reuse,
    owners.filter((o) => o !== 'apps/web' && o !== 'packages/ui'),
  );
  assert.deepEqual(x.run, ['apps/web', 'packages/ui']);
});
for (const [k, v] of [
  ['workflowId', 1],
  ['workflowPath', '.github/workflows/other.yml'],
  ['event', 'pull_request'],
  ['branch', 'feature'],
  ['headSha', '3'.repeat(40)],
  ['runConclusion', 'failure'],
  ['qualityConclusion', 'cancelled'],
  ['artifactName', 'kt-native-coverage-7-2'],
  ['artifactExpired', true],
  ['artifactRunId', 8],
  ['artifactDigest', 'sha256:' + '0'.repeat(64)],
])
  test('platform mismatch fails closed: ' + k, () =>
    assert.equal(choose(updated(doc), { platform: { [k]: v } }).reuse.length, 0),
  );
test('missing or stale receipt, environment mismatch, ancestry failure force full', () => {
  assert.equal(choose(updated(doc), { trustedMainAncestry: false }).reuse.length, 0);
  assert.equal(choose(updated(doc), { env: { ...env, postgresVersion: '17.8' } }).reuse.length, 0);
  assert.equal(
    choose(updated(doc), { env: { ...env, postgresImageDigest: 'unresolved' } }).reuse.length,
    0,
  );
  assert.equal(choose(updated(doc), { now: now + 86400001 }).reuse.length, 0);
});
test('corrupt historical report triggers only that package reexecution', () => {
  const good = { ...reports, 'apps/api': Buffer.from('corrupt') };
  const x = choose(updated(doc), { archive: artifact(proof, good) });
  assert.deepEqual(x.run, ['apps/api']);
});
test('duplicate proof package rejects entire proof', () => {
  const bad = {
    ...proof,
    packages: [proof.packages[0], ...proof.packages.slice(2), proof.packages[0]],
  };
  assert.equal(choose(updated(doc), { archive: artifact(bad) }).reuse.length, 0);
});
test('forged closure triggers affected reexecution', () => {
  const p = {
    ...proof,
    packages: proof.packages.map((x) =>
      x.owner === 'apps/api' ? { ...x, closure: '3'.repeat(64) } : x,
    ),
  };
  assert.deepEqual(choose(updated(doc), { archive: artifact(p) }).run, ['apps/api']);
});
test('wrong artifact attempt/commit cannot be reused', () => {
  assert.equal(
    choose(updated(doc), { archive: artifact({ ...proof, attempt: 2 }) }).reuse.length,
    0,
  );
  assert.equal(
    choose(updated(doc), { archive: artifact({ ...proof, commit: head }) }).reuse.length,
    0,
  );
});
test('untrusted or malformed ZIP is rejected without extracting files', () => {
  assert.throws(() =>
    decodeArchive(zipOne(envelope(proof, reports), '../kt-native-coverage.json')),
  );
  assert.equal(choose(updated(doc), { archive: Buffer.from('not-zip') }).reuse.length, 0);
});
for (const patch of [
  { exit: 1 },
  { signal: 'SIGTERM' },
  { groupDrained: false },
  { aborted: true },
  { runId: 'other' },
  { reportHash: '0'.repeat(64) },
  { finishedAtMs: now + 100 },
])
  test('issuer cannot relabel failure or old report ' + JSON.stringify(patch), () => {
    const bad = {
      ...result,
      manifest: {
        ...manifest,
        packages: [{ ...manifest.packages[0], ...patch }, ...manifest.packages.slice(1)],
      },
    };
    assert.throws(() =>
      issue({
        repo: 'ivanzhao299/kingturf-bessiness-os',
        commit: base,
        runId,
        attempt,
        env,
        result: bad,
        reports,
        entries: initial,
        now,
      }),
    );
  });
test('deficit, wrong HEAD and wrong coverage versions block issuer', () => {
  for (const bad of [
    { ...result, deficits: ['coverage regression'] },
    { ...result, manifest: { ...manifest, head } },
    {
      ...result,
      manifest: { ...manifest, versions: { vitest: '5.1.3', provider: '5.1.2' } },
    },
  ])
    assert.throws(() =>
      issue({
        repo: 'ivanzhao299/kingturf-bessiness-os',
        commit: base,
        runId,
        attempt,
        env,
        result: bad,
        reports,
        entries: initial,
        now,
      }),
    );
});
test('request for unproven ancestor never invokes metadata client', () => {
  let count = 0;
  const x = findPlatformResult({
    base: 'bad',
    head,
    main: head,
    repoDir: '/tmp',
    read: () => {
      count++;
    },
  });
  assert.equal(count, 0);
  assert.match(x.reason, /ancestor/);
});

test('provider accepts only exact GitHub workflow/job/artifact chain, with actual Git ancestry', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'kt-proof-fixture-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  try {
    git(['init', '-q']);
    git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture only',
    ]);
    const main = git(['rev-parse', 'HEAD']),
      archive = artifact();
    const rid = 7,
      aid = 11,
      repo = { id: 1330662188, full_name: 'ivanzhao299/kingturf-bessiness-os' };
    const run = {
      id: rid,
      run_attempt: 1,
      path: '.github/workflows/ci.yml',
      workflow_id: 334022252,
      event: 'push',
      head_branch: 'main',
      head_sha: main,
      status: 'completed',
      conclusion: 'success',
      head_repository: repo,
      repository: repo,
    };
    const job = {
      name: 'quality',
      run_id: rid,
      run_attempt: 1,
      head_sha: main,
      status: 'completed',
      conclusion: 'success',
    };
    const ar = {
      id: aid,
      name: 'kt-native-coverage-7-1',
      expired: false,
      digest: 'sha256:' + hash(archive),
      size_in_bytes: archive.length,
      workflow_run: {
        id: rid,
        head_sha: main,
        head_branch: 'main',
        head_repository_id: repo.id,
        repository_id: repo.id,
      },
    };
    function readWith(r = run, j = job, a = ar, bytes = archive) {
      return (path, binary) => {
        assert(path.startsWith('/repos/ivanzhao299/kingturf-bessiness-os/actions/'));
        if (path.includes('/workflows/334022252/runs?'))
          return JSON.stringify({ workflow_runs: [r] });
        if (path.includes('/attempts/1/jobs?'))
          return JSON.stringify({ total_count: 1, jobs: [j] });
        if (path.includes('/runs/7/artifacts?'))
          return JSON.stringify({ total_count: 1, artifacts: [a] });
        if (path.endsWith('/artifacts/11/zip') && binary) return bytes;
        throw Error('fixture refuses unrelated API route');
      };
    }
    const check = (read) => findPlatformResult({ repoDir, base: main, head: main, main, read });
    const exact = check(readWith());
    assert(exact.trustedMainAncestry);
    assert.equal(exact.platform.runId, rid);
    assert.equal(exact.platform.artifactRunId, rid);
    assert.equal(check(readWith({ ...run, event: 'pull_request' })).artifactArchive, undefined);
    assert.equal(check(readWith(run, { ...job, run_attempt: 2 })).artifactArchive, undefined);
    assert.equal(
      check(readWith(run, job, { ...ar, workflow_run: { ...ar.workflow_run, id: 9 } }))
        .artifactArchive,
      undefined,
    );
    assert.equal(check(readWith(run, job, ar, Buffer.from('tampered'))).artifactArchive, undefined);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
