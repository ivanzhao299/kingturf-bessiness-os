#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readManifestContext, validateEvidence } from './verify-evidence.mjs';

export const ACCOUNT_SUITE_ID = 'account-self-service';

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const commitPattern = /^[a-f0-9]{40}$/u;
const sidecarKeys = [
  'schemaVersion',
  'suiteId',
  'viewportId',
  'commitSha',
  'controlSha',
  'runId',
  'runAttempt',
  'jobId',
  'apiDigest',
  'webDigest',
  'manifestSha256',
  'reportSha256',
  'innerWidth',
  'innerHeight',
];

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function exactKeys(value, allowed, label) {
  assert.ok(
    value && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object`,
  );
  assert.deepEqual(
    Object.keys(value).sort(),
    [...allowed].sort(),
    `${label} has missing or unapproved fields`,
  );
}

function validateExpected(expected, acceptanceManifest) {
  assert.equal(expected.suiteId, ACCOUNT_SUITE_ID, 'account evidence uses the wrong suite ID');
  assert.match(expected.commitSha ?? '', commitPattern, 'candidate commit SHA is invalid');
  assert.match(expected.controlSha ?? '', commitPattern, 'control commit SHA is invalid');
  assert.match(
    expected.runId ?? '',
    /^(?:[0-9]{1,20}|local-[a-z0-9-]{1,48})$/u,
    'workflow run ID is invalid',
  );
  assert.ok(
    Number.isInteger(expected.runAttempt) && expected.runAttempt > 0,
    'workflow run attempt is invalid',
  );
  assert.match(expected.apiDigest ?? '', digestPattern, 'API image digest is invalid');
  assert.match(expected.webDigest ?? '', digestPattern, 'Web image digest is invalid');
  assert.equal(
    acceptanceManifest.manifest.suites[ACCOUNT_SUITE_ID]?.journeys?.length,
    5,
    'account suite must define exactly five journeys',
  );
}

function readReport(path) {
  const bytes = readFileSync(path);
  return { bytes, report: JSON.parse(bytes.toString('utf8')) };
}

function viewportFor(acceptanceManifest, viewportId) {
  const viewport = acceptanceManifest.manifest.viewports.find((item) => item.id === viewportId);
  assert.ok(viewport, `viewport ${viewportId} is not registered`);
  return viewport;
}

export function createViewportBinding({
  report,
  reportBytes,
  viewportId,
  expected,
  acceptanceManifest,
  jobId,
}) {
  validateExpected(expected, acceptanceManifest);
  assert.ok(['desktop', 'mobile'].includes(viewportId), 'viewport must be desktop or mobile');
  assert.match(jobId ?? '', /^[A-Za-z0-9_. -]{1,120}$/u, 'job identity is invalid');
  assert.doesNotMatch(
    jobId,
    /https?:\/\/|password|token|secret|bearer/iu,
    'job identity contains a forbidden value',
  );

  const viewport = viewportFor(acceptanceManifest, viewportId);
  exactKeys(report, ['schemaVersion', 'suiteId', 'candidate', 'journeys'], 'viewport report');
  assert.equal(report.schemaVersion, 1, 'unsupported viewport report schema');
  assert.equal(report.suiteId, ACCOUNT_SUITE_ID, 'viewport report uses the wrong suite');
  exactKeys(
    report.candidate,
    ['commitSha', 'runId', 'apiDigest', 'webDigest', 'manifestSha256'],
    'report candidate',
  );
  assert.deepEqual(
    report.candidate,
    {
      commitSha: expected.commitSha,
      runId: expected.runId,
      apiDigest: expected.apiDigest,
      webDigest: expected.webDigest,
      manifestSha256: acceptanceManifest.sha256,
    },
    'report candidate identity differs from trusted workflow inputs',
  );
  assert.equal(report.journeys.length, 5, 'viewport report must contain exactly five scenarios');

  const expectedIds = acceptanceManifest.manifest.suites[ACCOUNT_SUITE_ID].journeys
    .map((journey) => journey.id)
    .sort();
  const actualIds = [];
  for (const journey of report.journeys) {
    assert.equal(journey.viewportId, viewportId, 'viewport report contains another viewport');
    assert.equal(journey.innerWidth, viewport.width, 'viewport width does not match manifest');
    assert.equal(journey.innerHeight, viewport.height, 'viewport height does not match manifest');
    assert.equal(journey.status, 'passed', 'all account scenarios must pass');
    actualIds.push(journey.journeyId);
  }
  assert.deepEqual(
    actualIds.sort(),
    expectedIds,
    'viewport report has missing, extra, or duplicate scenarios',
  );

  return {
    schemaVersion: 1,
    suiteId: ACCOUNT_SUITE_ID,
    viewportId,
    commitSha: expected.commitSha,
    controlSha: expected.controlSha,
    runId: expected.runId,
    runAttempt: expected.runAttempt,
    jobId,
    apiDigest: expected.apiDigest,
    webDigest: expected.webDigest,
    manifestSha256: acceptanceManifest.sha256,
    reportSha256: hash(reportBytes),
    innerWidth: viewport.width,
    innerHeight: viewport.height,
  };
}

function validateViewportBinding({
  report,
  reportBytes,
  binding,
  viewportId,
  expected,
  acceptanceManifest,
}) {
  assert.ok(
    Buffer.isBuffer(reportBytes) || reportBytes instanceof Uint8Array,
    `${viewportId} report bytes are required`,
  );
  exactKeys(binding, sidecarKeys, `${viewportId} binding`);
  const expectedBinding = createViewportBinding({
    report,
    reportBytes,
    viewportId,
    expected,
    acceptanceManifest,
    jobId: binding.jobId,
  });
  assert.deepEqual(
    binding,
    expectedBinding,
    `${viewportId} binding does not match report and trusted workflow identity`,
  );
  return expectedBinding;
}

export function aggregateAccountReports({
  desktop,
  desktopBinding,
  mobile,
  mobileBinding,
  expected,
  acceptanceManifest,
}) {
  validateExpected(expected, acceptanceManifest);
  const desktopIdentity = validateViewportBinding({
    report: desktop.report,
    reportBytes: desktop.reportBytes ?? desktop.bytes,
    binding: desktopBinding,
    viewportId: 'desktop',
    expected,
    acceptanceManifest,
  });
  const mobileIdentity = validateViewportBinding({
    report: mobile.report,
    reportBytes: mobile.reportBytes ?? mobile.bytes,
    binding: mobileBinding,
    viewportId: 'mobile',
    expected,
    acceptanceManifest,
  });
  assert.notEqual(
    desktopIdentity.reportSha256,
    mobileIdentity.reportSha256,
    'desktop and mobile evidence must be separate raw reports',
  );

  const aggregate = {
    schemaVersion: 1,
    suiteId: ACCOUNT_SUITE_ID,
    candidate: desktop.report.candidate,
    journeys: [...desktop.report.journeys, ...mobile.report.journeys],
  };
  const summary = validateEvidence(aggregate, expected, acceptanceManifest);
  assert.equal(summary.journeys, 10, 'account aggregate must include five scenarios per viewport');

  const aggregateBinding = {
    schemaVersion: 1,
    suiteId: ACCOUNT_SUITE_ID,
    commitSha: expected.commitSha,
    controlSha: expected.controlSha,
    runId: expected.runId,
    runAttempt: expected.runAttempt,
    apiDigest: expected.apiDigest,
    webDigest: expected.webDigest,
    manifestSha256: acceptanceManifest.sha256,
    reportSha256: hash(Buffer.from(`${JSON.stringify(aggregate, null, 2)}\n`)),
    viewportBindings: [desktopIdentity, mobileIdentity].map((binding) => ({
      viewportId: binding.viewportId,
      jobId: binding.jobId,
      reportSha256: binding.reportSha256,
      bindingSha256: hash(Buffer.from(`${JSON.stringify(binding, null, 2)}\n`)),
    })),
  };
  return { aggregate, aggregateBinding, summary };
}

export function verifyAccountAggregate({
  desktop,
  desktopBinding,
  mobile,
  mobileBinding,
  aggregate,
  aggregateBytes,
  aggregateBinding,
  expected,
  acceptanceManifest,
}) {
  const result = aggregateAccountReports({
    desktop,
    desktopBinding,
    mobile,
    mobileBinding,
    expected,
    acceptanceManifest,
  });
  assert.deepEqual(
    aggregate,
    result.aggregate,
    'aggregate report differs from the revalidated viewport reports',
  );
  assert.equal(
    hash(aggregateBytes),
    result.aggregateBinding.reportSha256,
    'aggregate report bytes do not match its binding',
  );
  assert.deepEqual(
    aggregateBinding,
    result.aggregateBinding,
    'aggregate binding differs from independently revalidated viewport evidence',
  );
  return result.summary;
}

function parseArgs(args) {
  const [command, ...flags] = args;
  assert.ok(
    ['bind', 'aggregate', 'verify'].includes(command),
    'command must be bind, aggregate, or verify',
  );
  const allowed =
    command === 'bind'
      ? [
          '--report',
          '--viewport',
          '--commit-sha',
          '--control-sha',
          '--run-id',
          '--run-attempt',
          '--api-digest',
          '--web-digest',
          '--manifest',
          '--out',
          '--job-id',
        ]
      : command === 'aggregate'
        ? [
            '--desktop-report',
            '--desktop-binding',
            '--mobile-report',
            '--mobile-binding',
            '--commit-sha',
            '--control-sha',
            '--run-id',
            '--run-attempt',
            '--api-digest',
            '--web-digest',
            '--manifest',
            '--out',
            '--binding-out',
          ]
        : [
            '--desktop-report',
            '--desktop-binding',
            '--mobile-report',
            '--mobile-binding',
            '--report',
            '--binding',
            '--commit-sha',
            '--control-sha',
            '--run-id',
            '--run-attempt',
            '--api-digest',
            '--web-digest',
            '--manifest',
          ];
  const values = new Map();
  for (let index = 0; index < flags.length; index += 2) {
    const key = flags[index];
    assert.ok(allowed.includes(key), `unknown option ${key}`);
    assert.ok(
      flags[index + 1] && !flags[index + 1].startsWith('--') && !values.has(key),
      `${key} needs one value`,
    );
    values.set(key, flags[index + 1]);
  }
  for (const key of allowed) assert.ok(values.has(key), `missing required option ${key}`);
  return { command, values };
}

function expectedFromArgs(values) {
  const runAttempt = Number(values.get('--run-attempt'));
  return {
    suiteId: ACCOUNT_SUITE_ID,
    commitSha: values.get('--commit-sha'),
    controlSha: values.get('--control-sha'),
    runId: values.get('--run-id'),
    runAttempt,
    apiDigest: values.get('--api-digest'),
    webDigest: values.get('--web-digest'),
  };
}

function writeNewPrivateFile(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
}

function readViewportInputs(values) {
  return {
    desktop: readReport(values.get('--desktop-report')),
    desktopBinding: JSON.parse(readFileSync(values.get('--desktop-binding'), 'utf8')),
    mobile: readReport(values.get('--mobile-report')),
    mobileBinding: JSON.parse(readFileSync(values.get('--mobile-binding'), 'utf8')),
  };
}

function main() {
  try {
    const { command, values } = parseArgs(process.argv.slice(2));
    const acceptanceManifest = readManifestContext(
      values.get('--manifest') ?? fileURLToPath(new URL('./manifest.json', import.meta.url)),
    );
    const expected = expectedFromArgs(values);
    validateExpected(expected, acceptanceManifest);

    if (command === 'bind') {
      const { bytes, report } = readReport(values.get('--report'));
      const binding = createViewportBinding({
        report,
        reportBytes: bytes,
        viewportId: values.get('--viewport'),
        expected,
        acceptanceManifest,
        jobId: values.get('--job-id'),
      });
      writeNewPrivateFile(values.get('--out'), binding);
      process.stdout.write(
        `Bound ${binding.viewportId} account evidence for ${binding.commitSha}.\n`,
      );
      return;
    }

    const inputs = readViewportInputs(values);
    const result = aggregateAccountReports({ ...inputs, expected, acceptanceManifest });
    if (command === 'aggregate') {
      writeNewPrivateFile(values.get('--out'), result.aggregate);
      writeNewPrivateFile(values.get('--binding-out'), result.aggregateBinding);
      process.stdout.write(
        `Verified ${result.summary.journeys} account viewport scenarios for ${expected.commitSha}.\n`,
      );
      return;
    }

    const aggregateBytes = readFileSync(values.get('--report'));
    const aggregate = JSON.parse(aggregateBytes.toString('utf8'));
    const binding = JSON.parse(readFileSync(values.get('--binding'), 'utf8'));
    const summary = verifyAccountAggregate({
      ...inputs,
      aggregate,
      aggregateBytes,
      aggregateBinding: binding,
      expected,
      acceptanceManifest,
    });
    process.stdout.write(
      `Reverified ${summary.journeys} account viewport scenarios for ${expected.commitSha}.\n`,
    );
  } catch (error) {
    process.stderr.write(`Account journey evidence rejected: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
