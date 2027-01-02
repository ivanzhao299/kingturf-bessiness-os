import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export const owners = Object.freeze([
  'apps/api',
  'apps/web',
  'packages/config',
  'packages/database',
  'packages/domain',
  'packages/types',
  'packages/ui',
]);
const docOnly = new Set([
  'docs/development-environment/cleanup-policy.md',
  'docs/development-environment/sdlc-multi-session-workflow.md',
  'docs/development-environment/sdlc-work-package-templates.md',
  'docs/development-environment/task-lifecycle.md',
]);
const webFile = (p) => /^apps\/web\/src\/[^\0\r\n]+\.(?:ts|tsx|css)$/u.test(p);
const normalMode = (m) => m === '100644' || m === '100755';
const hex = (s, n) => typeof s === 'string' && new RegExp('^[a-f0-9]{' + n + '}$').test(s);
const sha = (v) => createHash('sha256').update(v).digest('hex');
const same = (a, b) => a?.mode === b?.mode && a?.oid === b?.oid;
const noReuse = (reason) => ({ reuse: [], run: [...owners], reason });
const sorted = (entries) =>
  [...entries].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

export function tree(repo, commit) {
  if (!hex(commit, 40)) throw Error('exact commit required');
  const commitObject = execFileSync('git', ['cat-file', '-t', commit], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
  if (commitObject !== 'commit') throw Error('commit required');
  const raw = execFileSync('git', ['ls-tree', '-rz', '--full-tree', commit], {
    cwd: repo,
    maxBuffer: 20 * 1024 * 1024,
  });
  const out = new Map();
  for (const line of raw.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40})\t(.+)$/su.exec(line);
    if (!match || out.has(match[4]) || match[4].includes('\ufffd') || /[\r\n]/u.test(match[4]))
      throw Error('unrecognized tree path');
    out.set(match[4], { mode: match[1], oid: match[3] });
  }
  return out;
}

export function changes(baseTree, headTree) {
  const paths = [...new Set([...baseTree.keys(), ...headTree.keys()])].sort();
  return paths
    .filter((p) => !same(baseTree.get(p), headTree.get(p)))
    .map((path) => ({ path, before: baseTree.get(path), after: headTree.get(path) }));
}

export function scope(baseTree, headTree) {
  const diff = changes(baseTree, headTree);
  if (
    ![...baseTree, ...headTree].every(
      ([path, v]) => normalMode(v.mode) && hex(v.oid, 40) && !/[\r\n\0\ufffd]/u.test(path),
    )
  )
    return { ...noReuse('non-regular or invalid input tree'), changed: diff.map((x) => x.path) };
  if (!diff.length) return { eligible: [...owners], changed: [], reason: 'identical tree' };
  let web = false;
  for (const { path, before, after } of diff) {
    // Approved docs are modifications of existing ordinary Markdown only.
    if (docOnly.has(path) && before?.mode === '100644' && after?.mode === '100644') continue;
    if (
      webFile(path) &&
      (!before || before.mode === '100644') &&
      (!after || after.mode === '100644')
    ) {
      web = true;
      continue;
    }
    return {
      eligible: [],
      changed: diff.map((x) => x.path),
      reason: 'unclassified or shared input',
    };
  }
  // UI tests explicitly read apps/web/src/style.css.  All its inputs are rerun for any Web source change.
  return {
    eligible: web ? owners.filter((o) => o !== 'apps/web' && o !== 'packages/ui') : [...owners],
    changed: diff.map((x) => x.path),
    reason: web ? 'web closure plus UI dependency' : 'four reviewed documentation paths',
  };
}

