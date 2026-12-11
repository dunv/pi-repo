// Real Unix sockets, model-free trusted executor stubs. Not native remote,
// systemd, namespace, SDK cancellation or Bazel qualification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { openCheckBroker } from '../check-broker.mjs';
import { createCheckClient } from '../check-client.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const complete = input => ({ binding: { version: 1, ...input }, state: 'COMPLETE', passed: true, code: 0, signal: null, replayAllowed: false });
async function fixture(fn, execute = async input => complete(input), count = 2) {
  const base = await mkdtemp(join(tmpdir(), 'pcbtest-'));
  const task = randomUUID(), attempt = randomUUID();
  let broker;
  try {
    broker = await openCheckBroker({ base, task, attempt, count, execute });
    await fn({ base, task, attempt, broker, environment: broker.environment, client: createCheckClient(broker.environment, count) });
  } finally { await broker?.close(); await rm(base, { recursive: true }); }
}
function raw(environment, value) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(environment.PI_DELEGATE_CHECK_SOCKET);
    let data = '';
    socket.on('error', reject);
    socket.once('connect', () => socket.end(typeof value === 'string' ? value : JSON.stringify(value)));
    socket.on('data', chunk => { data += chunk; });
    socket.once('close', () => resolve(data ? JSON.parse(data) : null));
  });
}
const request = (environment, index = 0) => ({ version: 1, capability: environment.PI_DELEGATE_CHECK_CAPABILITY, index });

test('attempt-local capability permits only planned indices; host mints binding and nonce', async () => {
  const calls = [];
  await fixture(async f => {
    assert.equal((await lstat(f.environment.PI_DELEGATE_CHECK_SOCKET)).mode & 0o777, 0o600);
    const result = await f.client.check(0);
    assert.equal(result.passed, true); assert.equal(result.replayAllowed, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { task: f.task, attempt: f.attempt, index: 0, nonce: result.nonce });
    await assert.rejects(f.client.check(0), /do not retry/);
    assert.equal((await raw(f.environment, request(f.environment))).error.includes('no retry'), true);
    assert.equal(calls.length, 1);
    await f.broker.close(); await f.broker.close();
    assert.deepEqual(await readdir(f.base), []);
  }, async input => { calls.push(input); return complete(input); });
});

test('malformed, extra selectors, wrong capability, bounds and oversize never execute', async () => {
  const calls = [];
  await fixture(async f => {
    for (const value of [null, [], {}, 'bad json', { ...request(f.environment), command: '/bin/sh' },
      { ...request(f.environment), task: randomUUID() }, { ...request(f.environment), nonce: randomUUID() },
      { ...request(f.environment), capability: '0'.repeat(64) }, request(f.environment, -1), request(f.environment, 2),
      request(f.environment, 0.1), request(f.environment, '0')]) {
      assert.ok((await raw(f.environment, value)).error);
    }
    assert.equal(await raw(f.environment, 'x'.repeat(257)), null);
    assert.equal(calls.length, 0);
    await f.client.check(0); assert.equal(calls.length, 1);
  }, async input => { calls.push(input); return complete(input); });
});

test('index is reserved before queued executor awaits; lost reply never permits replay', async () => {
  const entered = deferred(), release = deferred(), calls = [];
  await fixture(async f => {
    const socket = createConnection(f.environment.PI_DELEGATE_CHECK_SOCKET);
    socket.on('error', () => {});
    socket.once('connect', () => socket.end(JSON.stringify(request(f.environment))));
    await entered.promise;
    assert.ok((await raw(f.environment, request(f.environment))).error);
    socket.destroy(); // no reply, executor is still owned by the host
    assert.equal(calls.length, 1);
    let closed = false;
    const closing = f.broker.close().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
    release.resolve(); await closing;
    assert.equal(calls.length, 1); assert.deepEqual(await readdir(f.base), []);
  }, async input => { calls.push(input); entered.resolve(); await release.promise; return complete(input); });
});

