/* Optional issuer only. Invoke after original fresh pnpm ci:local success on protected main push.
 * No cached evidence is accepted by this producer. On failure simply withhold optimization.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { owners, tree, issue, envelope, runtimeEnvironment } from './kt-coverage-plan.mjs';
import {
  productionInventory,
  validateRunManifest,
  coverageToolVersions,
  sourceHash,
  summarizeReports,
  coverageDeficits,
} from './coverage-inventory.mjs';

const root = realpathSync(process.cwd());
const sha = (v) => createHash('sha256').update(v).digest('hex');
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
const nativeBegin = Number(process.env.KT_NATIVE_COVERAGE_BEGIN_MS);
const runId = Number(process.env.GITHUB_RUN_ID);
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const commit = process.env.GITHUB_SHA;
const k = 'docs/evidence/harness-stage5-coverage-baseline-2026-10-17.json';
function emit() {
  assert(
    process.env.GITHUB_ACTIONS === 'true' &&
      process.env.GITHUB_REPOSITORY === 'ivanzhao299/kingturf-bessiness-os' &&
      process.env.GITHUB_EVENT_NAME === 'push' &&
      process.env.GITHUB_REF === 'refs/heads/main',
  );
  assert(typeof commit === 'string' && /^[a-f0-9]{40}$/u.test(commit));
  assert(Number.isSafeInteger(runId) && runId > 0 && Number.isSafeInteger(attempt) && attempt > 0);
  assert(Number.isSafeInteger(nativeBegin) && nativeBegin > 0 && nativeBegin <= Date.now());
  assert.equal(cmd('git', ['rev-parse', 'HEAD']), commit);
  assert.equal(cmd('git', ['status', '--porcelain']), '');
  const currentInventory = productionInventory(root),
    coverage = resolve(root, 'coverage');
  const present = [];
  for (const file of readdirSync(coverage, { withFileTypes: true })) {
    if (!file.isDirectory() || !/^run-[a-f0-9-]{36}$/u.test(file.name)) continue;
    const directory = resolve(coverage, file.name),
      path = resolve(directory, 'result.json');
    let result;
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.nlink !== 1 || st.size > 8 * 1024 * 1024) continue;
      result = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      continue;
    }
    if (result.manifest?.head === commit && result.manifest.startedAtMs >= nativeBegin)
      present.push({ directory, result });
  }
  assert.equal(present.length, 1, 'exact current fresh native coverage result unavailable');
  const { result, directory } = present[0];
  const manifest = result.manifest;
  assert.equal(manifest.inventoryHash, sourceHash(JSON.stringify(currentInventory)));
  assert.deepEqual(currentInventory, result.inventory);
  validateRunManifest(
    manifest,
    {
      runId: manifest.runId,
      head: commit,
      inventoryHash: manifest.inventoryHash,
      startedAtMs: manifest.startedAtMs,
      versions: coverageToolVersions,
    },
    currentInventory,
    directory,
  );
  const raw = Object.fromEntries(
    owners.map((o) => [
      o,
      readFileSync(resolve(directory, o.replaceAll('/', '-'), 'coverage-final.json')),
    ]),
  );
  const reports = Object.fromEntries(owners.map((o) => [o, JSON.parse(raw[o].toString('utf8'))]));
  const summary = summarizeReports(root, currentInventory, reports);
  assert.equal(
    sha(readFileSync(resolve(root, k))),
    '73bf74135208cdba109401f2d37507ac81ac7ba03cd9beb497feec849bc6a8ed',
  );
  const baseline = JSON.parse(readFileSync(resolve(root, k), 'utf8'));
  assert.equal(baseline.schemaVersion, 1);
  assert.deepEqual(coverageDeficits(summary, baseline.summary), []);
  assert.deepEqual(summary, result.summary);
  assert.deepEqual(result.deficits, []);
  const env = runtimeEnvironment(root),
    proof = issue({
      repo: process.env.GITHUB_REPOSITORY,
      commit,
      runId,
      attempt,
      env,
      result,
      reports: raw,
      entries: tree(root, commit),
      now: Date.now(),
    });
  const output = resolve(val('RUNNER_TEMP'), 'kt-coverage-proof-' + runId + '-' + attempt);
  mkdirSync(output, { mode: 0o700 });
  const document = envelope(proof, raw);
  assert(Buffer.byteLength(document) < 190 * 1024 * 1024, 'evidence exceeds safe prototype bound');
  writeFileSync(resolve(output, 'kt-native-coverage.json'), document, { mode: 0o600, flag: 'wx' });
  // Only the non-secret staging path; output directory is fresh and private.
  writeFileSync(val('GITHUB_OUTPUT'), 'ready=true\npath=' + output + '/kt-native-coverage.json\n', {
    flag: 'a',
  });
}
try {
  emit();
} catch {
  console.warn(
    'Native coverage proof withheld; original complete CI result remains authoritative.',
  );
}
