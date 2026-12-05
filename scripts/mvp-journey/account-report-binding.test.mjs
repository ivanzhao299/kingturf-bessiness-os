import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  aggregateAccountReports,
  createViewportBinding,
  verifyAccountAggregate,
} from './account-report-binding.mjs';

const suiteId = 'account-self-service';
const commitSha = 'a'.repeat(40);
const controlSha = 'b'.repeat(40);
const apiDigest = `sha256:${'c'.repeat(64)}`;
const webDigest = `sha256:${'d'.repeat(64)}`;
const runId = 'local-account-binding-test';
const runAttempt = 1;
const expected = { suiteId, commitSha, controlSha, runId, runAttempt, apiDigest, webDigest };
const ids = ['A01', 'A02', 'A03', 'A04', 'A05'];

function manifestFixture() {
  const manifest = {
    viewports: [
      { id: 'desktop', width: 1440, height: 900 },
      { id: 'mobile', width: 390, height: 844 },
    ],
    suites: {
      [suiteId]: {
        journeys: ids.map((id) => ({
          id,
          steps: [
            {
              id: `${id.toLowerCase()}.check`,
              outcomes: ['committed'],
              actorRoles: ['KT_IAM_ADMIN'],
            },
          ],
        })),
      },
    },
  };
  return { manifest, sha256: 'e'.repeat(64) };
}

function makeReport(viewportId) {
  const viewport = manifestFixture().manifest.viewports.find((entry) => entry.id === viewportId);
  return {
    schemaVersion: 1,
    suiteId,
    candidate: { commitSha, runId, apiDigest, webDigest, manifestSha256: 'e'.repeat(64) },
    journeys: ids.map((journeyId) => ({
      journeyId,
      viewportId,
      innerWidth: viewport.width,
      innerHeight: viewport.height,
      status: 'passed',
      steps: [
        {
          id: `${journeyId.toLowerCase()}.check`,
          observations: [
            {
              outcome: 'committed',
              actorRole: 'KT_IAM_ADMIN',
              actorEmployeeId: randomUUID(),
              testSessionBindingId: randomUUID(),
              objectId: randomUUID(),
              requestId: randomUUID(),
              statusCode: 200,
              receiptId: randomUUID(),
            },
          ],
          assertions: [{ name: 'result.matches', expected: true, actual: true }],
        },
      ],
    })),
  };
}

function raw(report) {
  return Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
}

function bindingFor(report, viewportId, jobId = 'account-self-service browser') {
  const bytes = raw(report);
  const binding = createViewportBinding({
    report,
    reportBytes: bytes,
    viewportId,
    expected,
    acceptanceManifest: manifestFixture(),
    jobId,
  });
  return { bytes, reportBytes: bytes, report, binding };
}

test('binds distinct sanitized viewport reports and rejects duplicate or missing scenarios', () => {
  const manifest = manifestFixture();
  const desktop = makeReport('desktop');
  const mobile = makeReport('mobile');
  const desktopInput = bindingFor(desktop, 'desktop');
  const mobileInput = bindingFor(mobile, 'mobile');
  const result = aggregateAccountReports({
    desktop: desktopInput,
    desktopBinding: desktopInput.binding,
    mobile: mobileInput,
    mobileBinding: mobileInput.binding,
    expected,
    acceptanceManifest: manifest,
  });
  assert.equal(result.summary.journeys, 10);
  assert.equal(result.aggregate.journeys.length, 10);
  assert.notEqual(desktopInput.binding.reportSha256, mobileInput.binding.reportSha256);

  const duplicated = structuredClone(desktop);
  duplicated.journeys[4].journeyId = 'A01';
  assert.throws(
    () =>
      createViewportBinding({
        report: duplicated,
        reportBytes: raw(duplicated),
        viewportId: 'desktop',
        expected,
        acceptanceManifest: manifest,
        jobId: 'account-self-service',
      }),
    /missing, extra, or duplicate/u,
  );

  const missing = structuredClone(mobile);
  missing.journeys.pop();
  assert.throws(
    () =>
      createViewportBinding({
        report: missing,
        reportBytes: raw(missing),
        viewportId: 'mobile',
        expected,
        acceptanceManifest: manifest,
        jobId: 'account-self-service',
      }),
    /exactly five/u,
  );
});

test('rejects a binding whose raw report bytes or trusted control identity changed', () => {
  const manifest = manifestFixture();
  const report = makeReport('desktop');
  const bound = bindingFor(report, 'desktop');
  const mobileBound = bindingFor(makeReport('mobile'), 'mobile');
  const changedBytes = Buffer.from(`${JSON.stringify(report)}\n`);
  assert.throws(
    () =>
      aggregateAccountReports({
        desktop: { ...bound, bytes: changedBytes, reportBytes: changedBytes },
        desktopBinding: bound.binding,
        mobile: mobileBound,
        mobileBinding: mobileBound.binding,
        expected,
        acceptanceManifest: manifest,
      }),
    /does not match report/u,
  );
  assert.throws(
    () =>
      aggregateAccountReports({
        desktop: bound,
        desktopBinding: { ...bound.binding, controlSha: 'f'.repeat(40) },
        mobile: mobileBound,
        mobileBinding: mobileBound.binding,
        expected,
        acceptanceManifest: manifest,
      }),
    /does not match report and trusted workflow identity/u,
  );
});

test('independently verifies aggregate content, exact bytes, and complete sidecar', () => {
  const acceptanceManifest = manifestFixture();
  const desktop = bindingFor(makeReport('desktop'), 'desktop');
  const mobile = bindingFor(makeReport('mobile'), 'mobile');
  const inputs = {
    desktop,
    desktopBinding: desktop.binding,
    mobile,
    mobileBinding: mobile.binding,
    expected,
    acceptanceManifest,
  };
  const result = aggregateAccountReports(inputs);
  const aggregateBytes = Buffer.from(`${JSON.stringify(result.aggregate, null, 2)}\n`);
  assert.deepEqual(
    verifyAccountAggregate({
      ...inputs,
      aggregate: result.aggregate,
      aggregateBytes,
      aggregateBinding: result.aggregateBinding,
    }),
    result.summary,
  );
  assert.throws(
    () =>
      verifyAccountAggregate({
        ...inputs,
        aggregate: result.aggregate,
        aggregateBytes: Buffer.from(`${JSON.stringify(result.aggregate)}\n`),
        aggregateBinding: result.aggregateBinding,
      }),
    /bytes do not match/u,
  );
  assert.throws(
    () =>
      verifyAccountAggregate({
        ...inputs,
        aggregate: result.aggregate,
        aggregateBytes,
        aggregateBinding: { ...result.aggregateBinding, runAttempt: 2 },
      }),
    /differs from independently revalidated/u,
  );
});
