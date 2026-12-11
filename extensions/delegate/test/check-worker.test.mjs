// Load the actual worker extension with installed SDK dependencies, but no
// agent/model, subprocess check, network provider or live remote execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resultFixture } from './result-transfer-fixture.mjs';
import { openCheckBroker } from '../check-broker.mjs';
import { workerOutputDirectory } from '../core.mjs';
import { loadExtensions, createExtensionRuntime } from '../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js';

async function worker(f, environment, fn) {
  const variables = { PI_DELEGATE_RUNTIME: f.runtimePath, PI_DELEGATE_TASK: f.task.id,
    PI_DELEGATE_ATTEMPT: undefined, PI_DELEGATE_CHECK_SOCKET: undefined, PI_DELEGATE_CHECK_CAPABILITY: undefined, ...environment };
  const prior = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(variables)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try {
    const api = createExtensionRuntime(); api.setActiveTools = () => {};
    const loaded = await loadExtensions([new URL('../worker.ts', import.meta.url).pathname], f.task.worktree, undefined, api);
    await fn(loaded);
  } finally { for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

test('payload 4 worker output is never written to trusted control roots', () => {
  const task = { directory: '/fixture/task' }, attempt = '11111111-1111-4111-8111-111111111111';
  assert.equal(workerOutputDirectory(task, { remoteExecutionProtocol: 4 }), '/fixture/task/worker-output');
  assert.equal(workerOutputDirectory(task, { remoteExecutionProtocol: 4 }, attempt), `/fixture/task/revisions/${attempt}/worker-output`);
  assert.equal(workerOutputDirectory(task, {}), '/fixture/task');
});

test('checked worker uses index-only broker, sequential tool and idempotent shutdown, not shadow flock', async () => {
  await resultFixture(async f => {
    const calls = [];
    const broker = await openCheckBroker({ base: f.runtime.home, task: f.task.id, attempt: null, count: f.task.checks.length,
      execute: async input => { calls.push(input); return { binding: input, state: 'COMPLETE', passed: true, code: 0, signal: null, replayAllowed: false }; } });
    try {
      await worker(f, broker.environment, async loaded => {
        assert.deepEqual(loaded.errors, []);
        const extension = loaded.extensions[0], tool = extension.tools.get('delegate_check').definition;
        assert.equal(tool.executionMode, 'sequential');
        const reply = await tool.execute('check', { index: 0 });
        assert.equal(reply.details, undefined); assert.equal(JSON.parse(reply.content[0].text).passed, true);
        assert.equal(calls.length, 1); assert.equal(calls[0].task, f.task.id); assert.equal(calls[0].attempt, null);
        await assert.rejects(tool.execute('repeat', { index: 0 }));
        assert.equal(calls.length, 1);
        const shutdown = extension.handlers.get('session_shutdown');
        assert.equal(shutdown.length, 1);
        await shutdown[0]({}); await shutdown[0]({});
        assert.equal((await readdir(f.runtime.state)).includes('verification.lock'), false);
        assert.equal((await readdir(f.task.directory)).includes('checks'), false);
      });
    } finally { await broker.close(); }
  }, { checkedExecution: true });
});

test('checked worker without a capability fails startup, never falls back to local verification', async () => {
  await resultFixture(async f => {
    await worker(f, {}, async loaded => {
      assert.equal(loaded.errors.length, 1);
      assert.match(loaded.errors[0].error, /Remote check failed\/incomplete/);
    });
    assert.equal((await readdir(f.runtime.state)).includes('verification.lock'), false);
  }, { checkedExecution: true });
});

test('changing checked runtime flags cannot redirect an existing remote task to local checks', async () => {
  await resultFixture(async f => {
    const runtime = JSON.parse(await readFile(f.runtimePath, 'utf8'));
    delete runtime.remoteCheckProtocol;
    await writeFile(f.runtimePath, JSON.stringify(runtime));
    await worker(f, {}, async loaded => {
      assert.equal(loaded.errors.length, 1);
      assert.match(loaded.errors[0].error, /separately opted-in checked purposes|Remote checked client/);
    });
    assert.equal((await readdir(f.runtime.state)).includes('verification.lock'), false);
  }, { checkedExecution: true });
});
