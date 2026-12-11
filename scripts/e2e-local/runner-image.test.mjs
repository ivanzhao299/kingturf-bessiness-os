import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  resolveImage,
  resolveOwnedRunnerImage,
  resolveRunnerImage,
  RUNNER_NODE_VERSION,
} from './stack.mjs';

test('runner image overlays only the pinned Linux Node runtime onto the Playwright base', () => {
  const dockerfile = readFileSync(
    new URL('./Dockerfile.playwright-runner', import.meta.url),
    'utf8',
  );
  assert.match(dockerfile, /^ARG PLAYWRIGHT_IMAGE$/mu);
  assert.match(
    dockerfile,
    new RegExp(`FROM node:${RUNNER_NODE_VERSION}-bookworm-slim AS node24`, 'u'),
  );
  assert.match(dockerfile, /^FROM \$\{PLAYWRIGHT_IMAGE\} AS runner$/mu);
  assert.match(
    dockerfile,
    /^COPY --from=node24 \/usr\/local\/bin\/node \/usr\/local\/bin\/node$/mu,
  );
  assert.doesNotMatch(dockerfile, /COPY --from=node24 .*node_modules/u);
});

test('runner image names are isolated by the harness-owned container name', () => {
  assert.equal(
    resolveRunnerImage('e2e-harness-test-abc123'),
    'e2e-harness-runner-test-abc123:local',
  );
  assert.throws(() => resolveRunnerImage('other-container'), /refusing to touch container/u);
});

test('cleanup refuses a runner image recorded under a different name', () => {
  assert.equal(
    resolveOwnedRunnerImage('e2e-harness-test-abc123', 'e2e-harness-runner-test-abc123:local'),
    'e2e-harness-runner-test-abc123:local',
  );
  assert.throws(
    () => resolveOwnedRunnerImage('e2e-harness-test-abc123', 'e2e-harness-runner-other:local'),
    /refusing to remove an unowned runner image/u,
  );
});

test('the configured Playwright browser image remains the runner image base', () => {
  const previous = process.env.E2E_LOCAL_IMAGE;
  process.env.E2E_LOCAL_IMAGE = 'local/playwright:custom';
  try {
    assert.equal(resolveImage(), 'local/playwright:custom');
  } finally {
    if (previous === undefined) delete process.env.E2E_LOCAL_IMAGE;
    else process.env.E2E_LOCAL_IMAGE = previous;
  }

  const stack = readFileSync(new URL('./stack.mjs', import.meta.url), 'utf8');
  assert.match(stack, /const image = await prepareRunnerImage\(context, options\);/u);
  assert.match(stack, /context\.runnerImage = runnerImage;/u);

  const candidateRunner = readFileSync(
    new URL('../mvp-journey/run-candidate-image-smoke.mjs', import.meta.url),
    'utf8',
  );
  assert.match(
    candidateRunner,
    /context\.runnerImage = await prepareRunnerImage\(context, options\);/u,
  );
  assert.match(candidateRunner, /context\.runnerImage,/u);
});

test('service log directory exists before either detached process redirects output', () => {
  const stack = readFileSync(new URL('./stack.mjs', import.meta.url), 'utf8');
  const startServices = stack.slice(
    stack.indexOf('async function startServices('),
    stack.indexOf('export async function waitUntilReady('),
  );
  const mkdir = startServices.indexOf("mkdirSync(join(context.out, 'logs')");
  const api = startServices.indexOf('const api = await docker(');
  const web = startServices.indexOf('const web = await docker(');
  assert.ok(mkdir >= 0 && mkdir < api && mkdir < web);
});
