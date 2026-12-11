#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  knownSecrets,
  newContainerName,
  prepareRunnerImage,
  prepareDatabase,
  readCredentials,
  resolveContext,
  resolveImage,
  seedDemoData,
  seedMvpJourneyData,
  cleanupMvpJourneyData,
  tearDown,
} from '../e2e-local/stack.mjs';
import { docker } from '../e2e-local/exec.mjs';

const root = resolveRoot();
const browserWebOrigin = 'http://127.0.0.1:8080';
const runId = process.env.GITHUB_RUN_ID ?? `local-${randomUUID()}`;
const commitSha = requiredHex('MVP_JOURNEY_COMMIT_SHA', 40);
const apiDigest = requiredDigest('MVP_JOURNEY_API_DIGEST');
const webDigest = requiredDigest('MVP_JOURNEY_WEB_DIGEST');
const apiImage = `ghcr.io/ivanzhao299/kingturf-erp-api@${apiDigest}`;
const webImage = `ghcr.io/ivanzhao299/kingturf-erp-web@${webDigest}`;
const suiteId = process.env.MVP_JOURNEY_SUITE_ID ?? 'm0-governance-smoke';
const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
const businessSuite =
  suiteId === 'mvp-full' || suiteId === 'mvp-j04-specialty' || suiteId === 'account-self-service';
if (businessSuite)
  assert.ok(
    ['desktop', 'mobile'].includes(viewportId),
    `${suiteId} candidate run requires one viewport`,
  );
const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
assert.ok(
  manifest.releaseSuites?.includes(suiteId),
  `suite ${suiteId} is not registered for candidate image acceptance`,
);
assert.ok(
  manifest.enabledSuites?.includes(suiteId),
  `suite ${suiteId} is not enabled; release candidate is blocked until its real browser contract is complete`,
);
const suite = manifest.suites[suiteId];
assert.ok(suite?.journeys?.length > 0, `suite ${suiteId} has no required journeys`);
assert.ok(
  Array.isArray(suite.specs) && suite.specs.length > 0,
  `suite ${suiteId} has no registered Playwright specs`,
);
const specPaths = suite.specs;
const missingSpecs = specPaths.filter((path) => !existsSync(join(root, path)));
assert.deepEqual(missingSpecs, [], `suite ${suiteId} is missing required Playwright specs`);
assert.ok(process.env.E2E_LOCAL_ADMIN_DATABASE_URL, 'E2E_LOCAL_ADMIN_DATABASE_URL is required');
const head = await runCaptured('git', ['rev-parse', 'HEAD']);
assert.equal(head, commitSha, 'checked out source must match the image candidate commit');

function resolveRoot() {
  return fileURLToPath(new URL('../..', import.meta.url));
}

function requiredHex(name, length) {
  const value = process.env[name] ?? '';
  assert.match(
    value,
    new RegExp(`^[a-f0-9]{${length}}$`, 'u'),
    `${name} must be ${length} lowercase hex characters`,
  );
  return value;
}

function requiredDigest(name) {
  const value = process.env[name] ?? '';
  assert.match(value, /^sha256:[a-f0-9]{64}$/u, `${name} must be a sha256 digest`);
  return value;
}

async function runCaptured(command, args) {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (value) => (stdout += value));
    child.stderr.on('data', (value) => (stderr += value));
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, `${command} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

async function checkedDocker(args, options = {}) {
  const result = await docker(args, { ...options, capture: true });
  assert.equal(result.code, 0, `docker ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function settingsForApi(databaseUrl, sessionSecret, websiteIngestSecret, out) {
  return {
    DATABASE_URL: databaseUrl,
    NODE_ENV: 'test',
    SESSION_SECRET: sessionSecret,
    SESSION_TTL_SECONDS: '14400',
    SESSION_TRUSTED_ORIGINS: browserWebOrigin,
    TOKEN_LOGIN_ENABLED: 'true',
    API_HOST: '0.0.0.0',
    API_PORT: '3000',
    KINGTURF_RELEASE_SHA: commitSha,
    PASSWORD_SALT_BYTES: '16',
    PASSWORD_KEY_LENGTH: '32',
    PASSWORD_SCRYPT_COST: '16384',
    PASSWORD_SCRYPT_BLOCK_SIZE: '8',
    PASSWORD_SCRYPT_PARALLELIZATION: '1',
    ATTACHMENT_STORAGE_ADAPTER: 'local',
    ATTACHMENT_LOCAL_DIRECTORY: '/var/lib/kingturf/attachments',
    WEBSITE_LEAD_INGEST_SECRET: websiteIngestSecret ?? '',
    LOGIN_RATE_LIMIT_ENABLED: 'false',
    E2E_LOCAL_OUT: out,
  };
}

