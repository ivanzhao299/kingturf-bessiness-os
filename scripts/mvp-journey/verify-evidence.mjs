#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const manifestPath = fileURLToPath(new URL('./manifest.json', import.meta.url));
const manifestContext = readManifestContext(manifestPath);
export const manifestSha256 = manifestContext.sha256;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const rolePattern = /^[A-Z][A-Z0-9_]{1,63}$/u;
const codePattern = /^[A-Z][A-Z0-9_]{1,63}$/u;

function exactKeys(value, allowed, label) {
  assert.ok(
    value && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object`,
  );
  assert.deepEqual(
    Object.keys(value).sort(),
    [...allowed].sort(),
    `${label} contains missing or unapproved fields`,
  );
}

function validId(value, label) {
  assert.match(value ?? '', uuidPattern, `${label} must be a UUID`);
}

function scalar(value, label) {
  assert.ok(
    value === null || ['string', 'number', 'boolean'].includes(typeof value),
    `${label} must be a low-sensitivity scalar`,
  );
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${label} must be finite`);
  if (typeof value === 'string') {
    assert.ok(value.length <= 128, `${label} is too long for a safe evidence value`);
    assert.doesNotMatch(
      value,
      /@|https?:\/\/|password|token|secret|bearer/iu,
      `${label} may contain personal or authentication data`,
    );
  }
}

function validateObservation(observation, contract, expectedOutcome, label) {
  const requiredKeys = [
    'outcome',
    'actorRole',
    'actorEmployeeId',
    'testSessionBindingId',
    'objectId',
    'requestId',
    'statusCode',
  ];
  const receiptRequired = contract.requireReceipt !== false;
  const outcomeKey =
    expectedOutcome === 'rejected' || expectedOutcome === 'rolled-back'
      ? 'errorCode'
      : expectedOutcome === 'observed' || !receiptRequired
        ? null
        : 'receiptId';
  exactKeys(observation, outcomeKey ? [...requiredKeys, outcomeKey] : requiredKeys, label);
  assert.equal(observation.outcome, expectedOutcome, `${label} has the wrong outcome`);
  assert.ok(
    Number.isInteger(observation.statusCode) &&
      observation.statusCode >= 100 &&
      observation.statusCode <= 599,
    `${label}.statusCode is invalid`,
  );
  assert.match(observation.actorRole ?? '', rolePattern, `${label} needs a role key`);
  assert.equal(observation.actorRole, contract.actorRole, `${label} used the wrong actor role`);
  validId(observation.actorEmployeeId, `${label}.actorEmployeeId`);
  validId(observation.testSessionBindingId, `${label}.testSessionBindingId`);
  validId(observation.objectId, `${label}.objectId`);
  validId(observation.requestId, `${label}.requestId`);
  if (expectedOutcome === 'rejected') {
    assert.match(observation.errorCode ?? '', codePattern, `${label}.errorCode is invalid`);
    assert.ok(
      observation.statusCode >= 400 && observation.statusCode < 500,
      `${label} rejection must have an HTTP 4xx status`,
    );
    if (contract.errorCode !== undefined)
      assert.equal(
        observation.errorCode,
        contract.errorCode,
        `${label} rejection has the wrong error code`,
      );
  } else if (expectedOutcome === 'rolled-back') {
    assert.equal(observation.statusCode, 500, `${label} rollback must have HTTP 500 status`);
    assert.match(observation.errorCode ?? '', codePattern, `${label}.errorCode is invalid`);
    assert.equal(
      observation.errorCode,
      contract.errorCode,
      `${label} rollback error code does not match the manifest`,
    );
  } else {
    assert.ok(
      observation.statusCode >= 200 && observation.statusCode < 300,
      `${label} successful observation must have an HTTP 2xx status`,
    );
    if (expectedOutcome !== 'observed' && receiptRequired)
      validId(observation.receiptId, `${label}.receiptId`);
  }
}