export function closure(owner, entries) {
  if (!owners.includes(owner)) throw Error('unknown owner');
  // Broad closure: all files except approved isolated docs; only API/config/database/domain/types may
  // ignore Web src. Root scripts, package manifests, locks, hidden files, tests, migrations and CI all bind.
  const selected = sorted(entries).filter(
    ([path]) =>
      !docOnly.has(path) &&
      (![
        'apps/api',
        'packages/config',
        'packages/database',
        'packages/domain',
        'packages/types',
      ].includes(owner) ||
        !webFile(path)),
  );
  return sha(JSON.stringify(selected.map(([path, { mode, oid }]) => [path, mode, oid])));
}

export const environmentKeys = Object.freeze([
  'runnerImage',
  'os',
  'arch',
  'node',
  'pnpm',
  'postgresImageDigest',
  'postgresVersion',
  'vitest',
  'provider',
  'workspace',
  'workflowHash',
  'fixtureHash',
]);
function validEnvironment(env) {
  return (
    env &&
    Object.keys(env).length === environmentKeys.length &&
    environmentKeys.every(
      (k) => typeof env[k] === 'string' && env[k].length > 0 && env[k].length < 256,
    ) &&
    /^sha256:[a-f0-9]{64}$/u.test(env.postgresImageDigest) &&
    hex(env.workflowHash, 64) &&
    hex(env.fixtureHash, 64) &&
    env.vitest === '5.1.2' &&
    env.provider === '5.1.2'
  );
}
const equalEnvironment = (a, b) =>
  validEnvironment(a) && validEnvironment(b) && environmentKeys.every((k) => a[k] === b[k]);

// This issuer is invoked only after the *current native full* coverage run has passed.
export function issue({ repo, commit, runId, attempt, env, result, reports, entries, now }) {
  if (
    repo !== 'ivanzhao299/kingturf-bessiness-os' ||
    !hex(commit, 40) ||
    !Number.isSafeInteger(runId) ||
    runId <= 0 ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    !validEnvironment(env) ||
    !Number.isSafeInteger(now) ||
    !result ||
    result.manifest?.schemaVersion !== 1 ||
    result.manifest.head !== commit ||
    result.manifest.versions?.vitest !== env.vitest ||
    result.manifest.versions?.provider !== env.provider ||
    !Array.isArray(result.deficits) ||
    result.deficits.length !== 0
  )
    throw Error('issuer requires native successful full result');
  const m = result.manifest,
    seen = new Set();
  if (
    !Number.isSafeInteger(m.startedAtMs) ||
    !Number.isSafeInteger(m.finishedAtMs) ||
    m.startedAtMs > m.finishedAtMs ||
    m.finishedAtMs > now ||
    !Array.isArray(m.packages) ||
    m.packages.length !== owners.length ||
    !Array.isArray(result.inventory) ||
    m.inventoryHash !== sha(JSON.stringify(result.inventory)) ||
    typeof m.runId !== 'string' ||
    m.runId.length === 0
  )
    throw Error('invalid native coverage manifest');
  const packages = m.packages.map((p) => {
    if (
      !owners.includes(p.owner) ||
      seen.has(p.owner) ||
      p.runId !== m.runId ||
      p.exit !== 0 ||
      p.signal !== null ||
      p.groupDrained !== true ||
      p.forcedCleanup !== false ||
      p.aborted !== false ||
      !Number.isSafeInteger(p.startedAtMs) ||
      !Number.isSafeInteger(p.finishedAtMs) ||
      p.startedAtMs < m.startedAtMs ||
      p.finishedAtMs < p.startedAtMs ||
      p.finishedAtMs > m.finishedAtMs ||
      !Buffer.isBuffer(reports[p.owner]) ||
      !reports[p.owner].length ||
      !hex(p.reportHash, 64) ||
      sha(reports[p.owner]) !== p.reportHash
    )
      throw Error('invalid native package evidence');
    seen.add(p.owner);
    return {
      owner: p.owner,
      closure: closure(p.owner, entries),
      reportHash: p.reportHash,
      nativeRunId: m.runId,
      startedAtMs: p.startedAtMs,
      finishedAtMs: p.finishedAtMs,
    };
  });
  return {
    schema: 1,
    kind: 'native-full-coverage',
    repo,
    commit,
    runId,
    attempt,
    createdAt: now,
    environment: env,
    packages,
  };
}

