#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function evaluateRequiredJobs({
  quality,
  browser,
  selectionJob,
  journeyBatches,
  accountEvidence,
  selection,
  expectedHeadSha,
  checkedOutHeadSha,
  mandatorySuites,
  enabledSuites,
  suites,
}) {
  const failures = [];
  for (const [name, result] of [
    ['quality', quality],
    ['mandatory-browser', browser],
    ['change-selection', selectionJob],
  ]) {
    if (result !== 'success')
      failures.push(`${name} conclusion is ${result ?? 'missing'}, expected success`);
  }
  if (!/^[0-9a-f]{40}$/u.test(expectedHeadSha ?? ''))
    failures.push('expected tested tree SHA is invalid');
  if (checkedOutHeadSha !== expectedHeadSha)
    failures.push('summary checkout does not match the expected tested merge tree SHA');
  if (!selection) failures.push('change-selection payload is missing');
  else {
    if (selection.schemaVersion !== 1) failures.push('unsupported selection schema');
    if (selection.headSha !== expectedHeadSha)
      failures.push('selection does not describe this tested merge tree SHA');
    if (!Array.isArray(selection.selectedSuites) || selection.selectedSuites.length === 0)
      failures.push('selected browser checklist is empty');
    if (!Array.isArray(mandatorySuites) || mandatorySuites.length === 0)
      failures.push('checked-out manifest has no mandatory browser suites');
    else if (mandatorySuites.some((suiteId) => !selection.selectedSuites?.includes(suiteId)))
      failures.push('one or more mandatory browser suites are absent from selected checklist');
    if (!Array.isArray(enabledSuites) || enabledSuites.length === 0)
      failures.push('checked-out manifest has an empty enabled-suite set');
    else if (selection.selectedSuites?.some((suiteId) => !enabledSuites.includes(suiteId)))
      failures.push('selected browser checklist contains a disabled suite');
    if (!Array.isArray(selection.selectedBatchSuites))
      failures.push('selected journey batch list is missing');
    else {
      const expectedSuites = [
        ...new Set([...(mandatorySuites ?? []), ...selection.selectedBatchSuites]),
      ];
      if (JSON.stringify(selection.selectedSuites) !== JSON.stringify(expectedSuites))
        failures.push(
          'selected suite list does not match mandatory suites and selected journey batches',
        );
      if (selection.selectedBatchSuites.some((suiteId) => !enabledSuites?.includes(suiteId)))
        failures.push('selected journey batch is not enabled in the checked-out manifest');
      if (selection.selectedBatchSuites.some((suiteId) => !suites?.[suiteId]?.prBatch))
        failures.push('selected journey batch has no manifest execution contract');
      const expectedDependencies = Object.fromEntries(
        selection.selectedBatchSuites.map((suiteId) => [
          suiteId,
          suites?.[suiteId]?.prBatch?.requires ?? null,
        ]),
      );
      if (
        JSON.stringify(selection.selectedBatchDependencies) !== JSON.stringify(expectedDependencies)
      )
        failures.push('selected journey batch dependencies do not match the checked-out manifest');
    }
    if (!Array.isArray(selection.suiteContractsNotYetEnabled))
      failures.push('uncovered journey contract list is missing');
    else if (selection.suiteContractsNotYetEnabled.length > 0)
      failures.push('changed business journey has no enabled end-to-end batch contract');
    if (selection.selectedBatchSuites?.length > 0 && journeyBatches !== 'success')
      failures.push(
        `journey batch job conclusion is ${journeyBatches ?? 'missing'}, expected success`,
      );
    if (selection.selectedBatchSuites?.length === 0 && journeyBatches !== 'skipped')
      failures.push(
        `journey batch job conclusion is ${journeyBatches ?? 'missing'}, expected skipped`,
      );
    if (
      selection.selectedBatchSuites?.includes('account-self-service') &&
      accountEvidence !== 'success'
    )
      failures.push(
        'required account evidence is missing or does not match this merge tree and attempt',
      );
    const journeyIds = [
      ...new Set(
        (selection.selectedBatchSuites ?? []).flatMap(
          (suiteId) => suites?.[suiteId]?.prBatch?.journeyIds ?? [],
        ),
      ),
    ].sort();
    if (JSON.stringify(selection.selectedJourneyIds) !== JSON.stringify(journeyIds))
      failures.push('selected journey IDs do not match the selected batch dependency contracts');
    if (!Number.isInteger(selection.changedPathCount) || selection.changedPathCount < 0)
      failures.push('changed path count is invalid');
    if (!/^[a-f0-9]{64}$/u.test(selection.changedPathDigest ?? ''))
      failures.push('changed path digest is missing or invalid');
  }
  return {
    accepted: failures.length === 0,
    failures,
    testedHeadSha: expectedHeadSha,
    checkedOutHeadSha: checkedOutHeadSha ?? 'unavailable',
    requiredJobs: { quality, browser, selection: selectionJob, journeyBatches },
    accountEvidence: accountEvidence ?? 'not-required',
    selectedSuites: selection?.selectedSuites ?? [],
    selectedBatchSuites: selection?.selectedBatchSuites ?? [],
    selectedBatchDependencies: selection?.selectedBatchDependencies ?? {},
    selectedJourneyIds: selection?.selectedJourneyIds ?? [],
    changedPathCount: selection?.changedPathCount ?? null,
    changedPathDigest: selection?.changedPathDigest ?? null,
    affectedDomains: selection?.affectedDomains ?? [],
    suiteContractsNotYetEnabled: selection?.suiteContractsNotYetEnabled ?? [],
    unclassifiedPathCount: selection?.unclassifiedPathCount ?? null,
    fallback: selection?.fallback ?? 'none; selection missing',
  };
}