function validateStep(step, contract, label) {
  exactKeys(step, ['id', 'observations', 'assertions'], label);
  assert.equal(step.id, contract.id, `${label} is out of order or has the wrong ID`);
  const actualOutcomes = step.observations?.map((entry) => entry.outcome);
  assert.deepEqual(
    actualOutcomes?.slice().sort(),
    contract.outcomes.slice().sort(),
    `${label} did not record every required command outcome`,
  );
  assert.equal(
    step.observations.length,
    contract.actorRoles.length,
    `${label} actor role contract must cover every observation`,
  );
  step.observations.forEach((entry, index) =>
    validateObservation(
      entry,
      { ...contract, actorRole: contract.actorRoles[index] },
      entry.outcome,
      `${label}.observations[${index}]`,
    ),
  );
  if (contract.sameReceipt) {
    const receipts = step.observations.map((entry) => entry.receiptId);
    assert.ok(
      receipts.every((receipt) => receipt === receipts[0]),
      `${label} must replay the original receipt`,
    );
  }
  assert.ok(
    Array.isArray(step.assertions) && step.assertions.length > 0,
    `${label} needs checked assertions`,
  );
  for (const [index, assertion] of step.assertions.entries()) {
    exactKeys(assertion, ['name', 'expected', 'actual'], `${label}.assertions[${index}]`);
    assert.match(
      assertion.name ?? '',
      /^[a-z][a-zA-Z0-9_.-]{1,63}$/u,
      `${label} assertion name is invalid`,
    );
    scalar(assertion.expected, `${label}.assertions[${index}].expected`);
    scalar(assertion.actual, `${label}.assertions[${index}].actual`);
    assert.deepEqual(
      assertion.actual,
      assertion.expected,
      `${label} assertion ${assertion.name} failed`,
    );
  }
  if (contract.requiredAssertionNames !== undefined) {
    assert.ok(
      Array.isArray(contract.requiredAssertionNames) && contract.requiredAssertionNames.length > 0,
      `${label} manifest requiredAssertionNames must be a non-empty array`,
    );
    const actualNames = new Set(step.assertions.map((assertion) => assertion.name));
    for (const name of contract.requiredAssertionNames) {
      assert.ok(actualNames.has(name), `${label} is missing required assertion ${name}`);
    }
  }
}

function validateDistinctActors(result, journey, label) {
  for (const [
    stepAId,
    observationAIndex,
    stepBId,
    observationBIndex,
  ] of journey.distinctActorSteps ?? []) {
    const stepA = result.steps.find((step) => step.id === stepAId);
    const stepB = result.steps.find((step) => step.id === stepBId);
    assert.ok(stepA && stepB, `${label} distinct actor contract references a missing step`);
    const actorA = stepA.observations[observationAIndex];
    const actorB = stepB.observations[observationBIndex];
    assert.ok(
      actorA && actorB,
      `${label} distinct actor contract references a missing observation`,
    );
    assert.notEqual(
      actorA.actorEmployeeId,
      actorB.actorEmployeeId,
      `${label} must bind distinct employees to these actor steps`,
    );
    assert.notEqual(
      actorA.testSessionBindingId,
      actorB.testSessionBindingId,
      `${label} must bind approval to a separate authenticated browser session`,
    );
  }
}

