import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { validateEvidence } from './verify-evidence.mjs';
import JourneyEvidenceReporter from './evidence-reporter.mjs';
import { aggregateViewportReports } from './aggregate-viewports.mjs';
import { verifyM4ReleaseReportBytes } from './verify-m4-release-report.mjs';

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
    manifest.viewports.map((viewport) => {
      const employeeByRole = new Map();
      const sessionByRole = new Map();
      const employeeFor = (role) => {
        if (!employeeByRole.has(role)) employeeByRole.set(role, id(nextId++));
        return employeeByRole.get(role);
      };
      const sessionFor = (role) => {
        if (!sessionByRole.has(role)) sessionByRole.set(role, id(nextId++));
        return sessionByRole.get(role);
      };
      return {
        journeyId: journey.id,
        viewportId: viewport.id,
        innerWidth: viewport.width,
        innerHeight: viewport.height,
        status: 'passed',
        steps: journey.steps.map((contract) => ({
          id: contract.id,
          observations: contract.outcomes.map((outcome, observationIndex) => {
            const role = contract.actorRoles[observationIndex];
            const observation = {
              outcome,
              actorRole: role,
              actorEmployeeId: employeeFor(role),
              testSessionBindingId: sessionFor(role),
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
            if (outcome === 'rejected')
              observation.errorCode = contract.errorCode ?? 'EXPECTED_CONFLICT';
            if (outcome === 'rolled-back') observation.errorCode = contract.errorCode;
            if (
              (outcome === 'committed' || outcome === 'replayed') &&
              contract.requireReceipt !== false
            )
              observation.receiptId = outcome === 'replayed' ? id(nextId - 2) : id(nextId++);
            return observation;
          }),
          assertions: [
            { name: 'status', expected: 'verified', actual: 'verified' },
            ...(contract.requiredAssertionNames ?? []).map((name) => ({
              name,
              expected: 'verified',
              actual: 'verified',
            })),
          ],
        })),
      };
    }),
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

test('every manifest command has an ordered actor role in the suite roster', () => {
  for (const [suiteId, suite] of Object.entries(manifest.suites)) {
    const roster = new Set(suite.roles ?? []);
    for (const journey of suite.journeys ?? []) {
      for (const step of journey.steps) {
        assert.equal(
          step.actorRoles?.length,
          step.outcomes.length,
          `${suiteId}/${journey.id}/${step.id} must pin each outcome to an actor`,
        );
        for (const role of step.actorRoles)
          assert.ok(
            roster.has(role),
            `${suiteId}/${journey.id}/${step.id} role ${role} is unseeded`,
          );
      }
      for (const [
        stepAId,
        observationAIndex,
        stepBId,
        observationBIndex,
      ] of journey.distinctActorSteps ?? []) {
        const stepA = journey.steps.find((step) => step.id === stepAId);
        const stepB = journey.steps.find((step) => step.id === stepBId);
        assert.ok(stepA && stepB, `${suiteId}/${journey.id} has a missing distinct actor step`);
        assert.ok(stepA.outcomes[observationAIndex] && stepB.outcomes[observationBIndex]);
      }
    }
  }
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

test('rejects a command attributed to a role other than its manifest actor', () => {
  const report = validReport();
  const observation = report.journeys
    .find((journey) => journey.journeyId === 'T1' && journey.viewportId === 'desktop')
    .steps.find((step) => step.id === 'ctr.approve').observations[0];
  observation.actorRole = 'KT_OPPORTUNITY_OWNER';
  assert.throws(() => validateEvidence(report, expected), /wrong actor role/);
});

test('rejects same-employee maker and approver even when the role labels are correct', () => {
  const report = validReport();
  const journey = report.journeys.find(
    (item) => item.journeyId === 'T1' && item.viewportId === 'desktop',
  );
  const maker = journey.steps.find((step) => step.id === 'ctr.submit').observations[0];
  const approver = journey.steps.find((step) => step.id === 'ctr.approve').observations[0];
  approver.actorEmployeeId = maker.actorEmployeeId;
  assert.throws(
    () => validateEvidence(report, expected),
    /bind distinct employees to these actor steps/,
  );
});

test('rejects reusing a viewport-local business object in the other viewport database', () => {
  const report = validReport();
  const desktop = report.journeys.find(
    (item) => item.journeyId === 'T1' && item.viewportId === 'desktop',
  );
  const mobile = report.journeys.find(
    (item) => item.journeyId === 'T1' && item.viewportId === 'mobile',
  );
  mobile.steps[0].observations[0].objectId = desktop.steps[0].observations[0].objectId;
  assert.throws(
    () => validateEvidence(report, expected),
    /reused a business object across viewport databases/,
  );
});

test('rejects reusing an employee identity from another viewport database', () => {
  const report = validReport();
  const desktop = report.journeys.find(
    (item) => item.journeyId === 'T1' && item.viewportId === 'desktop',
  );
  const mobile = report.journeys.find(
    (item) => item.journeyId === 'T1' && item.viewportId === 'mobile',
  );
  mobile.steps[0].observations[0].actorEmployeeId =
    desktop.steps[0].observations[0].actorEmployeeId;
  assert.throws(
    () => validateEvidence(report, expected),
    /reused an employee identity across viewport databases/,
  );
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

test('rejections with a pinned error code cannot pass with a different business error', () => {
  const report = validReport();
  const rejection = report.journeys
    .find((journey) => journey.journeyId === 'T2')
    .steps.find((step) => step.id === 'purchase.receive-closed-line').observations[0];
  rejection.errorCode = 'FORBIDDEN';
  assert.throws(() => validateEvidence(report, expected), /rejection has the wrong error code/);
});

test('successful reads, writes, and replays require a real 2xx status', () => {
  for (const [stepId, outcome, statusCode] of [
    ['quote.approval-task-visible', 'observed', 302],
    ['conversion.replay', 'committed', 500],
    ['conversion.replay', 'replayed', 503],
  ]) {
    const report = validReport();
    const observation = report.journeys
      .find((journey) => journey.journeyId === 'T1')
      .steps.find((step) => step.id === stepId)
      .observations.find((candidate) => candidate.outcome === outcome);
    observation.statusCode = statusCode;
    assert.throws(() => validateEvidence(report, expected), /must have an HTTP 2xx status/);
  }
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

test('accepts the registered governance smoke and D1 journey without claiming T1–T7 completion', () => {
  const original = expected.suiteId;
  expected.suiteId = 'm0-governance-smoke';
  const report = validReport();
  assert.equal(report.journeys.length, 4);
  assert.deepEqual(validateEvidence(report, expected), {
    journeys: 4,
    steps:
      manifest.suites['m0-governance-smoke'].journeys.reduce(
        (sum, journey) => sum + journey.steps.length,
        0,
      ) * 2,
  });
  const reusedSession = structuredClone(report);
  const desktop = reusedSession.journeys.find(
    (journey) => journey.journeyId === 'M0-GOV-PEOPLE' && journey.viewportId === 'desktop',
  );
  const mobile = reusedSession.journeys.find(
    (journey) => journey.journeyId === 'M0-GOV-PEOPLE' && journey.viewportId === 'mobile',
  );
  assert.ok(desktop);
  assert.ok(mobile);
  mobile.steps[0].observations[0].testSessionBindingId =
    desktop.steps[0].observations[0].testSessionBindingId;
  assert.throws(
    () => validateEvidence(reusedSession, expected),
    /reused a test session binding across viewports/,
  );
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

test('release report binding rejects a wrong SHA and a report from another workflow run', () => {
  const report = validReport();
  const bytes = Buffer.from(JSON.stringify(report));
  const reportSha256 = createHash('sha256').update(bytes).digest('hex');
  const controlSha = 'd'.repeat(40);
  const binding = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      controlSha,
      commitSha: expected.commitSha,
      runId: expected.runId,
      apiDigest: expected.apiDigest,
      webDigest: expected.webDigest,
      reportSha256,
      journeyViewports: 14,
    }),
  );
  assert.deepEqual(
    verifyM4ReleaseReportBytes(bytes, binding, { ...expected, controlSha, reportSha256 }),
    {
      reportSha256,
      journeys: 14,
      steps:
        manifest.suites['mvp-full'].journeys.reduce(
          (sum, journey) => sum + journey.steps.length,
          0,
        ) * 2,
    },
  );
  assert.throws(
    () =>
      verifyM4ReleaseReportBytes(bytes, binding, {
        ...expected,
        controlSha,
        reportSha256: '0'.repeat(64),
      }),
    /M4 report SHA-256 does not match/u,
  );
  assert.throws(
    () =>
      verifyM4ReleaseReportBytes(bytes, binding, {
        ...expected,
        controlSha,
        runId: '1234567891',
        reportSha256,
      }),
    /M4 binding summary does not match/u,
  );
  assert.throws(
    () =>
      verifyM4ReleaseReportBytes(bytes, binding, {
        ...expected,
        controlSha: 'e'.repeat(40),
        reportSha256,
      }),
    /M4 binding summary does not match/u,
  );
  assert.throws(
    () =>
      verifyM4ReleaseReportBytes(
        bytes,
        binding,
        { ...expected, controlSha, reportSha256 },
        { manifest, sha256: '0'.repeat(64) },
      ),
    /report journey manifest is stale/u,
  );
});

test('unsuccessful cases expose only completed manifest step names and cannot pass the gate', () => {
  const caseReport = validReport();
  const suite = manifest.suites[caseReport.suiteId];
  const journey = suite.journeys[0];
  const reporter = new JourneyEvidenceReporter();
  const viewportId = manifest.viewports[0].id;
  const previousSuite = process.env.MVP_JOURNEY_SUITE_ID;
  process.env.MVP_JOURNEY_SUITE_ID = caseReport.suiteId;
  try {
    reporter.onTestEnd(
      { title: `${caseReport.suiteId}/${journey.id} ${viewportId}` },
      {
        status: 'failed',
        attachments: [],
        errors: [{ message: 'private diagnostic' }],
        annotations: [
          { type: 'mvp-completed-step', description: journey.steps[0].id },
          { type: 'mvp-completed-step', description: 'untrusted annotation' },
        ],
      },
    );
    assert.deepEqual(reporter.journeys, [
      {
        journeyId: journey.id,
        viewportId,
        status: 'failed',
        lastCompletedStep: journey.steps[0].id,
        nextRequiredStep: journey.steps[1].id,
      },
    ]);
    caseReport.journeys[0] = reporter.journeys[0];
    assert.throws(() => validateEvidence(caseReport, expected));
  } finally {
    if (previousSuite === undefined) delete process.env.MVP_JOURNEY_SUITE_ID;
    else process.env.MVP_JOURNEY_SUITE_ID = previousSuite;
  }
});
