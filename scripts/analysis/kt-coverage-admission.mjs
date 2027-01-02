import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, basename, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decide,
  decodeArchive,
  findPlatformResult,
  runtimeEnvironment,
  scope,
  tree,
} from './kt-coverage-plan.mjs';

const repo = 'ivanzhao299/kingturf-bessiness-os';
const repoId = 1330662188;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (v, n) => typeof v === 'string' && new RegExp('^[a-f0-9]{' + n + '}$').test(v);
const git = (root, args, encoding = 'utf8') =>
  execFileSync('git', args, {
    cwd: root,
    encoding,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export function prContext(root, env = process.env) {
  const r = env.GITHUB_EVENT_PATH;
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_EVENT_NAME !== 'pull_request' ||
    env.GITHUB_REPOSITORY !== repo ||
    !r ||
    !hex(env.GITHUB_SHA, 40)
  )
    return null;
  const event = JSON.parse(readFileSync(r, 'utf8')),
    pr = event.pull_request;
  if (
    event.repository?.id !== repoId ||
    event.repository?.full_name !== repo ||
    pr?.base?.repo?.id !== repoId ||
    pr.base.repo.full_name !== repo ||
    pr.head?.repo?.id !== repoId ||
    pr.head.repo.full_name !== repo ||
    pr.base.ref !== 'main' ||
    !hex(pr.base.sha, 40) ||
    !hex(pr.head.sha, 40)
  )
    return null;
  const h = git(root, ['rev-parse', 'HEAD']).trim();
  const parents = git(root, ['rev-list', '--parents', '-n', '1', h]).trim().split(' ');
  if (
    h !== env.GITHUB_SHA ||
    parents.length !== 3 ||
    parents[1] !== pr.base.sha ||
    parents[2] !== pr.head.sha
  )
    return null;
  return { base: pr.base.sha, head: h };
}

function immutableControl(root, context, name, bytes) {
  const path = 'scripts/analysis/' + name;
  const base = git(root, ['show', context.base + ':' + path], null);
  const head = git(root, ['show', context.head + ':' + path], null);
  assert(base.equals(head) && head.equals(bytes), 'coverage control differs from trusted base');
}
function verifyLocalControl(root, context) {
  // Both the prior trusted preflight and the current consumer are byte-for-byte the base controls.
  for (const name of ['kt-coverage-plan.mjs', 'kt-coverage-admission.mjs']) {
    const bytes = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), name));
    immutableControl(root, context, name, bytes);
  }
}
function runnerTemp(env) {
  assert(env.RUNNER_TEMP);
  return realpathSync(env.RUNNER_TEMP);
}
function confinedPrivateFile(root, path, max) {
  const abs = resolve(root, path),
    st = lstatSync(abs);
  assert(
    abs.startsWith(root + sep) &&
      realpathSync(abs) === abs &&
      st.isFile() &&
      st.nlink === 1 &&
      st.size > 0 &&
      st.size <= max,
  );
  if (typeof process.getuid === 'function') assert.equal(st.uid, process.getuid());
  assert.equal(st.mode & 0o077, 0, 'proof receipt must be private');
  return readFileSync(abs);
}
function exactZipReceipt(platform, archive) {
  assert(
    archive.length > 0 &&
      archive.length <= 64 * 1024 * 1024 &&
      platform.artifactDigest === 'sha256:' + sha(archive),
  );
}

// Executed only from base Git object copies in the read-only Actions preflight step.
export function prepare(root = realpathSync(process.cwd()), env = process.env, options = {}) {
  try {
    const ctx = prContext(root, env);
    if (!ctx) return null;
    verifyLocalControl(root, ctx);
    const baseTree = tree(root, ctx.base),
      headTree = tree(root, ctx.head);
    if (!scope(baseTree, headTree).eligible?.length) return null;
    const platformProof = findPlatformResult({
      ...ctx,
      main: ctx.base,
      repoDir: root,
      ...(options.read ? { read: options.read } : {}),
    });
    if (!platformProof.artifactArchive) return null;
    const now = Date.now(),
      runtime = (options.runtime ?? runtimeEnvironment)(root);
    const plan = decide({ ...ctx, baseTree, headTree, env: runtime, now, ...platformProof });
    if (!plan.reuse.length) return null;
    const directory = mkdtempSync(resolve(runnerTemp(env), 'kt-coverage-admission-'));
    const archive = platformProof.artifactArchive;
    exactZipReceipt(platformProof.platform, archive);
    writeFileSync(resolve(directory, 'native-proof.zip'), archive, { flag: 'wx', mode: 0o600 });
    const receipt = {
      schema: 1,
      ...ctx,
      environment: runtime,
      platform: platformProof.platform,
      selectedOwners: plan.reuse,
      preparedAt: now,
    };
    const bytes = Buffer.from(JSON.stringify(receipt));
    const path = resolve(directory, 'admission.json');
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    assert(env.GITHUB_OUTPUT);
    writeFileSync(
      env.GITHUB_OUTPUT,
      'receipt_path=' + path + '\nreceipt_sha256=' + sha(bytes) + '\n',
      { flag: 'a' },
    );
    console.log(
      JSON.stringify({
        event: 'coverage-admission',
        head: ctx.head,
        base: ctx.base,
        reuseCandidates: plan.reuse,
        run: plan.run,
        nativeRunId: platformProof.platform.runId,
        nativeAttempt: platformProof.platform.runAttempt,
      }),
    );
    return { path, digest: sha(bytes) };
  } catch {
    console.log('Coverage admission unavailable; execute full current coverage.');
    return null;
  }
}

