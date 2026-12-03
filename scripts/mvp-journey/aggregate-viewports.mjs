#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { readManifestContext } from './verify-evidence.mjs';

const manifestContext = readManifestContext(new URL('./manifest.json', import.meta.url));

export function aggregateViewportReports(desktop, mobile, acceptanceManifest = manifestContext) {
  const { manifest, sha256 } = acceptanceManifest;
  const reports = [desktop, mobile];
  const expectedViewports = ['desktop', 'mobile'];
  const first = reports[0];
  const allowed = ['mvp-full', 'mvp-j04-specialty'];
  assert.ok(
    allowed.includes(first?.suiteId),
    'viewport reports must be for an allowed release suite',
  );
  const suiteId = first.suiteId;
  for (const [index, report] of reports.entries()) {
    assert.equal(report?.schemaVersion, 1, 'unsupported viewport report schema');
    assert.equal(report.suiteId, first.suiteId, 'viewport suites differ');
    assert.deepEqual(report.candidate, first.candidate, 'viewport candidate identities differ');
    assert.equal(report.candidate.manifestSha256, sha256, 'viewport manifest is stale');
    assert.ok(Array.isArray(report.journeys), 'viewport report journeys must be an array');
    assert.equal(
      report.journeys.length,
      manifest.suites[suiteId].journeys.length,
      `the ${expectedViewports[index]} report is incomplete`,
    );
    const ids = report.journeys.map((journey) => journey.journeyId).sort();
    assert.deepEqual(
      ids,
      manifest.suites[suiteId].journeys.map((journey) => journey.id).sort(),
      `the ${expectedViewports[index]} report does not include every journey`,
    );
    for (const journey of report.journeys) {
      assert.equal(
        journey.viewportId,
        expectedViewports[index],
        'report contains another viewport',
      );
      const viewport = manifest.viewports.find((item) => item.id === expectedViewports[index]);
      assert.equal(journey.innerWidth, viewport.width, 'viewport width does not match manifest');
      assert.equal(journey.innerHeight, viewport.height, 'viewport height does not match manifest');
    }
  }
  return {
    schemaVersion: 1,
    suiteId,
    candidate: first.candidate,
    journeys: [...desktop.journeys, ...mobile.journeys],
  };
}

function parseArgs(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    assert.ok(
      ['--desktop', '--mobile', '--out', '--manifest'].includes(key),
      `unknown option ${key}`,
    );
    assert.ok(args[index + 1] && !values.has(key), `${key} needs one path`);
    values.set(key, args[index + 1]);
  }
  for (const key of ['--desktop', '--mobile', '--out'])
    assert.ok(values.has(key), `${key} is required`);
  return values;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const values = parseArgs(process.argv.slice(2));
  const report = aggregateViewportReports(
    JSON.parse(readFileSync(values.get('--desktop'), 'utf8')),
    JSON.parse(readFileSync(values.get('--mobile'), 'utf8')),
    values.has('--manifest') ? readManifestContext(values.get('--manifest')) : manifestContext,
  );
  const output = values.get('--out');
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  chmodSync(output, 0o600);
  process.stdout.write(`Aggregated ${report.journeys.length} viewport cases into ${output}\n`);
}