// Accept exactly one named JSON envelope; don't write archive contents to disk or trust arbitrary paths.
const artifactEntry = 'kt-native-coverage.json';
const MAX_ARCHIVE = 64 * 1024 * 1024,
  MAX_ENVELOPE = 196 * 1024 * 1024;
export function decodeArchive(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 22 || bytes.length > MAX_ARCHIVE)
    throw Error('artifact size');
  const e = bytes.length - 22;
  if (
    bytes.readUInt32LE(e) !== 0x06054b50 ||
    bytes.readUInt16LE(e + 4) !== 0 ||
    bytes.readUInt16LE(e + 6) !== 0 ||
    bytes.readUInt16LE(e + 8) !== 1 ||
    bytes.readUInt16LE(e + 10) !== 1 ||
    bytes.readUInt16LE(e + 20) !== 0
  )
    throw Error('exact single-entry ZIP required');
  const n = bytes.readUInt32LE(e + 12),
    c = bytes.readUInt32LE(e + 16);
  if (c + n !== e || n < 46 || bytes.readUInt32LE(c) !== 0x02014b50)
    throw Error('invalid central directory');
  const flag = bytes.readUInt16LE(c + 8),
    method = bytes.readUInt16LE(c + 10),
    zipped = bytes.readUInt32LE(c + 20),
    raw = bytes.readUInt32LE(c + 24),
    nameLen = bytes.readUInt16LE(c + 28),
    extraLen = bytes.readUInt16LE(c + 30),
    commentLen = bytes.readUInt16LE(c + 32),
    disk = bytes.readUInt16LE(c + 34),
    offset = bytes.readUInt32LE(c + 42);
  // Allow standard UTF-8 and data descriptor flags; reject encryption and unsupported methods.
  if (
    (flag & ~0x808) !== 0 ||
    (method !== 0 && method !== 8) ||
    disk !== 0 ||
    offset !== 0 ||
    raw < 1 ||
    raw > MAX_ENVELOPE ||
    zipped < 1 ||
    c < 30 ||
    n !== 46 + nameLen + extraLen + commentLen ||
    bytes.subarray(c + 46, c + 46 + nameLen).toString('utf8') !== artifactEntry ||
    bytes.readUInt32LE(0) !== 0x04034b50 ||
    bytes.readUInt16LE(6) !== flag ||
    bytes.readUInt16LE(8) !== method
  )
    throw Error('invalid or unsupported artifact entry');
  const localName = bytes.readUInt16LE(26),
    localExtra = bytes.readUInt16LE(28);
  if (bytes.subarray(30, 30 + localName).toString('utf8') !== artifactEntry)
    throw Error('local ZIP name mismatch');
  const start = 30 + localName + localExtra;
  if (start + zipped > c) throw Error('invalid ZIP payload bounds');
  const compressed = bytes.subarray(start, start + zipped);
  const decoded =
    method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: MAX_ENVELOPE });
  if (decoded.length !== raw) throw Error('invalid ZIP payload length');
  const envelope = JSON.parse(decoded.toString('utf8'));
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    !envelope.proof ||
    !envelope.reports ||
    Object.keys(envelope).sort().join(',') !== 'proof,reports' ||
    Object.keys(envelope.reports).sort().join(',') !== [...owners].sort().join(',')
  )
    throw Error('invalid evidence envelope');
  const reports = {};
  for (const owner of owners) {
    const b64 = envelope.reports[owner];
    if (
      typeof b64 !== 'string' ||
      b64.length > MAX_ENVELOPE ||
      !b64.length ||
      /[^A-Za-z0-9+/=]/u.test(b64) ||
      b64.length % 4 !== 0
    )
      throw Error('invalid report encoding');
    reports[owner] = Buffer.from(b64, 'base64');
    if (reports[owner].toString('base64') !== b64) throw Error('invalid canonical report encoding');
  }
  return { proof: envelope.proof, reports };
}

