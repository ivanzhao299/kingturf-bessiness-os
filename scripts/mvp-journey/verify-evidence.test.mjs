import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateEvidence } from './verify-evidence.mjs';
import { aggregateViewportReports } from './aggregate-viewports.mjs';

const manifestPath = fileURLToPath(new URL('./manifest.json', import.meta.url));
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString('utf8'));
const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const expected = {
  suiteId: 'mvp-full',
  commitSha: 'a'.repeat(40),
  runId: '1234567890',
  apiDigest: `sha256:${'b'.repeat(64)}`,
  webDigest: `sha256:${'c'.repeat(64)}`,
};

function validReport() {
  let nextId = 1;
  const candidate = {
    commitSha: expected.commitSha,
    runId: expected.runId,
    apiDigest: expected.apiDigest,
    webDigest: expected.webDigest,
    manifestSha256,
  };
  const journeys = manifest.suites[expected.suiteId].journeys.flatMap((journey) =>
    manifest.viewports.map((viewport) => ({
      journeyId: journey.id,
      viewportId: viewport.id,
      innerWidth: viewport.width,
      innerHeight: viewport.height,
      status: 'passed',
      steps: journey.steps.map((contract) => ({
        id: contract.id,
        observations: contract.outcomes.map((outcome) => {
          const observation = {
            outcome,
            actorRole: 'KT_TEST_ROLE',
            statusCode:
              outcome === 'rolled-back'
                ? 500
                : outcome === 'rejected'
                  ? 409
                  : outcome === 'committed'
                    ? 201
                    : 200,
            objectId: id(nextId++),
            requestId: id(nextId++),
          };
          if (outcome === 'rejected') observation.errorCode = 'EXPECTED_CONFLICT';
          if (outcome === 'rolled-back') observation.errorCode = contract.errorCode;
          if (
            (outcome === 'committed' || outcome === 'replayed') &&
            contract.requireReceipt !== false
          )
            observation.receiptId = outcome === 'replayed' ? id(nextId - 2) : id(nextId++);
          return observation;
        }),
        assertions: [{ name: 'status', expected: 'verified', actual: 'verified' }],
      })),
    })),
  );
  for (const journey of journeys) {
    for (const step of journey.steps) {
      const contract = manifest.suites[expected.suiteId].journeys
        .find((item) => item.id === journey.journeyId)
        .steps.find((item) => item.id === step.id);
      if (contract.sameReceipt) {
        const receipt = step.observations.find((entry) => entry.outcome === 'committed').receiptId;
        step.observations.find((entry) => entry.outcome === 'replayed').receiptId = receipt;
      }
    }
  }
  return { schemaVersion: 1, suiteId: expected.suiteId, candidate, journeys };
}

test('accepts the complete two-viewport matrix with each required step and command receipt', () => {
  const report = validReport();
  assert.deepEqual(validateEvidence(report, expected), {
    journeys: 14,
    steps:
      manifest.suites[expected.suiteId].journeys.reduce(
        (sum, journey) => sum + journey.steps.length,
        0,
      ) * 2,
  });
});

test('rejects missing or duplicate journey/viewport pairs', () => {
  const missing = validReport();
  missing.journeys.pop();
  assert.throws(() => validateEvidence(missing, expected), /every journey and viewport/);

  const duplicate = validReport();
  duplicate.journeys[13] = structuredClone(duplicate.journeys[12]);
  assert.throws(() => validateEvidence(duplicate, expected), /duplicates/);
});

test('rejects skipped cases, wrong viewport dimensions, and missing steps', () => {
  const skipped = validReport();
  skipped.journeys[0].status = 'skipped';
  assert.throws(() => validateEvidence(skipped, expected), /did not pass/);

  const wrongViewport = validReport();
  wrongViewport.journeys[0].innerWidth = 1280;
  assert.throws(() => validateEvidence(wrongViewport, expected), /innerWidth/);

  const missingStep = validReport();
  missingStep.journeys[0].steps.pop();
  assert.throws(() => validateEvidence(missingStep, expected), /missing or extra required step/);
});

test('requires passed assertions and successful command receipts', () => {
  const mismatch = validReport();
  mismatch.journeys[0].steps[0].assertions[0].actual = 'wrong';
  assert.throws(() => validateEvidence(mismatch, expected), /assertion status failed/);

  const receiptMissing = validReport();
  delete receiptMissing.journeys[0].steps[0].observations[0].receiptId;
  assert.throws(() => validateEvidence(receiptMissing, expected), /missing or unapproved fields/);
});

test('expected 4xx rejections need an error code and no success receipt', () => {
  const report = validReport();
  const rejected = report.journeys
    .find((journey) => journey.journeyId === 'T1')
    .steps.find((step) => step.id === 'conversion.concurrent')
    .observations.find((observation) => observation.outcome === 'rejected');
  delete rejected.errorCode;
  assert.throws(() => validateEvidence(report, expected), /missing or unapproved fields/);

  const leakedReceipt = validReport();
  leakedReceipt.journeys
    .find((journey) => journey.journeyId === 'T1')
    .steps.find((step) => step.id === 'conversion.concurrent')
    .observations.find((observation) => observation.outcome === 'rejected').receiptId = id(999);
  assert.throws(() => validateEvidence(leakedReceipt, expected), /missing or unapproved fields/);
});

