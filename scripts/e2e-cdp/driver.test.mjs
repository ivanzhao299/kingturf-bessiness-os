import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { createDriver } from './driver.mjs';

function runtime(context, method, params) {
  if (method === 'Runtime.evaluate') {
    if (params.expression === 'globalThis' && !params.returnByValue)
      return { result: { objectId: 'synthetic-page' } };
    return { result: { value: runInContext(params.expression, context) } };
  }
  assert.equal(params.objectId, 'synthetic-page');
  if (method === 'Runtime.releaseObject') return {};
  assert.equal(method, 'Runtime.callFunctionOn');
  const fn = runInContext(params.functionDeclaration, context);
  return { result: { value: fn(...params.arguments.map((arg) => arg.value)) } };
}

test('page data travels as structured CDP arguments, never as source', async () => {
  const values = [`引号'"\\\n换行`, ['中文', 'A', true], 42];
  const calls = [];
  const context = createContext({});
  const driver = createDriver(async (method, params) => {
    calls.push([method, params]);
    return runtime(context, method, params);
  });
  const echo = (text, list, number) => ({ text, list, number });
  for (const text of [values[0], 'second value']) {
    const result = await driver.evaluate(echo, text, values[1], values[2]);
    assert.equal(result.text, text);
    assert.deepEqual(result.list, values[1]);
    assert.equal(result.number, values[2]);
  }
  assert.deepEqual(
    calls.map(([method]) => method),
    Array(2).fill(['Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.releaseObject']).flat(),
  );
  assert.equal(calls[1][1].functionDeclaration, calls[4][1].functionDeclaration);
  assert.ok(!calls[1][1].functionDeclaration.includes(values[0]));
  assert.deepEqual(
    calls[1][1].arguments,
    values.map((value) => ({ value })),
  );
  assert.equal(calls[1][1].returnByValue, true);
  assert.equal(calls[1][1].awaitPromise, true);
  await assert.rejects(driver.evaluate('true', values[0]), /require a page function/u);
});

test('a failed page call releases its handle and retains the original error', async () => {
  const released = [];
  const driver = createDriver(async (method, params) => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'page-id' } };
    if (method === 'Runtime.releaseObject') {
      released.push(params.objectId);
      throw new Error('context closed');
    }
    throw new Error('page call failed');
  });
  await assert.rejects(
    driver.evaluate(() => true),
    /page call failed/u,
  );
  assert.deepEqual(released, ['page-id']);
});

function syntheticDom({
  positions = [60, 60],
  visible = true,
  hit = true,
  animations = [],
  groupContains = true,
  groupBefore = false,
  replaceAt = Infinity,
} = {}) {
  let samples = 0;
  let scrolls = 0;
  let queries = 0;
  const inputs = [];
  const group = {
    contains: () => groupContains,
    compareDocumentPosition: () => (groupBefore ? 4 : 2),
    getAnimations: () => (typeof animations === 'function' ? animations(samples) : animations),
  };
  const sidebar = { querySelectorAll: () => [group] };
  const node = {
    isConnected: true,
    dataset: { appRoute: 'different', routeView: 'different' },
    getClientRects: () => (visible ? [1] : []),
    scrollIntoView: () => {
      scrolls++;
    },
    getBoundingClientRect: () => {
      const x = positions[Math.min(samples++, positions.length - 1)];
      return { x, y: 100, width: 10, height: 20 };
    },
    contains: (candidate) => candidate === node,
    closest: () => sidebar,
  };
  const context = createContext({
    document: {
      querySelector: (selector) =>
        selector.includes('.nav-parent') ? null : ++queries >= replaceAt ? { ...node } : node,
      querySelectorAll: () => [node],
      elementFromPoint: () => (hit ? node : {}),
    },
    innerWidth: 1000,
    innerHeight: 1000,
    scrollX: 0,
    scrollY: 0,
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
  });
  const send = async (method, params) => {
    if (method.startsWith('Runtime.')) {
      try {
        return runtime(context, method, params);
      } catch {
        return { exceptionDetails: {} };
      }
    }
    assert.equal(method, 'Input.dispatchMouseEvent');
    inputs.push(params);
  };
  return { driver: createDriver(send), inputs, samples: () => samples, scrolls: () => scrolls };
}

test('real click waits for moving geometry and uses its final stable point without a second scroll', async () => {
  const probe = syntheticDom({ positions: [10, 35, 60, 60] });
  await probe.driver.click('[data-app-route="costing"]');
  assert.deepEqual(
    probe.inputs.map((event) => [event.type, event.x, event.y]),
    [
      ['mousePressed', 65, 110],
      ['mouseReleased', 65, 110],
    ],
  );
  assert.equal(probe.scrolls(), 1);
  assert.ok(probe.samples() >= 4);
});