export function readManifestContext(path = manifestPath) {
  const bytes = readFileSync(path);
  return {
    manifest: JSON.parse(bytes.toString('utf8')),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

export function validateEvidence(report, expected, acceptanceManifest = manifestContext) {
  exactKeys(report, ['schemaVersion', 'suiteId', 'candidate', 'journeys'], 'report');
  assert.equal(report.schemaVersion, 1, 'unsupported report schema');
  assert.equal(report.suiteId, expected.suiteId, 'report suite does not match this verification');
  const { manifest: expectedManifest, sha256: expectedManifestSha256 } = acceptanceManifest;
  const suite = expectedManifest.suites[expected.suiteId];
  assert.ok(suite, 'suite is not registered in the acceptance manifest');
  exactKeys(
    report.candidate,
    ['commitSha', 'runId', 'apiDigest', 'webDigest', 'manifestSha256'],
    'candidate',
  );
  assert.equal(
    report.candidate.commitSha,
    expected.commitSha,
    'report commit SHA does not match the checked out candidate',
  );
  assert.equal(
    report.candidate.runId,
    expected.runId,
    'report run ID does not match this workflow run',
  );
  assert.equal(
    report.candidate.apiDigest,
    expected.apiDigest,
    'report API image digest does not match this candidate',
  );
  assert.equal(
    report.candidate.webDigest,
    expected.webDigest,
    'report Web image digest does not match this candidate',
  );
  assert.equal(
    report.candidate.manifestSha256,
    expectedManifestSha256,
    'report journey manifest is stale',
  );
  assert.match(report.candidate.commitSha, /^[a-f0-9]{40}$/u, 'candidate commit SHA is invalid');
  assert.match(
    report.candidate.runId,
    /^(?:[0-9]{1,20}|local-[a-z0-9-]{1,48})$/u,
    'workflow run ID is invalid',
  );
  assert.match(report.candidate.apiDigest, digestPattern, 'API image digest is invalid');
  assert.match(report.candidate.webDigest, digestPattern, 'Web image digest is invalid');

  const expectedPairs = new Map();
  for (const journey of suite.journeys) {
    for (const viewport of expectedManifest.viewports)
      expectedPairs.set(`${journey.id}:${viewport.id}`, { journey, viewport });
  }
  assert.ok(Array.isArray(report.journeys), 'journeys must be an array');
  assert.equal(
    report.journeys.length,
    expectedPairs.size,
    'report must contain every journey and viewport exactly once',
  );

  const actualPairs = new Set();
  for (const [index, result] of report.journeys.entries()) {
    const label = `journeys[${index}]`;
    exactKeys(
      result,
      ['journeyId', 'viewportId', 'innerWidth', 'innerHeight', 'status', 'steps'],
      label,
    );
    const pair = `${result.journeyId}:${result.viewportId}`;
    assert.ok(expectedPairs.has(pair), `${label} is not in the approved journey matrix`);
    assert.ok(!actualPairs.has(pair), `${label} duplicates ${pair}`);
    actualPairs.add(pair);
    const { journey, viewport } = expectedPairs.get(pair);
    assert.equal(result.status, 'passed', `${pair} did not pass`);
    assert.equal(result.innerWidth, viewport.width, `${pair} used the wrong browser innerWidth`);
    assert.equal(result.innerHeight, viewport.height, `${pair} used the wrong browser innerHeight`);
    assert.ok(Array.isArray(result.steps), `${pair} steps must be an array`);
    assert.equal(
      result.steps.length,
      journey.steps.length,
      `${pair} has a missing or extra required step`,
    );
    journey.steps.forEach((step, stepIndex) =>
      validateStep(result.steps[stepIndex], step, `${pair}.steps[${stepIndex}]`),
    );
    validateDistinctActors(result, journey, pair);
  }
  assert.equal(
    actualPairs.size,
    expectedPairs.size,
    'one or more required journey/viewports are missing',
  );
  for (const journey of suite.journeys) {
    const desktop = report.journeys.find(
      (item) => item.journeyId === journey.id && item.viewportId === 'desktop',
    );
    const mobile = report.journeys.find(
      (item) => item.journeyId === journey.id && item.viewportId === 'mobile',
    );
    assert.ok(desktop && mobile, `${journey.id} needs independent desktop/mobile cases`);
    for (let stepIndex = 0; stepIndex < journey.steps.length; stepIndex++) {
      const desktopStep = desktop.steps[stepIndex];
      const mobileStep = mobile.steps[stepIndex];
      for (
        let observationIndex = 0;
        observationIndex < desktopStep.observations.length;
        observationIndex++
      ) {
        const desktopObservation = desktopStep.observations[observationIndex];
        const mobileObservation = mobileStep.observations[observationIndex];
        if (expected.suiteId === 'mvp-full') {
          assert.notEqual(
            desktopObservation.objectId,
            mobileObservation.objectId,
            `${journey.id}.${desktopStep.id} reused a business object across viewport databases`,
          );
          assert.notEqual(
            desktopObservation.actorEmployeeId,
            mobileObservation.actorEmployeeId,
            `${journey.id}.${desktopStep.id} reused an employee identity across viewport databases`,
          );
        }
        assert.notEqual(
          desktopObservation.testSessionBindingId,
          mobileObservation.testSessionBindingId,
          `${journey.id}.${desktopStep.id} reused a test session binding across viewports`,
        );
      }
    }
  }
  return {
    journeys: actualPairs.size,
    steps:
      suite.journeys.reduce((sum, journey) => sum + journey.steps.length, 0) *
      expectedManifest.viewports.length,
  };
}

function parseArguments(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    assert.ok(flag?.startsWith('--'), `expected a flag, received ${flag ?? 'end of arguments'}`);
    assert.ok(
      [
        '--report',
        '--suite',
        '--commit-sha',
        '--run-id',
        '--api-digest',
        '--web-digest',
        '--manifest',
      ].includes(flag),
      `unknown option ${flag}`,
    );
    assert.ok(args[index + 1] && !args[index + 1].startsWith('--'), `${flag} needs a value`);
    assert.ok(!values.has(flag), `${flag} was provided twice`);
    values.set(flag, args[index + 1]);
  }
  const required = [
    '--report',
    '--suite',
    '--commit-sha',
    '--run-id',
    '--api-digest',
    '--web-digest',
  ];
  for (const flag of required) assert.ok(values.has(flag), `missing required option ${flag}`);
  return {
    reportPath: values.get('--report'),
    manifestPath: values.get('--manifest'),
    expected: {
      suiteId: values.get('--suite'),
      commitSha: values.get('--commit-sha'),
      runId: values.get('--run-id'),
      apiDigest: values.get('--api-digest'),
      webDigest: values.get('--web-digest'),
    },
  };
}

function main() {
  try {
    const {
      reportPath,
      manifestPath: requestedManifestPath,
      expected,
    } = parseArguments(process.argv.slice(2));
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const summary = validateEvidence(
      report,
      expected,
      requestedManifestPath ? readManifestContext(requestedManifestPath) : manifestContext,
    );
    process.stdout.write(
      `Journey evidence accepted for ${expected.commitSha}: ${summary.journeys} journey/viewports, ${summary.steps} recorded steps.\n`,
    );
  } catch (error) {
    process.stderr.write(`Journey evidence rejected: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