test('rolled-back outcomes require the manifest error code, HTTP 500, and no receipt', () => {
  const statusMismatch = validReport();
  const statusObservation = statusMismatch.journeys
    .find((journey) => journey.journeyId === 'T1')
    .steps.find((step) => step.id === 'conversion.rollback').observations[0];
  statusObservation.statusCode = 409;
  assert.throws(() => validateEvidence(statusMismatch, expected), /rollback must have HTTP 500/);

  const errorMismatch = validReport();
  const errorObservation = errorMismatch.journeys
    .find((journey) => journey.journeyId === 'T1')
    .steps.find((step) => step.id === 'conversion.rollback').observations[0];
  errorObservation.errorCode = 'UNEXPECTED_FAILURE';
  assert.throws(() => validateEvidence(errorMismatch, expected), /does not match the manifest/);

  const leakedReceipt = validReport();
  const rollback = leakedReceipt.journeys
    .find((journey) => journey.journeyId === 'T1')
    .steps.find((step) => step.id === 'conversion.rollback').observations[0];
  rollback.receiptId = id(999);
  assert.throws(() => validateEvidence(leakedReceipt, expected), /missing or unapproved fields/);
});

test('requires two distinct outcomes for replay and concurrent cases', () => {
  const replay = validReport();
  const replayStep = replay.journeys[0].steps.find((step) => step.id === 'conversion.replay');
  replayStep.observations[1].receiptId = id(888);
  assert.throws(() => validateEvidence(replay, expected), /replay the original receipt/);

  const concurrency = validReport();
  const race = concurrency.journeys
    .find((run) => run.journeyId === 'T1')
    .steps.find((step) => step.id === 'conversion.concurrent');
  race.observations.pop();
  assert.throws(() => validateEvidence(concurrency, expected), /required command outcome/);
});

test('rejects report bound to another SHA, run, artifact, or manifest', () => {
  for (const [key, value] of [
    ['commitSha', 'd'.repeat(40)],
    ['runId', '1234567891'],
    ['apiDigest', `sha256:${'e'.repeat(64)}`],
    ['webDigest', `sha256:${'f'.repeat(64)}`],
    ['manifestSha256', '0'.repeat(64)],
  ]) {
    const report = validReport();
    report.candidate[key] = value;
    assert.throws(() => validateEvidence(report, expected));
  }
});

test('does not permit names, credentials, or arbitrary fields in evidence', () => {
  const report = validReport();
  report.candidate.password = 'must never be included';
  assert.throws(() => validateEvidence(report, expected), /missing or unapproved fields/);

  const personalValue = validReport();
  personalValue.journeys[0].steps[0].assertions[0].actual = 'person@example.invalid';
  personalValue.journeys[0].steps[0].assertions[0].expected = 'person@example.invalid';
  assert.throws(() => validateEvidence(personalValue, expected), /personal or authentication data/);
});

test('accepts the registered one-journey governance smoke without claiming T1–T7 completion', () => {
  const original = expected.suiteId;
  expected.suiteId = 'm0-governance-smoke';
  const report = validReport();
  assert.equal(report.journeys.length, 2);
  assert.deepEqual(validateEvidence(report, expected), { journeys: 2, steps: 8 });
  expected.suiteId = original;
});

test('accepts the isolated T1 batch as only its two viewport cases', () => {
  const original = expected.suiteId;
  expected.suiteId = 'mvp-t1-batch';
  const report = validReport();
  assert.equal(report.journeys.length, 2);
  assert.deepEqual(validateEvidence(report, expected), {
    journeys: 2,
    steps: manifest.suites['mvp-t1-batch'].journeys[0].steps.length * 2,
  });
  expected.suiteId = original;
});

test('aggregates exact desktop and mobile M4 reports before the 14-case gate', () => {
  const original = expected.suiteId;
  expected.suiteId = 'mvp-full';
  const full = validReport();
  const desktop = {
    ...full,
    journeys: full.journeys.filter((journey) => journey.viewportId === 'desktop'),
  };
  const mobile = {
    ...full,
    journeys: full.journeys.filter((journey) => journey.viewportId === 'mobile'),
  };
  const combined = aggregateViewportReports(desktop, mobile);
  assert.equal(combined.journeys.length, 14);
  assert.deepEqual(validateEvidence(combined, expected), {
    journeys: 14,
    steps:
      manifest.suites['mvp-full'].journeys.reduce((sum, journey) => sum + journey.steps.length, 0) *
      2,
  });
  const mismatch = structuredClone(mobile);
  mismatch.candidate.webDigest = `sha256:${'f'.repeat(64)}`;
  assert.throws(() => aggregateViewportReports(desktop, mismatch), /candidate identities differ/);
  expected.suiteId = original;
});