export function envelope(proof, reports) {
  return JSON.stringify({
    proof,
    reports: Object.fromEntries(owners.map((owner) => [owner, reports[owner].toString('base64')])),
  });
}

// The API metadata and artifact bytes MUST be obtained by a trusted base-workflow-controlled
// read-only supplier. An arbitrary PR path, environment variable, or artifact name is never proof.
export function decide(args) {
  try {
    return decideChecked(args);
  } catch {
    return noReuse('invalid or unavailable proof');
  }
}
function decideChecked({
  base,
  head,
  baseTree,
  headTree,
  env,
  platform,
  now,
  trustedMainAncestry = false,
  artifactArchive,
}) {
  const selection = scope(baseTree, headTree);
  if (!selection.eligible?.length) return noReuse(selection.reason);
  if (!hex(base, 40) || !hex(head, 40) || !trustedMainAncestry || !Number.isSafeInteger(now))
    return noReuse('no trusted exact main ancestor');
  const trusted =
    platform &&
    platform.repository === 'ivanzhao299/kingturf-bessiness-os' &&
    platform.workflowId === 334022252 &&
    platform.workflowPath === '.github/workflows/ci.yml' &&
    platform.event === 'push' &&
    platform.branch === 'main' &&
    platform.headSha === base &&
    platform.runConclusion === 'success' &&
    platform.qualityConclusion === 'success' &&
    Number.isSafeInteger(platform.runId) &&
    platform.runId > 0 &&
    Number.isSafeInteger(platform.runAttempt) &&
    platform.runAttempt > 0 &&
    platform.artifactName === 'kt-native-coverage-' + platform.runId + '-' + platform.runAttempt &&
    platform.artifactExpired === false &&
    platform.artifactRunId === platform.runId &&
    typeof platform.artifactDigest === 'string' &&
    Buffer.isBuffer(artifactArchive) &&
    artifactArchive.length > 0 &&
    artifactArchive.length <= MAX_ARCHIVE &&
    platform.artifactDigest === 'sha256:' + sha(artifactArchive);
  if (!trusted) return noReuse('unverified platform run or archive');
  const { proof, reports } = decodeArchive(artifactArchive);
  if (
    !proof ||
    proof.schema !== 1 ||
    proof.kind !== 'native-full-coverage' ||
    proof.repo !== platform.repository ||
    proof.commit !== base ||
    proof.runId !== platform.runId ||
    proof.attempt !== platform.runAttempt ||
    !equalEnvironment(proof.environment, env) ||
    !Number.isSafeInteger(proof.createdAt) ||
    proof.createdAt > now ||
    now - proof.createdAt > 24 * 3600 * 1000 ||
    !Array.isArray(proof.packages) ||
    proof.packages.length !== owners.length ||
    new Set(proof.packages.map((x) => x.owner)).size !== owners.length ||
    !proof.packages.every(
      (p) =>
        owners.includes(p.owner) &&
        hex(p.closure, 64) &&
        hex(p.reportHash, 64) &&
        typeof p.nativeRunId === 'string' &&
        p.nativeRunId.length > 0 &&
        Number.isSafeInteger(p.startedAtMs) &&
        Number.isSafeInteger(p.finishedAtMs) &&
        p.startedAtMs <= p.finishedAtMs &&
        p.finishedAtMs <= proof.createdAt,
    )
  )
    return noReuse('no verified full native result for exact base and environment');
  const reuse = [];
  for (const owner of selection.eligible) {
    const evidence = proof.packages.find((p) => p.owner === owner),
      bytes = reports?.[owner];
    if (
      evidence.closure === closure(owner, baseTree) &&
      evidence.closure === closure(owner, headTree) &&
      Buffer.isBuffer(bytes) &&
      bytes.length > 0 &&
      evidence.reportHash === sha(bytes)
    )
      reuse.push(owner);
  }
  return {
    reuse,
    run: owners.filter((o) => !reuse.includes(o)),
    reason: 'eligible historical raw reports only; recompute current coverage',
    provenance: { base, head, runId: platform.runId, attempt: platform.runAttempt },
  };
}