test('client abort or shutdown stops waiting, not trusted execution; no client resend', async () => {
  for (const mode of ['abort', 'shutdown']) {
    const entered = deferred(), release = deferred(); let calls = 0;
    await fixture(async f => {
      const controller = new AbortController();
      const pending = assert.rejects(f.client.check(0, controller.signal), /do not retry/);
      await entered.promise;
      if (mode === 'abort') controller.abort(); else { f.client.close(); f.client.close(); }
      await pending;
      await assert.rejects(f.client.check(0));
      assert.equal(calls, 1);
      release.resolve(); await f.broker.close();
      assert.equal(calls, 1);
    }, async input => { calls++; entered.resolve(); await release.promise; return complete(input); });
  }
});

test('executor failure, incomplete, stale, failed and forged outcomes never pass or restore an index', async () => {
  for (const mode of ['throw', 'INCOMPLETE', 'STALE', 'failed', 'forged']) {
    let calls = 0;
    await fixture(async f => {
      await assert.rejects(f.client.check(0), /do not retry/);
      await assert.rejects(f.client.check(0));
      assert.ok((await raw(f.environment, request(f.environment))).error);
      assert.equal(calls, 1);
    }, async input => {
      calls++;
      if (mode === 'throw') throw new Error('must not leak runtime secrets');
      if (mode === 'forged') return complete({ ...input, nonce: randomUUID() });
      return { ...complete(input), state: mode === 'failed' ? 'COMPLETE' : mode, passed: false, code: 42 };
    });
  }
});

test('different attempt capability cannot use a sibling broker', async () => {
  await fixture(async f => {
    await fixture(async g => {
      assert.ok((await raw(g.environment, request(f.environment))).error);
      await f.client.check(0); await g.client.check(0);
    });
  });
});

test('drain rejects partial requests and does not hang on clients that never finish', async () => {
  await fixture(async f => {
    const socket = createConnection(f.environment.PI_DELEGATE_CHECK_SOCKET);
    socket.on('error', () => {});
    await new Promise(resolve => socket.once('connect', resolve));
    socket.write('{');
    await f.broker.close();
    socket.destroy();
    await assert.rejects(f.client.check(0));
    await assert.rejects(f.client.check(0));
    assert.deepEqual(await readdir(f.base), []);
  });
});

test('unplanned entries in broker directory are not recursively swept', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pcbtest-'));
  try {
    const broker = await openCheckBroker({ base, task: randomUUID(), attempt: null, count: 1, execute: complete });
    const directory = join(base, (await readdir(base))[0]);
    await writeFile(join(directory, 'unexpected'), 'retain');
    await assert.rejects(broker.close(), /ENOTEMPTY/);
    assert.deepEqual(await readdir(directory), ['unexpected']);
  } finally { await rm(base, { recursive: true }); }
});

test('client refuses bad configuration, pre-aborted requests and untrusted oversized/malformed replies', async () => {
  assert.throws(() => createCheckClient({}, 1));
  await fixture(async f => {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.client.check(0, controller.signal));
    await assert.rejects(f.client.check(0));
  });
  for (const response of ['x'.repeat(4097), '{}', JSON.stringify({ ...complete({}), version: 1 })]) {
    const base = await mkdtemp(join(tmpdir(), 'pcbtest-')), path = join(base, 's');
    const server = createServer({ allowHalfOpen: true }, socket => {
      socket.on('error', () => {}); socket.resume(); socket.once('end', () => socket.end(response));
    });
    try {
      await new Promise(resolve => server.listen(path, resolve));
      const client = createCheckClient({ PI_DELEGATE_CHECK_SOCKET: path, PI_DELEGATE_CHECK_CAPABILITY: '0'.repeat(64) }, 1);
      await assert.rejects(client.check(0)); await assert.rejects(client.check(0));
    } finally { await new Promise(resolve => server.close(resolve)); await rm(base, { recursive: true }); }
  }
});
