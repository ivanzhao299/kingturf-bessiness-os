import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  coverageRoots,
  summarizeReports,
  validateExecutedCoverage,
} from './coverage-inventory.mjs';

const sorted = (items) => [...items].sort();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Validate every old raw map against the exact current source inventory *before* any coverage omission.
// Original summarizer requires all keys, so unused owners have empty maps and a projected inventory.
export function acceptHistorical(root, inventory, admission) {
  if (!admission) return null;
  try {
    const { run, reuse, reusedPackages, historicalReports, historicalRaw, provenance } = admission;
    assert(
      Array.isArray(run) &&
        Array.isArray(reuse) &&
        reuse.length > 0 &&
        new Set([...run, ...reuse]).size === coverageRoots.length,
    );
    assert.deepEqual(sorted([...run, ...reuse]), sorted(coverageRoots));
    assert.deepEqual(sorted(reusedPackages.map((p) => p.owner)), sorted(reuse));
    assert.deepEqual(sorted(Object.keys(historicalReports)), sorted(reuse));
    assert.deepEqual(sorted(Object.keys(historicalRaw)), sorted(reuse));
    assert(
      reusedPackages.every(
        (p) =>
          p.origin === 'historical-native' &&
          p.executed === false &&
          p.base === provenance.base &&
          p.head === provenance.head &&
          p.nativeRunId === provenance.runId &&
          p.nativeAttempt === provenance.attempt &&
          p.proofArtifactDigest === provenance.artifactDigest &&
          /^[a-f0-9]{64}$/u.test(p.reportHash) &&
          /^[a-f0-9]{64}$/u.test(p.closure),
      ),
    );
    for (const owner of reuse) {
      const raw = historicalRaw[owner],
        prior = reusedPackages.find((p) => p.owner === owner);
      assert(Buffer.isBuffer(raw) && sha(raw) === prior.reportHash);
      assert.deepEqual(historicalReports[owner], JSON.parse(raw.toString('utf8')));
      const reports = Object.fromEntries(
        coverageRoots.map((k) => [k, k === owner ? historicalReports[owner] : {}]),
      );
      summarizeReports(
        root,
        inventory.filter((f) => f.owner === owner),
        reports,
      );
    }
    return admission;
  } catch {
    return null;
  }
}
// This consumes only the already verified, in-memory history plus current owned, successful processes.
// It never changes a historical run id or marks a historical package as executed now.
export function aggregateIncremental(
  root,
  inventory,
  manifest,
  expected,
  directory,
  currentReports,
  admission,
) {
  assert(
    admission && acceptHistorical(root, inventory, admission) === admission,
    'historical proof no longer admissible',
  );
  assert.equal(admission.provenance.head, expected.head);
  const { run, reuse, reusedPackages, historicalReports, provenance } = admission;
  assert.deepEqual(sorted(Object.keys(currentReports)), sorted(run));
  validateExecutedCoverage(manifest, expected, inventory, directory, run);
  for (const p of manifest.packages) {
    assert.deepEqual(
      currentReports[p.owner],
      JSON.parse(readFileSync(p.report, 'utf8')),
      'current raw coverage map does not match the executed report bytes',
    );
  }
  const summary = summarizeReports(root, inventory, { ...historicalReports, ...currentReports });
  // Schema 2 cannot be consumed by native-full proof issuer or native full release validator.
  const record = {
    ...manifest,
    schemaVersion: 2,
    kind: 'incremental-coverage',
    packages: manifest.packages.map((p) => ({ ...p, origin: 'current-executed', executed: true })),
    reusedPackages,
    provenance,
    executedOwners: run,
    reusedOwners: reuse,
  };
  return { summary, manifest: record };
}