test('related running max-height transitions must finish even when geometry briefly stops', async () => {
  const probe = syntheticDom({
    animations: (samples) =>
      samples < 3 ? [{ transitionProperty: 'max-height', playState: 'running' }] : [],
  });
  await probe.driver.click('[data-app-route="costing"]');
  assert.ok(probe.samples() >= 4);
  assert.equal(probe.inputs.length, 2);
});

test('preceding navigation group layout transitions also affect the target position', async () => {
  const probe = syntheticDom({
    groupContains: false,
    groupBefore: true,
    animations: (samples) =>
      samples < 3 ? [{ transitionProperty: 'max-height', pending: true }] : [],
  });
  await probe.driver.click('[data-app-route="costing"]');
  assert.ok(probe.samples() >= 4);
});

test('unrelated following layout animations and non-layout animations do not block clicks', async () => {
  for (const options of [
    {
      groupContains: false,
      animations: [{ transitionProperty: 'max-height', playState: 'running' }],
    },
    {
      animations: [
        { transitionProperty: 'opacity', playState: 'running' },
        { playState: 'running' },
      ],
    },
  ]) {
    const probe = syntheticDom(options);
    await probe.driver.click('[data-app-route="costing"]');
    assert.equal(probe.samples(), 2);
    assert.equal(probe.inputs.length, 2);
  }
});

test('a replaced real node cannot inherit the old target coordinate', async () => {
  const probe = syntheticDom({ replaceAt: 3 });
  await assert.rejects(
    probe.driver.click('[data-app-route="costing"]'),
    /CDP DOM evaluation failed/u,
  );
  assert.equal(probe.inputs.length, 0);
});

for (const [name, options] of [
  ['hidden', { visible: false }],
  ['occluded by a neighboring item', { hit: false }],
  ['outside viewport', { positions: [1100, 1100] }],
  ['continuously moving', { positions: Array.from({ length: 60 }, (_, index) => index * 10) }],
])
  test(`the original shared deadline rejects a target ${name} without dispatch`, async (context) => {
    let now = 0;
    context.mock.method(Date, 'now', () => (now += 1000));
    const probe = syntheticDom(options);
    await assert.rejects(
      probe.driver.click('[data-app-route="costing"]'),
      /stable unobscured click target/u,
    );
    assert.equal(probe.inputs.length, 0);
    assert.equal(probe.scrolls(), 1);
    assert.ok(probe.samples() <= 60);
    assert.equal(now, 4000);
  });

test('route mismatch still fails rather than rewriting hash or retrying the click', async () => {
  const probe = syntheticDom();
  await assert.rejects(probe.driver.route('costing'), /exclusive route costing/u);
  assert.equal(probe.inputs.length, 2);
  assert.equal(probe.scrolls(), 1);
});

function delayedViewport({
  width = 1440,
  height = 1000,
  settleAt = 3,
  shell = true,
  delayCommercial = false,
} = {}) {
  let polls = 0;
  const commands = [];
  const expected = width < 640 ? 'mobile' : width < 1024 ? 'tablet' : 'desktop';
  const current = () => (polls >= settleAt ? expected : 'stale');
  const commercial = { classList: { contains: (value) => value === current() } };
  const frame = {
    classList: { contains: (value) => value === (delayCommercial ? expected : current()) },
    querySelector: () => commercial,
  };
  const context = createContext({
    innerWidth: width,
    innerHeight: height,
    document: { querySelector: () => (shell ? frame : null) },
  });
  const send = async (method, params) => {
    commands.push(method);
    if (method === 'Emulation.setDeviceMetricsOverride') return {};
    if (method === 'Runtime.callFunctionOn') polls++;
    return runtime(context, method, params);
  };
  return { driver: createDriver(send), polls: () => polls, current, commands, expected };
}

test('viewport waits for delayed shell and commercial resize state rather than metrics alone', async () => {
  for (const width of [390, 800, 1440]) {
    for (const delayCommercial of [false, true]) {
      const probe = delayedViewport({ width, delayCommercial });
      await probe.driver.viewport(width, 1000, width < 640);
      assert.equal(
        probe.current(),
        probe.expected,
        'metrics must not resolve before actual layout state',
      );
      assert.equal(probe.polls(), 3);
      assert.equal(
        probe.commands.some((method) => method.startsWith('Input.')),
        false,
      );
    }
  }
});

test('viewport setup before mount accepts metrics without inventing a shell', async () => {
  const probe = delayedViewport({ shell: false });
  await probe.driver.viewport(1440, 1000, false);
  assert.equal(probe.polls(), 1);
  assert.equal(
    probe.commands.some((method) => method.startsWith('Input.')),
    false,
  );
});

test('stale responsive state exhausts the original sixty polls without clicks or mutation', async () => {
  const probe = delayedViewport({ settleAt: Infinity });
  await assert.rejects(probe.driver.viewport(1440, 1000, false), /device metrics/u);
  assert.equal(probe.polls(), 60);
  assert.equal(probe.current(), 'stale');
  assert.equal(
    probe.commands.some((method) => method.startsWith('Input.')),
    false,
  );
});
