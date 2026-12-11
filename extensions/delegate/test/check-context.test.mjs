// Real source import/Git/approval/admission/journal; worker startup and current
// check cgroups are explicit synthetic fixtures. No worker/model/systemd/check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { prepareCheckRequest, checkContext, validateRemoteCheckedTask } from '../check-context.mjs';
import { claimCheckRequest, dispatchCheckRequest, inspectCheckJournal } from '../check-journal.mjs';
import { scopeName } from '../containment.mjs';
import { checkScopeName } from '../check-containment.mjs';
import { environments, environmentCommand } from '../environments.mjs';
import { resolveCheckLaunch, launchCheck } from '../check-launch.mjs';
import { contract } from '../remote-review-protocol.mjs';

async function checkedFixture(fn) {
  return resultFixture(async f => {
    const workerScope = scopeName(f.task.id);
    // These are mocked TRUSTED worker-start records, not evidence that a worker
    // really ran. The helper validates their role binding, not worker liveness.
    await writeFile(join(f.task.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
    await writeFile(join(f.task.directory, 'containment.json'), JSON.stringify({ version: 1, task: f.task.id, attempt: null,
      scope: workerScope, cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${workerScope}`,
      bootId: randomUUID(), inode: 123, device: 42, recordedAt: new Date().toISOString() }), { mode: 0o600 });
    let active = false, current; const boot = randomUUID();
    const missing = () => Object.assign(new Error('synthetic cgroup absence'), { code: 'ENOENT' });
    const fs = {
      async readFile(path) {
        if (path === '/proc/self/cgroup') return '0::' + current + '\n';
        if (path === '/proc/sys/kernel/random/boot_id') return boot + '\n';
        if (active && path === '/sys/fs/cgroup' + current + '/cgroup.events') return 'populated 1\nfrozen 0\n';
        throw missing();
      },
      async realpath(path) { if (active && path === '/sys/fs/cgroup' + current) return path; throw missing(); },
      async lstat(path) { if (active && path === '/sys/fs/cgroup' + current) return { ino: 999, dev: 42, isDirectory: () => true, isSymbolicLink: () => false }; throw missing(); },
    };
    let selected;
    const observeScopes = async () => ({ executionHost: f.task.executionHost, scopes: active ? [checkScopeName(selected.binding)] : [] });
    const prepare = async (extra = {}) => {
      const request = await prepareCheckRequest(f.runtimePath, { task: f.task.id, attempt: null, index: 0, nonce: randomUUID(), ...extra });
      selected = request; return request;
    };
    const claim = request => claimCheckRequest(f.runtime, request, { observeScopes, fs });
    const query = value => ({ nonce: value.request.binding.nonce, expectedFingerprint: value.fingerprint });
    const dispatch = value => dispatchCheckRequest(f.runtime, query(value), { observeScopes, fs, send: async () => {
      active = true;
      current = `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${checkScopeName(value.request.binding)}`;
      return checkContext(f.runtimePath, { task: f.task.id, attempt: null, index: 0, nonce: value.request.binding.nonce }, value.fingerprint, { fs });
    } });
    await fn({ ...f, prepare, claim, dispatch, query, fs, journalOptions: { observeScopes, fs } });
  }, { checkedExecution: true });
}

test('genuine internal checked source preparation/admission binds remote template and controller provenance', async () => {
  await checkedFixture(async f => {
    assert.equal(f.task.environment, 'implementation-checked'); assert.equal(f.task.profile, 'fixture');
    assert.equal(f.task.remoteCheck.repository.controllerPath, f.repo);
    assert.notEqual(f.task.remoteCheck.repository.controllerPath, f.task.repository.main);
    await assert.doesNotReject(validateRemoteCheckedTask(f.runtimePath, f.runtime, f.task));
    const entries = environments(f.runtime); assert.deepEqual(entries.map(entry => entry.id), ['source-review', 'implementation', 'implementation-checked']);
    // Raw-source v4 support does not advertise an incomplete transport/runtime.
    assert.throws(() => contract({ protocol: 4, sourceRevision: 'a'.repeat(40), runtimeSha256: 'b'.repeat(64), policySha256: 'c'.repeat(64),
      sourceRoot: '/remote/sources', stateRoot: '/remote/tasks', workerSlice: 'pi-delegates.slice' }));
    await assert.rejects(f.collect()); // no check-bearing result format yet
  });
});

test('edited implementation source can prepare a check; clean-worker launch guards must not be reused', async () => {
  await checkedFixture(async f => {
    await writeFile(join(f.task.worktree, 'source.txt'), 'ordinary worker edit\n');
    const request = await f.prepare();
    assert.equal(request.workerNonce, f.task.nonce); assert.equal(request.prepared.sha256, f.task.verification.prepared.sha256);
    assert.equal(request.verificationFingerprint.length, 64);
    const claim = await f.claim(request), context = await f.dispatch(claim);
    assert.equal(context.kind, 'remote-check-context'); assert.equal(context.claimFingerprint, claim.fingerprint);
    assert.equal(context.output, join(f.task.directory, 'build-output'));
    assert.equal((await lstat(context.output)).mode & 0o777, 0o700);
    assert.deepEqual(context.check, { kind: 'test', targets: ['//fixture:test'] });
    assert.equal(context.repository.controllerPath, f.repo);
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'START_RECORDED');
    await assert.rejects(checkContext(f.runtimePath, { task: f.task.id, attempt: null, index: 0, nonce: request.binding.nonce }, claim.fingerprint, { fs: f.fs }));
    await assert.rejects(lstat(f.trap), { code: 'ENOENT' });
  });
});

test('standard v2 check-launcher argv resolves only its exact slot and validates the frozen command plan', async () => {
  await checkedFixture(async f => {
    const request = await f.prepare(), claim = await f.claim(request);
    const launcher = environmentCommand(f.task, f.runtime, f.task.verification.command, ['//fixture:test'],
      { purpose: 'check', runtimePath: f.runtimePath, index: 0 });
    let projection;
    await dispatchCheckRequest(f.runtime, f.query(claim), { ...f.journalOptions, send: async () => {
      projection = await resolveCheckLaunch(launcher.args);
      for (const change of [args => { args[1] = 'worker'; }, args => { args[5] = '7'; },
        args => { args[6] = '/unapproved/command'; }, args => { args.push('--unsafe-flag'); },
        args => { args[4] = randomUUID(); }]) {
        const args = [...launcher.args]; change(args); await assert.rejects(resolveCheckLaunch(args));
      }
      await assert.rejects(launchCheck('/not-an-immutable/operator-python', launcher.args));
    } });
    assert.deepEqual(projection.args, [f.runtimePath, f.task.id, '-', '0', request.binding.nonce, claim.fingerprint]);
    assert.equal(projection.worktree, f.task.worktree);
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'DISPATCH_RECORDED');
    await assert.rejects(lstat(join(f.runtime.state, '.locks', 'checks', `started-${request.binding.nonce}.json`)), { code: 'ENOENT' });
  });
});

test('protected inputs, unplanned indices and unrelated attempts reject before a claim can be made', async () => {
  await checkedFixture(async f => {
    await assert.rejects(f.prepare({ index: 7 })); await assert.rejects(f.prepare({ attempt: randomUUID() }));
    await writeFile(join(f.task.worktree, 'nested/file'), 'unapproved dependency change\n');
    await assert.rejects(f.prepare());
    await assert.rejects(lstat(join(f.runtime.state, '.locks', 'checks')), { code: 'ENOENT' });
  });
});

test('hidden index modes cannot conceal source edits from the check factory', async () => {
  await checkedFixture(async f => {
    f.remoteGit('update-index', '--assume-unchanged', 'source.txt');
    await writeFile(join(f.task.worktree, 'source.txt'), 'hidden edit\n');
    await assert.rejects(f.prepare());
    await assert.rejects(lstat(join(f.runtime.state, '.locks', 'checks')), { code: 'ENOENT' });
  });
});

test('source movement after claim never consumes startup or runs a check on a stale fingerprint', async () => {
  await checkedFixture(async f => {
    const request = await f.prepare(), claim = await f.claim(request);
    await writeFile(join(f.task.worktree, 'source.txt'), 'changed after claim\n');
    await assert.rejects(f.dispatch(claim));
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'DISPATCH_RECORDED');
    await assert.rejects(lstat(join(f.runtime.state, '.locks', 'checks', `started-${request.binding.nonce}.json`)), { code: 'ENOENT' });
  });
});

test('runtime/profile changes do not renew approval and cannot silently use a local version-1 manifest', async () => {
  await checkedFixture(async f => {
    const manifest = JSON.parse(await readFile(f.task.verification.prepared.path, 'utf8'));
    manifest.version = 1; await writeFile(f.task.verification.prepared.path, JSON.stringify(manifest));
    await assert.rejects(f.prepare());
  });
  await checkedFixture(async f => {
    f.runtime.environments['implementation-checked'].policy.sha256 = 'f'.repeat(64);
    await writeFile(f.runtimePath, JSON.stringify(f.runtime));
    await assert.rejects(f.prepare());
  });
});

test('checked purposes require explicit new internal opt-in; older runtime boundaries remain strict', async () => {
  await checkedFixture(async f => {
    for (const change of [{ remoteExecutionProtocol: 3 }, { remoteCheckProtocol: undefined }]) {
      assert.throws(() => environments({ ...f.runtime, ...change }));
    }
  });
});