function markdown(report) {
  const lines = [
    '## Required merged-tree checks',
    '',
    `- Verdict: **${report.accepted ? 'PASS' : 'BLOCKED'}**`,
    `- Tested tree: ${report.testedHeadSha || 'unknown'}`,
    `- Required jobs: quality=${report.requiredJobs.quality ?? 'missing'}, mandatory browser=${report.requiredJobs.browser ?? 'missing'}, selection=${report.requiredJobs.selection ?? 'missing'}, journey batches=${report.requiredJobs.journeyBatches ?? 'missing'}`,
    `- Required browser suites: ${report.selectedSuites.length ? report.selectedSuites.join(', ') : '**EMPTY**'}`,
    `- Selected business batches: ${report.selectedBatchSuites.length ? report.selectedBatchSuites.join(', ') : '(none)'}`,
    `- Batch dependencies: ${report.selectedBatchSuites.length ? JSON.stringify(report.selectedBatchDependencies) : '(none)'}`,
    `- Selected business journeys: ${report.selectedJourneyIds.length ? report.selectedJourneyIds.join(', ') : '(none)'}`,
    `- Changed paths: ${report.changedPathCount ?? 'unavailable'} (SHA-256 ${report.changedPathDigest ?? 'unavailable'})`,
    `- Classified scopes: ${report.affectedDomains.length ? report.affectedDomains.join(', ') : '(none)'}`,
    `- Unclassified paths: ${report.unclassifiedPathCount ?? 'unavailable'}; fallback: ${report.fallback}`,
    `- Business journey contracts not yet enabled: ${report.suiteContractsNotYetEnabled.length ? report.suiteContractsNotYetEnabled.join(', ') : '(none)'}`,
  ];
  if (report.failures.length) {
    lines.push('', '### Blocking reasons', '', ...report.failures.map((failure) => `- ${failure}`));
  }
  lines.push('');
  return lines.join('\n');
}

function verifyAccountEvidence(selection, headSha) {
  if (!selection?.selectedBatchSuites?.includes('account-self-service')) return undefined;
  const proof = process.env.MVP_JOURNEY_ACCOUNT_PROOF;
  const runId = process.env.GITHUB_RUN_ID;
  const attempt = process.env.GITHUB_RUN_ATTEMPT;
  if (!proof || !runId || !attempt) return 'missing';

  try {
    const rawReport = (viewport) => join(proof, viewport, 'journey-evidence.json');
    const rawBinding = (viewport) => join(proof, viewport, 'account-binding.json');
    const { apiDigest, webDigest } = JSON.parse(
      readFileSync(rawReport('desktop'), 'utf8'),
    ).candidate;
    const cli = fileURLToPath(new URL('./account-report-binding.mjs', import.meta.url));
    const manifest = fileURLToPath(new URL('./manifest.json', import.meta.url));
    const result = spawnSync(process.execPath, [
      cli,
      'verify',
      '--desktop-report',
      rawReport('desktop'),
      '--desktop-binding',
      rawBinding('desktop'),
      '--mobile-report',
      rawReport('mobile'),
      '--mobile-binding',
      rawBinding('mobile'),
      '--commit-sha',
      headSha,
      '--control-sha',
      headSha,
      '--run-id',
      runId,
      '--run-attempt',
      attempt,
      '--api-digest',
      apiDigest,
      '--web-digest',
      webDigest,
      '--manifest',
      manifest,
      '--report',
      join(proof, 'journey-evidence.json'),
      '--binding',
      join(proof, 'account-aggregate-binding.json'),
    ]);
    return result.status === 0 ? 'success' : 'failure';
  } catch {
    return 'failure';
  }
}

function main() {
  const selectionPath = process.env.MVP_JOURNEY_SELECTION_PATH;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const outputPath = process.env.GITHUB_OUTPUT;
  const expectedHeadSha = process.env.MVP_JOURNEY_EXPECTED_HEAD_SHA ?? '';
  const checkedOut = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  const checkedOutHeadSha = checkedOut.status === 0 ? checkedOut.stdout.trim() : '';
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('./manifest.json', import.meta.url)), 'utf8'),
  );
  let selection = null;
  let parseFailure = null;
  if (selectionPath) {
    try {
      selection = JSON.parse(readFileSync(selectionPath, 'utf8'));
    } catch (error) {
      parseFailure = `could not read selection: ${error.message}`;
    }
  } else parseFailure = 'MVP_JOURNEY_SELECTION_PATH is missing';
  const report = evaluateRequiredJobs({
    quality: process.env.NEEDS_QUALITY_RESULT,
    browser: process.env.NEEDS_BROWSER_RESULT,
    selectionJob: process.env.NEEDS_SELECTION_RESULT,
    journeyBatches: process.env.NEEDS_JOURNEY_BATCHES_RESULT,
    accountEvidence: verifyAccountEvidence(selection, expectedHeadSha),
    selection,
    expectedHeadSha,
    checkedOutHeadSha,
    mandatorySuites: manifest.mandatorySuites,
    enabledSuites: manifest.enabledSuites,
    suites: manifest.suites,
  });
  if (parseFailure) report.failures.push(parseFailure);
  report.accepted = report.failures.length === 0;
  if (summaryPath) appendFileSync(summaryPath, markdown(report));
  if (outputPath) appendFileSync(outputPath, `accepted=${report.accepted}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.accepted) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`required job summary failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
