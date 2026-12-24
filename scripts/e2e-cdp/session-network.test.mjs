import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareOtherTabLogin } from './session-network-dom.mjs';
import { createSessionGateway, sessionOrigin } from './session-network-gateway.mjs';

test('session network exact raw allowlist rejects queries, normalization and unknown writes', () => {
  const gateway = createSessionGateway([], () => {
    /* safe reports ignored in unit test */
  });
  for (const [method, path] of [
    ['POST', '/api/v1/auth/login'],
    ['GET', '/api/v1/auth/session'],
    ['POST', '/api/v1/employees'],
  ]) {
    assert.equal(gateway.allows(sessionOrigin + path, method), true);
    for (const suffix of ['?x=1', '?', '#x', '#', '/'])
      assert.equal(gateway.allows(sessionOrigin + path + suffix, method), false);
  }
  for (const url of [
    'http://127.0.0.1:4174/api/v1/auth/session',
    'http://user@127.0.0.1:4173/api/v1/auth/session',
    sessionOrigin + '/api/v1/x/../auth/session',
    sessionOrigin + '//api/v1/auth/session',
    sessionOrigin + '/api/v1/%61uth/session',
    sessionOrigin + '/api/v1/unknown',
    sessionOrigin + '/api/v1/auth/session?next=/api',
  ])
    assert.equal(gateway.allows(url, 'GET'), false);
  assert.equal(gateway.allows(sessionOrigin + '/api/v1/auth/token-login', 'POST'), false);
  assert.equal(gateway.allows(sessionOrigin + '/api/v1/auth/session', 'DELETE'), false);
  assert.equal(
    gateway.allows(sessionOrigin + '/api/v1/business-documents?route=opportunities', 'GET'),
    true,
  );
  for (const query of [
    'route=customers',
    'route=opportunities&x=1',
    'route=opportunities&route=opportunities',
    'route=%6fpportunities',
  ])
    assert.equal(
      gateway.allows(sessionOrigin + '/api/v1/business-documents?' + query, 'GET'),
      false,
    );
});

test('session gateway permits only exact initial page GET queries for the workspace', () => {
  const gateway = createSessionGateway([], () => undefined);
  for (const path of [
    '/api/v1/opportunities?limit=100',
    '/api/v1/business-documents?route=opportunities&limit=8',
  ]) {
    const url = sessionOrigin + path;
    assert.equal(gateway.allows(url, 'GET'), true);
    assert.equal(gateway.allows(url, 'POST'), false);
    assert.equal(gateway.allows('http://127.0.0.1:4174' + path, 'GET'), false);
    for (const suffix of ['&limit=8', '&q=abc', '#', '0'])
      assert.equal(gateway.allows(url + suffix, 'GET'), false);
  }
  for (const path of [
    '/api/v1/opportunities?limit=99',
    '/api/v1/opportunities?limit=%31%30%30',
    '/api/v1/business-documents?limit=8&route=opportunities',
    '/api/v1/business-documents?route=customers&limit=8',
  ])
    assert.equal(gateway.allows(sessionOrigin + path, 'GET'), false);
});

test('session gateway pins explicit loopback ports for every supplied API', () => {
  const local = { origin: 'http://127.0.0.1:12345' };
  const report = () => undefined;
  const gateway = createSessionGateway([local, { origin: 'http://127.0.0.1:65535' }], report);
  gateway.select(1);
  for (const origin of [
    'http://example.invalid:12345',
    'http://localhost:12345',
    'https://127.0.0.1:12345',
    'http://user@127.0.0.1:12345',
    'http://127.0.0.1:12345/path',
    'http://127.0.0.1:12345?x=1',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:4173',
  ]) {
    assert.throws(() => createSessionGateway([local, { origin }], report), /loopback API port/);
  }
  assert.throws(() => createSessionGateway([local], report).select(1));
});

test('a failed gateway bind cleans up without closing the existing listener', async () => {
  const owner = createSessionGateway([], () => undefined);
  const other = createSessionGateway([], () => undefined);
  await owner.listen();
  try {
    await assert.rejects(other.listen(), { code: 'EADDRINUSE' });
    await other.close();
    const response = await fetch(sessionOrigin + '/favicon.ico');
    assert.equal(response.status, 204);
    owner.assertClean();
  } finally {
    await owner.close();
  }
});

test('real gateway barrier holds headers before client Cookie delivery, not only body', async () => {
  const upstream = http.createServer((_, res) =>
    res.writeHead(204, { 'x-s4-transaction-complete': 'yes' }).end(),
  );
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const fixture = { origin: `http://127.0.0.1:${upstream.address().port}` };
  const gateway = createSessionGateway([fixture], () => {
    /* safe reports ignored in unit test */
  });
  try {
    fixture.origin = 'http://127.0.0.1:0'; // Later fixture changes cannot redirect a request.
    await gateway.listen();
    const barrier = gateway.arm('POST', '/api/v1/auth/logout');
    let arrived = false;
    const response = fetch(sessionOrigin + '/api/v1/auth/logout', { method: 'POST' }).then(
      (value) => {
        arrived = true;
        return value;
      },
    );
    await Promise.race([
      barrier.ready,
      response.then(() => assert.fail('response bypassed barrier')),
    ]);
    assert.equal(barrier.status, 204);
    assert.equal(barrier.noAuthCookie, true);
    await delay(100);
    assert.equal(arrived, false);
    barrier.release();
    assert.equal((await response).status, 204);
    gateway.assertClean();
  } finally {
    await gateway.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('session gateway switches between the two pinned fixture instances', async () => {
  const servers = [0, 1].map((id) => http.createServer((_, res) => res.end(String(id))));
  let gateway;
  try {
    for (const server of servers) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    }
    const origins = servers.map((server) => ({
      origin: `http://127.0.0.1:${server.address().port}`,
    }));
    gateway = createSessionGateway(origins, () => undefined);
    await gateway.listen();
    origins.reverse();
    for (const id of [0, 1, 0]) {
      gateway.select(id);
      const reply = await fetch(sessionOrigin + '/api/v1/employees');
      assert.equal(await reply.text(), String(id));
    }
    gateway.assertClean();
  } finally {
    await gateway?.close();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('reloading the secondary tab never interrupts a focus-triggered session check', async () => {
  const events = [];
  const second = {
    async send(method) {
      events.push(method);
    },
  };
  const other = {
    async evaluate() {
      events.push('mark legacy session');
    },
    async waitFor(condition) {
      assert.match(condition, /input\[name=login\]/u);
      events.push('login ready');
    },
  };
  await prepareOtherTabLogin(second, other);
  assert.deepEqual(events, [
    'mark legacy session',
    'Page.reload',
    'login ready',
    'Page.bringToFront',
  ]);
});
