#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function evaluateRequiredJobs({
  quality,
  browser,
  selectionJob,
  selection,
  expectedHeadSha,
  checkedOutHeadSha,
  enabledSuites,
}) {
  const failures = [];
  for (const [name, result] of [
    ['quality', quality],
    ['m0-browser', browser],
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
    if (!selection.selectedSuites?.includes('m0-governance-smoke'))
      failures.push('mandatory M0 browser smoke is absent from selected checklist');
    if (!Array.isArray(enabledSuites) || enabledSuites.length === 0)
      failures.push('checked-out manifest has an empty enabled-suite set');
    else if (JSON.stringify(selection.selectedSuites) !== JSON.stringify(enabledSuites))
      failures.push('selected browser checklist does not equal the checked-out enabled suite set');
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
    requiredJobs: { quality, browser, selection: selectionJob },
    selectedSuites: selection?.selectedSuites ?? [],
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
    `- Required jobs: quality=${report.requiredJobs.quality ?? 'missing'}, M0 browser=${report.requiredJobs.browser ?? 'missing'}, selection=${report.requiredJobs.selection ?? 'missing'}`,
    `- Required browser suites: ${report.selectedSuites.length ? report.selectedSuites.join(', ') : '**EMPTY**'}`,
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
    selection,
    expectedHeadSha,
    checkedOutHeadSha,
    enabledSuites: manifest.enabledSuites,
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