// The PR quality runner has no GH_TOKEN. Only the read-only base preflight output can provide
// a digest of the independently retrieved platform result. Recheck all inputs before using it.
export function loadAdmission(root, env = process.env, options = {}) {
  try {
    const ctx = prContext(root, env);
    if (!ctx || !env.KT_COVERAGE_RECEIPT_PATH || !hex(env.KT_COVERAGE_RECEIPT_SHA256, 64))
      return null;
    verifyLocalControl(root, ctx);
    const temp = runnerTemp(env),
      path = env.KT_COVERAGE_RECEIPT_PATH;
    const directory = dirname(path);
    assert(
      dirname(directory) === temp &&
        /^kt-coverage-admission-[A-Za-z0-9]+$/u.test(basename(directory)) &&
        basename(path) === 'admission.json',
    );
    const directoryStat = lstatSync(directory);
    assert(
      directoryStat.isDirectory() &&
        directoryStat.mode % 64 === 0 &&
        realpathSync(directory) === directory,
    );
    const bytes = confinedPrivateFile(directory, path, 128 * 1024);
    assert.equal(sha(bytes), env.KT_COVERAGE_RECEIPT_SHA256);
    const receipt = JSON.parse(bytes.toString('utf8'));
    assert(
      receipt.schema === 1 &&
        receipt.base === ctx.base &&
        receipt.head === ctx.head &&
        Number.isSafeInteger(receipt.preparedAt) &&
        receipt.preparedAt <= Date.now() &&
        Date.now() - receipt.preparedAt < 3600 * 1000,
    );
    const archive = confinedPrivateFile(directory, 'native-proof.zip', 64 * 1024 * 1024);
    exactZipReceipt(receipt.platform, archive);
    const runtime = (options.runtime ?? runtimeEnvironment)(root);
    assert.deepEqual(runtime, receipt.environment);
    const p = {
      ...ctx,
      baseTree: tree(root, ctx.base),
      headTree: tree(root, ctx.head),
      env: runtime,
      platform: receipt.platform,
      artifactArchive: archive,
      now: Date.now(),
      trustedMainAncestry: true,
    };
    const plan = decide(p);
    assert(plan.reuse.length > 0);
    assert.deepEqual(plan.reuse, receipt.selectedOwners);
    const { proof, reports } = decodeArchive(archive);
    const historicalReports = {},
      historicalRaw = {},
      reusedPackages = [];
    for (const owner of plan.reuse) {
      const prior = proof.packages.find((x) => x.owner === owner);
      historicalRaw[owner] = reports[owner];
      historicalReports[owner] = JSON.parse(reports[owner].toString('utf8'));
      reusedPackages.push({
        owner,
        origin: 'historical-native',
        executed: false,
        base: ctx.base,
        head: ctx.head,
        nativeWorkflowId: receipt.platform.workflowId,
        nativeRunId: receipt.platform.runId,
        nativeAttempt: receipt.platform.runAttempt,
        nativeCoverageRunId: prior.nativeRunId,
        proofArtifactDigest: receipt.platform.artifactDigest,
        closure: prior.closure,
        reportHash: prior.reportHash,
        priorStartedAtMs: prior.startedAtMs,
        priorFinishedAtMs: prior.finishedAtMs,
      });
    }
    return {
      run: plan.run,
      reuse: plan.reuse,
      reusedPackages,
      historicalReports,
      historicalRaw,
      provenance: {
        ...plan.provenance,
        admissionDigest: env.KT_COVERAGE_RECEIPT_SHA256,
        artifactDigest: receipt.platform.artifactDigest,
      },
    };
  } catch {
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) prepare();