async function waitForCandidate(runnerContainer, options) {
  const probe = `const get = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; } }; process.exit((await get('http://api:3000/ready')) && (await get('${browserWebOrigin}/ready')) ? 0 : 1);`;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const result = await docker(['exec', runnerContainer, 'node', '-e', probe], {
      ...options,
      capture: true,
    });
    if (result.code === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('candidate API/Web images did not become ready within 120 seconds');
}

const out = resolve(
  process.env.E2E_LOCAL_OUT ?? mkdtempSync(join(tmpdir(), 'kingturf-candidate-m0-')),
);
assert.ok(!out.startsWith(`${root}/`), 'candidate run directory must stay outside the repository');
mkdirSync(out, { recursive: true, mode: 0o700 });
process.env.E2E_LOCAL_OUT = out;
process.env.E2E_LOCAL_GOVERNANCE = '1';
process.env.E2E_LOCAL_MVP_ACCEPTANCE = '1';
process.env.E2E_LOCAL_MVP_JOURNEYS = businessSuite ? '1' : '0';
process.env.E2E_LOCAL_DATABASE =
  suiteId === 'account-self-service'
    ? `kingturf_test_account_0a0500000000_${viewportId}`
    : suiteId === 'mvp-j04-specialty'
      ? `kingturf_test_gov_mvp_t2_0a0400000000_${viewportId}`
      : businessSuite
        ? `kingturf_test_gov_mvp_${viewportId}`
        : 'kingturf_test_gov_mvp';
assert.equal(
  existsSync(out) && readdirSync(out).length > 0,
  false,
  'candidate output directory must be fresh and empty',
);
delete process.env.E2E_LOCAL_CONTAINER;
const reportPath = resolve(
  process.env.MVP_JOURNEY_REPORT_PATH ?? join(out, 'journey-evidence.json'),
);
assert.ok(
  reportPath.startsWith(`${out}/`),
  'evidence report must be inside the mounted candidate run directory',
);
const context = resolveContext();
context.root = root;
context.out = out;
context.stateFile = join(out, 'state.json');
context.credsFile = join(out, 'creds.json');
context.container = newContainerName();
context.image = resolveImage();
if (businessSuite) {
  context.websiteIngestSecret = randomBytes(32).toString('hex');
  context.websiteIngestOrigin = 'http://api:3000';
}
const apiContainer = `e2e-harness-mvp-api-${randomUUID().slice(0, 12)}`;
const webContainer = `e2e-harness-mvp-web-${randomUUID().slice(0, 12)}`;
const network = `e2e-harness-mvp-${randomUUID().slice(0, 12)}`;
const options = { secrets: knownSecrets(), capture: true };
let prepared = false;
let runnerCreated = false;
let apiCreated = false;
let webCreated = false;
let networkCreated = false;
let fixtureSetupStarted = false;
let exitCode = 1;

try {
  for (const name of [context.container, apiContainer, webContainer]) {
    const existing = await docker(['container', 'inspect', name], options);
    assert.notEqual(existing.code, 0, `refusing to use an existing container named ${name}`);
  }
  const existingNetwork = await docker(['network', 'inspect', network], options);
  assert.notEqual(existingNetwork.code, 0, `refusing to use an existing network named ${network}`);
  await checkedDocker(['pull', apiImage], options);
  await checkedDocker(['pull', webImage], options);
  prepared = true;
  await prepareDatabase(context, options);
  context.runnerImage = await prepareRunnerImage(context, options);
  let credentials = readCredentials(context);
  let secrets = knownSecrets(credentials);
  const sessionSecret = randomBytes(32).toString('hex');

  const subnet = await runCaptured('python3', ['scripts/operations/private_docker_subnet.py']);
  assert.match(subnet, /^198\.(18|19)\.\d{1,3}\.0\/24$/u);
  await checkedDocker(['network', 'create', '--subnet', subnet, network], { ...options, secrets });
  networkCreated = true;
  await checkedDocker(
    [
      'run',
      '-d',
      '--name',
      context.container,
      '--init',
      '--shm-size=1g',
      '--network',
      network,
      '--add-host',
      'host.docker.internal:host-gateway',
      '--mount',
      `type=bind,source=${root},target=${root}`,
      '--mount',
      `type=bind,source=${out},target=${out}`,
      '--workdir',
      root,
      context.runnerImage,
      'sleep',
      'infinity',
    ],
    { ...options, secrets },
  );
  runnerCreated = true;
  const { dedicatedUrl } = await import('../e2e-local/db-target.mjs');
  const apiSettings = settingsForApi(
    dedicatedUrl({ fromContainer: true }),
    sessionSecret,
    context.websiteIngestSecret,
    out,
  );
  // Connection details are passed by environment name through the harness, never argv.
  const apiEnv = { ...process.env, ...apiSettings };
  await checkedDocker(
    [
      'run',
      '-d',
      '--name',
      apiContainer,
      '--network',
      network,
      '--network-alias',
      'api',
      '--add-host',
      'host.docker.internal:host-gateway',
      ...Object.keys(apiSettings).flatMap((name) => ['-e', name]),
      apiImage,
    ],
    { ...options, env: apiEnv, secrets },
  );
  apiCreated = true;
  // Keep the real Web image in the browser's network namespace so Chromium
  // exercises the allowed loopback origin and normal Secure Cookie handling.
  await checkedDocker(
    ['run', '-d', '--name', webContainer, '--network', `container:${context.container}`, webImage],
    { ...options, secrets },
  );
  webCreated = true;
  await waitForCandidate(context.container, { ...options, secrets });
  if (businessSuite) {
    fixtureSetupStarted = true;
    await seedDemoData(context, credentials, { ...options, secrets }, browserWebOrigin);
    try {
      await seedMvpJourneyData(context, { ...options, secrets });
    } finally {
      // The fixture process atomically replaces the owned 0600 credentials
      // file inside the browser container. Return it to the local runner UID.
      if (typeof process.getuid === 'function' && typeof process.getgid === 'function')
        await checkedDocker(
          [
            'exec',
            '--user',
            '0',
            context.container,
            'chown',
            '--no-dereference',
            `${process.getuid()}:${process.getgid()}`,
            context.credsFile,
          ],
          { ...options, secrets },
        );
    }
    credentials = readCredentials(context);
    secrets = knownSecrets(credentials);
  }

  const browserSettings = {
    NODE_ENV: 'test',
    KINGTURF_BASE_URL: browserWebOrigin,
    KINGTURF_ADMIN_LOGIN: credentials.admin.login,
    KINGTURF_ADMIN_PASSWORD: credentials.admin.password,
    KINGTURF_APPROVER_LOGIN: credentials.approver.login,
    KINGTURF_APPROVER_PASSWORD: credentials.approver.password,
    ...(credentials.__journeyOracleDatabaseUrl
      ? { E2E_LOCAL_DATABASE_URL: credentials.__journeyOracleDatabaseUrl }
      : {}),
    MVP_JOURNEY_ACTOR_EMPLOYEES: JSON.stringify(credentials.__journeyActorEmployees ?? {}),
    MVP_JOURNEY_FIXTURE_DATA: JSON.stringify(credentials.__journeyFixtures ?? {}),
    MVP_JOURNEY_ROLE_CREDENTIALS: JSON.stringify(
      Object.fromEntries(
        Object.values(credentials)
          .filter((account) => account.roleKey)
          .map((account) => [
            account.roleKey,
            { login: account.login, password: account.password },
          ]),
      ),
    ),
    E2E_LOCAL_DATABASE: process.env.E2E_LOCAL_DATABASE,
    E2E_LOCAL_OUT: out,
    E2E_LOCAL_RESULTS: join(out, 'results'),
    MVP_JOURNEY_COMMIT_SHA: commitSha,
    MVP_JOURNEY_RUN_ID: runId,
    MVP_JOURNEY_API_DIGEST: apiDigest,
    MVP_JOURNEY_WEB_DIGEST: webDigest,
    MVP_JOURNEY_REPORT_PATH: reportPath,
    MVP_JOURNEY_SUITE_ID: suiteId,
    ...(viewportId ? { MVP_JOURNEY_VIEWPORT: viewportId } : {}),
    E2E_LOCAL_MVP_JOURNEYS: process.env.E2E_LOCAL_MVP_JOURNEYS,
  };
  const browserArgs = [
    'exec',
    '--workdir',
    root,
    ...Object.keys(browserSettings).flatMap((name) => ['-e', name]),
    context.container,
    'node',
    'node_modules/@playwright/test/cli.js',
    'test',
    `--config=${join(root, 'scripts/e2e-local/pw.config.ts')}`,
    `--reporter=line,${join(root, 'scripts/mvp-journey/evidence-reporter.mjs')}`,
    ...specPaths,
  ];
  const browser = await docker(browserArgs, {
    ...options,
    env: { ...process.env, ...browserSettings },
    secrets,
  });
  if (browser.stdout) process.stdout.write(browser.stdout);
  if (browser.stderr) process.stderr.write(browser.stderr);
  assert.equal(browser.code, 0, 'candidate image browser smoke failed');

  const verified =
    viewportId && businessSuite
      ? null
      : await docker(
          [
            'exec',
            '--workdir',
            root,
            context.container,
            'node',
            'scripts/mvp-journey/verify-evidence.mjs',
            '--report',
            reportPath,
            '--suite',
            suiteId,
            '--commit-sha',
            commitSha,
            '--run-id',
            runId,
            '--api-digest',
            apiDigest,
            '--web-digest',
            webDigest,
          ],
          { ...options, secrets },
        );
  if (suiteId === 'mvp-j04-specialty') {
    // The reporter writes mode 0600 as the browser container's user.
    // Validate in that container before teardown restores host ownership.
    const report = await checkedDocker(['exec', context.container, 'cat', reportPath], {
      ...options,
      secrets,
    });
    const document = JSON.parse(report);
    assert.equal(document.suiteId, suiteId);
    assert.equal(document.candidate.commitSha, commitSha);
    assert.equal(document.candidate.apiDigest, apiDigest);
    assert.equal(document.candidate.webDigest, webDigest);
    assert.equal(document.candidate.runId, runId);
    assert.equal(document.journeys.length, 1);
    assert.equal(document.journeys[0].viewportId, viewportId);
    assert.equal(document.journeys[0].steps.at(-1).id, 'j04-independent-release-schedule');
  }
  if (verified) {
    assert.equal(verified.code, 0, 'candidate image report verification failed');
    process.stdout.write(`${verified.stdout.trim()}\n`);
  } else {
    assert.ok(existsSync(reportPath), 'viewport evidence report must be present');
    process.stdout.write(`Viewport evidence collected for ${viewportId}\n`);
  }
  process.stdout.write(`Candidate image evidence: ${reportPath}\n`);
  exitCode = 0;
} catch (error) {
  process.stderr.write(`candidate image acceptance failed: ${error.message}\n`);
  exitCode = 1;
} finally {
  if (fixtureSetupStarted) {
    try {
      await cleanupMvpJourneyData(context, { ...options, secrets: knownSecrets() });
    } catch (error) {
      process.stderr.write(`candidate image fixture cleanup failed: ${error.message}\n`);
      exitCode = 1;
    }
  }
  if (webCreated) await docker(['rm', '-f', webContainer], { ...options, capture: true });
  if (apiCreated) await docker(['rm', '-f', apiContainer], { ...options, capture: true });
  try {
    if (prepared) {
      if (!runnerCreated) context.container = null;
      await tearDown(context, { ...options, secrets: knownSecrets() });
    } else if (runnerCreated) {
      await docker(['rm', '-f', context.container], { ...options, capture: true });
    }
  } finally {
    if (networkCreated) {
      const removed = await docker(['network', 'rm', network], options);
      if (removed.code !== 0) {
        process.stderr.write('candidate image acceptance network cleanup failed\n');
        exitCode = 1;
      }
    }
  }
}
process.exitCode = exitCode;
