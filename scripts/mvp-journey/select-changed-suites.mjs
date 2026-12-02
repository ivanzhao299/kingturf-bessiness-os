#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SELECTION_RULES = Object.freeze([
  { id: 'documentation', match: (path) => /^(?:docs\/|README(?:\.|$)|AGENTS\.md$)/u.test(path) },
  {
    id: 'ci-infrastructure',
    match: (path) =>
      /^(?:\.github\/|scripts\/(?:mvp-journey|e2e-local)\/|tests\/workflows\/)/u.test(path) ||
      /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/u.test(path),
  },
  {
    id: 'governance',
    match: (path) =>
      /^apps\/web\/src\/governance\//u.test(path) ||
      /^apps\/api\/src\/(?:routes\/dispatch\/employees|.*(?:authorization|identity|organization|employee))/u.test(
        path,
      ),
  },
  {
    id: 'lead-conversion',
    match: (path) =>
      /^apps\/(?:api|web)\/src\/crm\//u.test(path) ||
      /^apps\/api\/src\/routes\/fastify\/(?:leads|lead-conversions)\.ts$/u.test(path) ||
      /(?:lead-conversion|crm).*\.(?:test|integration\.test)\./u.test(path),
  },
  {
    id: 'finance-credit-cash-ar',
    match: (path) =>
      /^(?:apps\/(?:api|web)\/src\/(?:finance|collection|risk|commission)|apps\/web\/src\/commercial\/console\/(?:ar|credit|risk|collection|commission)|packages\/database\/migrations\/.*(?:credit|ar|collection|cash))/u.test(
        path,
      ),
  },
  {
    id: 'manufacturing-cost-planning',
    match: (path) =>
      /^(?:apps\/(?:api|web)\/src\/(?:manufacturing|production)|packages\/database\/migrations\/.*(?:manufacturing|production|bom|mrp))/u.test(
        path,
      ),
  },
  {
    id: 'quality-shipping-delivery',
    match: (path) =>
      /^(?:apps\/(?:api|web)\/src\/(?:quality|shipment|shipping)|packages\/database\/migrations\/.*(?:quality|shipment|shipping))/u.test(
        path,
      ),
  },
  {
    id: 'commercial-cross-domain',
    match: (path) =>
      /^apps\/(?:api|web)\/src\/commercial\//u.test(path) ||
      /^apps\/api\/src\/commercial-repositories\.ts$/u.test(path),
  },
  {
    id: 'shared-platform',
    match: (path) =>
      /^(?:packages\/|apps\/(?:api|web)\/src\/(?:shared|bootstrap|server|app|policy)|packages\/database\/migrations\/)/u.test(
        path,
      ),
  },
]);

const REQUIRED_SUITES = Object.freeze(['m0-governance-smoke']);
const FUTURE_SUITES = Object.freeze({
  'lead-conversion': 'T1',
  'manufacturing-cost-planning': 'T2',
  'quality-shipping-delivery': 'T3/T5/T7',
  'finance-credit-cash-ar': 'T3/T4/T6',
  'commercial-cross-domain': 'T1/T3/T4/T6',
  governance: 'T7',
});

export function buildSelection({ baseSha, headSha, paths, manifest }) {
  assert.match(baseSha, /^[0-9a-f]{40}$/u, 'base SHA must be a full commit SHA');
  assert.match(headSha, /^[0-9a-f]{40}$/u, 'head SHA must be a full commit SHA');
  assert.ok(Array.isArray(paths), 'changed paths must be an array');
  const suites = manifest?.suites ?? {};
  const enabledSuites = manifest?.enabledSuites;
  assert.ok(
    Array.isArray(enabledSuites) && enabledSuites.length > 0,
    'enabled browser checklist is missing or empty',
  );
  assert.deepEqual(
    enabledSuites,
    REQUIRED_SUITES,
    'M0 selector must be reviewed when the enabled suite set changes',
  );
  for (const suiteId of enabledSuites) {
    assert.ok(
      suites[suiteId]?.journeys?.length > 0,
      `required suite ${suiteId} is missing or empty`,
    );
  }
  const changedPaths = [...new Set(paths)].sort();
  const domains = new Set();
  const unknownPaths = [];
  for (const path of changedPaths) {
    const rule = SELECTION_RULES.find((candidate) => candidate.match(path));
    if (rule) domains.add(rule.id);
    else unknownPaths.push(path);
  }
  if (changedPaths.length === 0) domains.add('manual-or-no-diff');
  const unresolvedContracts = [...domains].map((domain) => FUTURE_SUITES[domain]).filter(Boolean);
  const pathDigest = createHash('sha256').update(changedPaths.join('\n')).digest('hex');
  return {
    schemaVersion: 1,
    baseSha,
    headSha,
    changedPathCount: changedPaths.length,
    changedPathDigest: pathDigest,
    affectedDomains: [...domains].sort(),
    unclassifiedPathCount: unknownPaths.length,
    unknownPaths: unknownPaths.slice(0, 100),
    selectedSuites: [...enabledSuites],
    suiteContractsNotYetEnabled: [...new Set(unresolvedContracts)].sort(),
    fallback: unknownPaths.length
      ? 'full-quality-plus-all-enabled-suites'
      : 'full-quality-plus-selected-suites',
    rationale:
      changedPaths.length === 0
        ? 'no path list supplied; retain mandatory M0 browser suite and full quality job'
        : unknownPaths.length
          ? 'unclassified paths fail closed to full quality and every enabled browser suite'
          : 'M0 browser smoke is mandatory; current business T1–T7 contracts are not enabled yet',
  };
}

function readPaths(baseSha, headSha) {
  if (/^0{40}$/u.test(baseSha)) {
    const result = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8' });
    assert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
    return result.stdout.split('\0').filter(Boolean);
  }
  const result = spawnSync('git', ['diff', '--name-only', '-z', baseSha, headSha], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `git diff failed: ${result.stderr}`);
  return result.stdout.split('\0').filter(Boolean);
}

function parseArguments(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    assert.ok(['--base', '--head', '--output'].includes(flag), `unknown option ${flag}`);
    assert.ok(args[index + 1] && !args[index + 1].startsWith('--'), `${flag} needs a value`);
    assert.ok(!values.has(flag), `${flag} provided more than once`);
    values.set(flag, args[index + 1]);
  }
  for (const flag of ['--base', '--head', '--output'])
    assert.ok(values.has(flag), `${flag} is required`);
  return {
    baseSha: values.get('--base'),
    headSha: values.get('--head'),
    outputPath: values.get('--output'),
  };
}

function main() {
  const args = parseArguments(process.argv.slice(2));
  const manifestUrl = new URL('./manifest.json', import.meta.url);
  const manifest = JSON.parse(readFileSync(fileURLToPath(manifestUrl), 'utf8'));
  const selection = buildSelection({
    ...args,
    paths: readPaths(args.baseSha, args.headSha),
    manifest,
  });
  assert.ok(selection.selectedSuites.length > 0, 'refusing an empty browser acceptance checklist');
  writeFileSync(args.outputPath, `${JSON.stringify(selection, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  process.stdout.write(
    `${JSON.stringify({
      changedPathCount: selection.changedPathCount,
      changedPathDigest: selection.changedPathDigest,
      affectedDomains: selection.affectedDomains,
      selectedSuites: selection.selectedSuites,
      suiteContractsNotYetEnabled: selection.suiteContractsNotYetEnabled,
      unclassifiedPathCount: selection.unclassifiedPathCount,
      fallback: selection.fallback,
    })}\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`journey selection failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
