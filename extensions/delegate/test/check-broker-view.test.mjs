// Real host preparation/admission and Unix socket identities; synthetic cgroup
// observations only. No model, systemd launch, namespace or checked workload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, chmod, link, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { resultFixture } from './result-transfer-fixture.mjs';
import { openCheckBroker } from '../check-broker.mjs';
import { saveCheckBrokerView, validateCheckBrokerView } from '../check-broker-view.mjs';
import { remoteCheckedWorkerContext } from '../remote-worker-context.mjs';
import { recordContainment, scopeName } from '../containment.mjs';

async function fixture(fn) {
  await resultFixture(async f => {
    const scope = scopeName(f.task.id), boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const group = `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`;
    const fs = { readFile: async path => path === '/proc/self/cgroup' ? `0::${group}\n` : `${boot}\n`,
      realpath: async path => path, lstat: async () => ({ ino: 123, dev: 42, isDirectory: () => true, isSymbolicLink: () => false }) };
    await writeFile(join(f.task.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
    await recordContainment(f.task, undefined, fs);
    const broker = await openCheckBroker({ base: f.runtime.home, task: f.task.id, attempt: null, count: f.task.checks.length,
      execute: async () => { throw new Error('No check may be requested by this test'); } });
    const options = { socketRoot: f.runtime.home }, environment = broker.environment;
    try {
      const view = await saveCheckBrokerView(f.task, f.runtimePath, environment, options);
      await fn({ ...f, broker, view, options, environment, fs,
        context: () => remoteCheckedWorkerContext(f.runtimePath, f.task.id, { ...options, environment, fs }) });
    } finally { await broker.close(); }
  }, { checkedExecution: true });
}

test('checked INITIAL context binds exact live socket/approval/source/slice without exposing dependencies or capability', async () => {
  await fixture(async f => {
    assert.deepEqual(await validateCheckBrokerView(f.task, f.runtimePath, f.environment, f.options), f.view);
    const value = await f.context();
    assert.equal(value.version, 2); assert.equal(value.kind, 'remote-checked-worker-context');
    assert.equal(value.attempt, null); assert.equal(value.nonce, f.task.nonce); assert.deepEqual(value.broker, f.view);
    const text = JSON.stringify(value);
    assert.ok(!text.includes(f.environment.PI_DELEGATE_CHECK_CAPABILITY));
    assert.ok(!text.includes('approved-remote-template')); assert.ok(!text.includes('/fixture/approved-vendor'));
    assert.equal((await readFile(join(f.task.directory, 'check-broker.json'), 'utf8')).includes(f.environment.PI_DELEGATE_CHECK_CAPABILITY), false);
    await assert.rejects(saveCheckBrokerView(f.task, f.runtimePath, f.environment, f.options), /EEXIST/);
    await assert.rejects(validateCheckBrokerView(f.task, f.runtimePath, f.environment)); // fixed production root, no implicit test path
  });
});

test('wrong attempt capability, socket/worker/plan/runtime/host binding and control aliases refuse', async () => {
  await fixture(async f => {
    await assert.rejects(validateCheckBrokerView(f.task, f.runtimePath, { ...f.environment, PI_DELEGATE_CHECK_CAPABILITY: '0'.repeat(64) }, f.options));
    const path = join(f.task.directory, 'check-broker.json');
    for (const change of [v => v.socket.inode++, v => v.socket.directory.inode++, v => v.workerNonce = f.task.id,
      v => v.taskPlanHash = '0'.repeat(64), v => v.executionHost.id = 'foreign', v => v.runtime.sha256 = '0'.repeat(64),
      v => v.attempt = f.task.id, v => v.extra = true]) {
      const data = structuredClone(f.view); change(data);
      await writeFile(path, JSON.stringify(data)); await assert.rejects(f.context());
      await writeFile(path, JSON.stringify(f.view));
    }
    await chmod(f.environment.PI_DELEGATE_CHECK_SOCKET, 0o666); await assert.rejects(f.context());
    await chmod(f.environment.PI_DELEGATE_CHECK_SOCKET, 0o600);
    const alias = join(f.task.directory, 'view-alias'); await link(path, alias); await assert.rejects(f.context()); await unlink(alias);
    assert.equal((await f.context()).nonce, f.task.nonce);
  });
});

test('dirty launch source, cleanup markers and wrong actual scope cannot use a valid socket view', async () => {
  await fixture(async f => {
    await writeFile(join(f.task.worktree, 'new-worker-edit'), 'too early'); await assert.rejects(f.context());
    await unlink(join(f.task.worktree, 'new-worker-edit'));
    const cleanup = join(f.task.directory, 'remote-cleanup-closing.json'); await writeFile(cleanup, '{}'); await assert.rejects(f.context()); await unlink(cleanup);
    await assert.rejects(remoteCheckedWorkerContext(f.runtimePath, f.task.id, { ...f.options, environment: f.environment,
      fs: { ...f.fs, readFile: async path => path === '/proc/self/cgroup' ? '0::/foreign.scope\n' : f.fs.readFile(path) } }));
    assert.equal((await f.context()).task, f.task.id);
  });
});