// Read-only GitHub acquisition. Always execute this from the trusted current main control copy;
// a PR checkout must not choose the repository, workflow, prior run, or artifact dynamically.
const repository = 'ivanzhao299/kingturf-bessiness-os';
const route = '/repos/' + repository + '/actions/';
const repositoryId = 1330662188;
export function ghRead(path, binary = false) {
  return execFileSync('gh', ['api', path, ...(binary ? ['--allow-escape-sequences'] : [])], {
    encoding: binary ? undefined : 'utf8',
    maxBuffer: binary ? MAX_ARCHIVE + 1 : 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const getJson = (read, path) => JSON.parse(read(path, false));
function ancestry(repo, base, head, main) {
  if (![base, head, main].every((x) => hex(x, 40))) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', base, head], {
      cwd: repo,
      stdio: 'ignore',
    });
    execFileSync('git', ['merge-base', '--is-ancestor', base, main], {
      cwd: repo,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}
export function findPlatformResult({ base, repoDir, head, main, read = ghRead }) {
  const trustedMainAncestry = ancestry(repoDir, base, head, main);
  if (!trustedMainAncestry) return { reason: 'base not a proven main ancestor' };
  try {
    const runList = getJson(
      read,
      route +
        'workflows/334022252/runs?branch=main&event=push&status=success&head_sha=' +
        base +
        '&per_page=20',
    );
    for (const r of runList.workflow_runs ?? []) {
      if (
        r.workflow_id !== 334022252 ||
        r.path !== '.github/workflows/ci.yml' ||
        r.event !== 'push' ||
        r.head_branch !== 'main' ||
        r.head_sha !== base ||
        r.status !== 'completed' ||
        r.conclusion !== 'success' ||
        r.repository?.id !== repositoryId ||
        r.repository?.full_name !== repository ||
        r.head_repository?.id !== repositoryId ||
        r.head_repository?.full_name !== repository ||
        !Number.isSafeInteger(r.id) ||
        r.id <= 0 ||
        !Number.isSafeInteger(r.run_attempt) ||
        r.run_attempt < 1
      )
        continue;
      const j = getJson(
        read,
        route + 'runs/' + r.id + '/attempts/' + r.run_attempt + '/jobs?per_page=100',
      );
      if (!Array.isArray(j.jobs) || j.total_count > 100) continue;
      const quality = j.jobs.filter(
        (x) =>
          x.name === 'quality' &&
          x.run_id === r.id &&
          x.run_attempt === r.run_attempt &&
          x.head_sha === base &&
          x.status === 'completed' &&
          x.conclusion === 'success',
      );
      if (quality.length !== 1) continue;
      const a = getJson(read, route + 'runs/' + r.id + '/artifacts?per_page=100');
      if (!Array.isArray(a.artifacts) || a.total_count > 100) continue;
      const wanted = 'kt-native-coverage-' + r.id + '-' + r.run_attempt;
      const candidates = a.artifacts.filter(
        (x) =>
          x.name === wanted &&
          Number.isSafeInteger(x.id) &&
          x.id > 0 &&
          x.expired === false &&
          /^sha256:[a-f0-9]{64}$/u.test(x.digest) &&
          Number.isSafeInteger(x.size_in_bytes) &&
          x.size_in_bytes > 0 &&
          x.size_in_bytes <= MAX_ARCHIVE &&
          x.workflow_run?.id === r.id &&
          x.workflow_run?.head_sha === base &&
          x.workflow_run?.head_branch === 'main' &&
          x.workflow_run?.repository_id === repositoryId &&
          x.workflow_run?.head_repository_id === repositoryId,
      );
      if (candidates.length !== 1) continue;
      const art = candidates[0],
        archive = read(route + 'artifacts/' + art.id + '/zip', true);
      if (
        !Buffer.isBuffer(archive) ||
        archive.length !== art.size_in_bytes ||
        art.digest !== 'sha256:' + sha(archive)
      )
        continue;
      // Verify the one file is an admissible manifest envelope, not merely a downloaded ZIP.
      decodeArchive(archive);
      return {
        trustedMainAncestry,
        artifactArchive: archive,
        platform: {
          repository,
          workflowId: r.workflow_id,
          workflowPath: r.path,
          event: r.event,
          branch: r.head_branch,
          headSha: r.head_sha,
          runConclusion: r.conclusion,
          qualityConclusion: quality[0].conclusion,
          runId: r.id,
          runAttempt: r.run_attempt,
          artifactName: art.name,
          artifactExpired: art.expired,
          artifactRunId: art.workflow_run.id,
          artifactDigest: art.digest,
        },
      };
    }
    return { reason: 'no exact successful native full-coverage artifact on protected-main push' };
  } catch {
    return { reason: 'trusted platform evidence unavailable or invalid' };
  }
}

const fixtureKeys = [
  'NODE_ENV',
  'DATABASE_URL',
  'API_HOST',
  'API_PORT',
  'SESSION_SECRET',
  'SESSION_TTL_SECONDS',
  'PASSWORD_SALT_BYTES',
  'PASSWORD_KEY_LENGTH',
  'PASSWORD_SCRYPT_COST',
  'PASSWORD_SCRYPT_BLOCK_SIZE',
  'PASSWORD_SCRYPT_PARALLELIZATION',
];

export function runtimeEnvironment(directory) {
  const root = realpathSync(directory);
  const cmd = (exe, args) =>
    execFileSync(exe, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const val = (k) => {
    const v = process.env[k];
    assert(v && v.length < 256);
    return v;
  };
  const service = val('KT_POSTGRES_SERVICE');
  assert(/^[a-f0-9]{12,64}$/u.test(service));
  const image = cmd('docker', ['inspect', '--format', '{{.Image}}', service]);
  assert(/^sha256:[a-f0-9]{64}$/u.test(image));
  const repoDigests = JSON.parse(
    cmd('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', image]),
  );
  const stable = repoDigests.filter((v) => /(?:^|\/)postgres@sha256:[a-f0-9]{64}$/u.test(v));
  const digests = [...new Set(stable.map((v) => v.slice(v.indexOf('@') + 1)))];
  assert.equal(digests.length, 1, 'missing immutable database service image');
  const versions = ['node', 'pnpm', 'git', 'python3'].map((c) => [c, cmd(c, ['--version'])]);
  // Bind fixture/host details by hash, never publish CI credentials.
  const fixtureHash = sha(
    JSON.stringify({
      variables: fixtureKeys.map((k) => [k, val(k)]),
      versions,
      machineImage: readFileSync('/etc/os-release', 'utf8'),
      kernel: cmd('uname', ['-r']),
      timezone: process.env.TZ ?? '',
      lang: process.env.LANG ?? '',
      locale: process.env.LC_ALL ?? '',
    }),
  );
  return {
    runnerImage: val('ImageOS') + '/' + val('ImageVersion'),
    os: process.platform,
    arch: process.arch,
    node: process.versions.node,
    pnpm: versions[1][1],
    postgresImageDigest: digests[0],
    postgresVersion: cmd('docker', ['exec', service, 'postgres', '--version']),
    vitest: '5.1.2',
    provider: '5.1.2',
    workspace: root,
    workflowHash: sha(readFileSync(resolve(root, '.github/workflows/ci.yml'))),
    fixtureHash,
  };
}
