#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readManifestContext, validateEvidence } from './verify-evidence.mjs';

const digestPattern = /^[a-f0-9]{64}$/u;

export function verifyM4ReleaseReportBytes(bytes, bindingBytes, expected, acceptanceManifest) {
  const reportSha256 = createHash('sha256').update(bytes).digest('hex');
  assert.match(expected.reportSha256 ?? '', digestPattern, 'expected report SHA-256 is invalid');
  assert.equal(
    reportSha256,
    expected.reportSha256,
    'M4 report SHA-256 does not match the verified artifact',
  );
  const binding = JSON.parse(bindingBytes.toString('utf8'));
  assert.deepEqual(
    binding,
    {
      schemaVersion: 1,
      controlSha: expected.controlSha,
      commitSha: expected.commitSha,
      runId: expected.runId,
      apiDigest: expected.apiDigest,
      webDigest: expected.webDigest,
      reportSha256,
      journeyViewports: 14,
    },
    'M4 binding summary does not match this controlled release run',
  );
  assert.match(expected.controlSha ?? '', /^[a-f0-9]{40}$/u, 'release control SHA is invalid');
  const report = JSON.parse(bytes.toString('utf8'));
  const summary = validateEvidence(
    report,
    {
      suiteId: 'mvp-full',
      commitSha: expected.commitSha,
      runId: expected.runId,
      apiDigest: expected.apiDigest,
      webDigest: expected.webDigest,
    },
    acceptanceManifest,
  );
  assert.equal(summary.journeys, 14, 'M4 report must contain exactly 14 journey/viewports');
  return { reportSha256, ...summary };
}

function parseArguments(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    assert.ok(flag?.startsWith('--'), `expected a flag, received ${flag ?? 'end of arguments'}`);
    assert.ok(
      [
        '--report',
        '--manifest',
        '--binding-summary',
        '--report-sha256',
        '--control-sha',
        '--commit-sha',
        '--run-id',
        '--api-digest',
        '--web-digest',
      ].includes(flag),
      `unknown option ${flag}`,
    );
    assert.ok(args[index + 1] && !args[index + 1].startsWith('--'), `${flag} needs a value`);
    assert.ok(!values.has(flag), `${flag} was provided twice`);
    values.set(flag, args[index + 1]);
  }
  for (const flag of [
    '--report',
    '--manifest',
    '--binding-summary',
    '--report-sha256',
    '--control-sha',
    '--commit-sha',
    '--run-id',
    '--api-digest',
    '--web-digest',
  ])
    assert.ok(values.has(flag), `missing required option ${flag}`);
  return {
    reportPath: values.get('--report'),
    manifestPath: values.get('--manifest'),
    bindingPath: values.get('--binding-summary'),
    expected: {
      reportSha256: values.get('--report-sha256'),
      controlSha: values.get('--control-sha'),
      commitSha: values.get('--commit-sha'),
      runId: values.get('--run-id'),
      apiDigest: values.get('--api-digest'),
      webDigest: values.get('--web-digest'),
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { reportPath, bindingPath, manifestPath, expected } = parseArguments(process.argv.slice(2));
  const summary = verifyM4ReleaseReportBytes(
    readFileSync(reportPath),
    readFileSync(bindingPath),
    expected,
    readManifestContext(manifestPath),
  );
  process.stdout.write(
    `M4 release report verified: sha256:${summary.reportSha256}, ${summary.journeys} journey/viewports, ${summary.steps} steps.\n`,
  );
}
