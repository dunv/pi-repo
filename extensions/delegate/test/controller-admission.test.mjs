// Local journals + fake callbacks/queue; actual host APIs only in temporary roots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { controllerFixture as fixture, setupController, preparationReply, admissionReply } from './controller-fixture.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';
import { dispatchControllerAdmission } from '../controller-intent.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask, inspectAdmission } from '../admission.mjs';
import { assertAdmissionLaunch } from '../admission-records.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { snapshot, digest } from '../core.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
async function prepared(f) {
  const created = await f.create(); await f.send(created.fingerprint, preparationReply); return created;
}

test('requires complete recorded preparation, then fences one separate admission request without rewriting original source/intent/receipts', () => fixture(async f => {
  const created = await prepared(f), original = new Map();
  for (const name of ['intent.json', 'source.json', 'intent-complete.json', 'prepare-send.json', 'prepare-reply.json', 'prepare-complete.json']) original.set(name, await readFile(join(f.directory, name)));
  let calls = 0;
  const ack = await f.admit(created.fingerprint, async frame => {
    calls++; assert.equal(frame.operation, 'admit');
    const request = JSON.parse(frame.requestBytes), claim = JSON.parse(await readFile(f.claimPath));
    assert.deepEqual(request, { task: f.input.task, attempt: null, nonce: f.input.admissionNonce, expectedHost: f.input.expectedHost,
      expectedFingerprint: digest(claim.base + claim.base + '\n') });
    assert.equal(frame.requestHash, digest(frame.requestBytes)); assert.equal(request.plan, undefined); assert.equal(request.source, undefined);
    const fence = JSON.parse(await readFile(f.admitFencePath)); assert.equal(fence.nonce, f.input.admissionNonce); assert.match(fence.preparationHash, /^[a-f0-9]{64}$/);
    assert.ok((await lstat(join(f.directory, 'admit-send.json'))).isFile()); return admissionReply(frame);
  });
  assert.equal(ack.operation, 'admit'); assert.equal(ack.nonce, f.input.admissionNonce); assert.equal(ack.dispatch, 'ACKNOWLEDGED');
  assert.equal(ack.remoteState, 'UNVERIFIED'); assert.equal(ack.accepted, false); assert.equal(ack.reviewRequired, true); assert.equal(ack.workerAdmitted, undefined);
  for (const [name, bytes] of original) assert.deepEqual(await readFile(join(f.directory, name)), bytes);
  const seen = await f.inspect(); assert.equal(seen.preparationDispatch, 'ACKNOWLEDGED'); assert.equal(seen.admissionDispatch, 'ACKNOWLEDGED');
  assert.equal(seen.remoteState, 'UNVERIFIED'); assert.equal(seen.phase, undefined); assert.equal(seen.exitCode, undefined);
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
}));

test('unprepared, uncertain or missing preparation markers cannot authorize the distinct admission transaction', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; })); await absent(f.admitFencePath);
  await assert.rejects(f.send(created.fingerprint, () => { throw new Error('lost preparation reply'); }));
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; })); await absent(f.admitFencePath);
  assert.equal(calls, 0); assert.equal((await f.inspect()).admissionDispatch, 'NOT_CLAIMED');
}));

test('a valid preparation reply without its local completion marker is still insufficient and is never repaired', () => fixture(async f => {
  const created = await prepared(f); await rm(join(f.directory, 'prepare-complete.json')); let calls = 0;
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; })); assert.equal(calls, 0); await absent(f.admitFencePath);
  assert.equal((await f.inspect()).preparationDispatch, 'REPLY_RECORDED'); await absent(join(f.directory, 'prepare-complete.json'));
}));

test('lost admission reply leaves one permanently uncertain call; inspection never repeats admission or preparation', () => fixture(async f => {
  const created = await prepared(f); let calls = 0;
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; throw new Error('PRIVATE_LOST_ADMISSION_REPLY'); }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
  const seen = await f.inspect(); assert.equal(seen.preparationDispatch, 'ACKNOWLEDGED'); assert.equal(seen.admissionDispatch, 'SEND_RECORDED'); assert.equal(seen.remoteState, 'UNVERIFIED');
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  await absent(join(f.directory, 'admit-complete.json'));
}));

test('whole bundle loss retains independent prepare/admit claims and nonces, without fabricating historical success', () => fixture(async f => {
  const created = await prepared(f); let calls = 0;
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; throw new Error('disconnect'); })); await rm(f.directory, { recursive: true });
  const seen = await f.inspect(); assert.equal(seen.localIntent, 'INCOMPLETE'); assert.equal(seen.preparationDispatch, 'CLAIM_RECORDED'); assert.equal(seen.admissionDispatch, 'CLAIM_RECORDED');
  assert.equal(seen.admissionNonce, f.input.admissionNonce); assert.equal(seen.preparationNonce, f.input.preparationNonce);
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1); await absent(f.directory);
}));

test('recorded admission reply without acknowledgement marker never gets repaired or used as permission to resend', () => fixture(async f => {
  const created = await prepared(f); let calls = 0; await f.admit(created.fingerprint, frame => { calls++; return admissionReply(frame); });
  await rm(join(f.directory, 'admit-complete.json')); assert.equal((await f.inspect()).admissionDispatch, 'REPLY_RECORDED');
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1); await absent(join(f.directory, 'admit-complete.json'));
}));

test('concurrent admission callers invoke the trusted callback once', () => fixture(async f => {
  const created = await prepared(f); let calls = 0;
  const send = async frame => { calls++; return admissionReply(frame); };
  const results = await Promise.allSettled([f.admit(created.fingerprint, send), f.admit(created.fingerprint, send)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
}));

test('cancellation and wrong/missing caller fingerprint or identity refuse before admission claim', () => fixture(async f => {
  const created = await prepared(f); let calls = 0; const send = () => { calls++; };
  await assert.rejects(f.admit(created.fingerprint, send, undefined, { ...f.options, guard: () => { throw new Error('cancel'); } }));
  for (const patch of [{ expectedFingerprint: undefined }, { expectedFingerprint: null }, { expectedFingerprint: '0'.repeat(64) }, { task: randomUUID() },
    { expectedHost: { ...f.input.expectedHost, id: 'foreign' } }, { nonce: f.input.preparationNonce }, { expectedRemoteFingerprint: '0'.repeat(64) }]) {
    const request = { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint, ...patch };
    await assert.rejects(f.admit(created.fingerprint, send, request));
  }
  assert.equal(calls, 0); await absent(f.admitFencePath);
}));

for (const phase of ['QUEUED', 'RUNNING', 'PAUSED', 'EXITED']) {
  test(`historical ${phase} admission acknowledgement never becomes a current worker/provider completion claim`, () => fixture(async f => {
    const created = await prepared(f); const ack = await f.admit(created.fingerprint, frame => admissionReply(frame, phase));
    assert.equal(ack.dispatch, 'ACKNOWLEDGED'); assert.equal(ack.remoteState, 'UNVERIFIED'); assert.equal(ack.phase, undefined); assert.equal(ack.exitCode, undefined); assert.equal(ack.accepted, false);
    const seen = await f.inspect(); assert.equal(seen.admissionDispatch, 'ACKNOWLEDGED'); assert.equal(seen.phase, undefined); assert.equal(seen.exitCode, undefined);
  }));
}

test('wrong admission response binding, phase, attempt or acceptance cannot write an acknowledgement or authorize another call', async () => {
  for (const mode of ['hash', 'host', 'preparation-nonce', 'attempt', 'UNKNOWN', 'KILLED', 'LOCKED', 'STASHED', 'accepted', 'review', 'exit']) await fixture(async f => {
    const created = await prepared(f); let calls = 0;
    await assert.rejects(f.admit(created.fingerprint, frame => {
      calls++; const response = admissionReply(frame);
      if (mode === 'hash') response.requestHash = '0'.repeat(64);
      if (mode === 'host') response.result.executionHost.id = 'foreign';
      if (mode === 'preparation-nonce') response.result.nonce = f.input.preparationNonce;
      if (mode === 'attempt') response.result.attempt = randomUUID();
      if (['UNKNOWN', 'KILLED', 'LOCKED', 'STASHED'].includes(mode)) response.result.phase = mode;
      if (mode === 'accepted') response.result.accepted = true;
      if (mode === 'review') response.result.reviewRequired = false;
      if (mode === 'exit') response.result.exitCode = 0;
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    assert.equal((await f.inspect()).admissionDispatch, 'SEND_RECORDED'); await absent(join(f.directory, 'admit-complete.json'));
    await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  });
});

test('preparation/control/source drift during admission prevents acknowledgement but never repeats the already sent action', async () => {
  for (const mode of ['preparation', 'source']) await fixture(async f => {
    const created = await prepared(f); let calls = 0;
    await assert.rejects(f.admit(created.fingerprint, async frame => {
      calls++;
      if (mode === 'source') await writeFile(join(f.directory, 'source.json'), '{}');
      else {
        const path = join(f.directory, 'prepare-complete.json'), marker = JSON.parse(await readFile(path)); marker.recordedAt = new Date(0).toISOString(); await writeFile(path, JSON.stringify(marker));
      }
      return admissionReply(frame);
    }), e => e.code === 'DISPATCH_UNKNOWN');
    if (mode === 'source') { const seen = await f.inspect(); assert.equal(seen.localIntent, 'UNVERIFIED'); assert.equal(seen.admissionDispatch, 'SEND_RECORDED'); }
    else await assert.rejects(f.inspect());
    await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1); await absent(join(f.directory, 'admit-complete.json'));
  });
});

test('caller mutation cannot change the chosen admission callback, endpoint, job nonce or canonical bytes', () => fixture(async f => {
  const created = await prepared(f), request = { task: f.input.task, expectedHost: structuredClone(f.input.expectedHost), expectedFingerprint: created.fingerprint };
  const config = { ...f.options }; let calls = 0;
  config.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).nonce, f.input.admissionNonce); assert.equal(frame.transport.target, 'fixture-execution'); return admissionReply(frame); };
  config.guard = () => { request.task = randomUUID(); request.expectedHost.id = 'foreign'; config.send = () => { throw new Error('wrong callback'); }; };
  const ack = await dispatchControllerAdmission(request, config); assert.equal(ack.task, f.input.task); assert.equal(calls, 1);
}));

test('forged out-of-order admission files or corrupt permanent admission claims do not become unclaimed state or preparation permission', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  const rogue = join(f.directory, 'admit-send.json'); await writeFile(rogue, '{}', { mode: 0o600 });
  await assert.rejects(f.send(created.fingerprint, () => { calls++; })); await assert.rejects(f.inspect()); assert.equal(calls, 0); await rm(rogue);
  await f.send(created.fingerprint, preparationReply); await writeFile(f.admitFencePath, 'null', { mode: 0o600 });
  await assert.rejects(f.admit(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); await assert.rejects(f.inspect()); assert.equal(calls, 0);
}));

for (const mode of ['dirty', 'clean', 'lost-add', 'lost-enqueue', 'remote-source-drift', 'masked-index', 'assume-unchanged', 'masked-after-add']) {
  test(`model-free host preparation/admission: ${mode}, with real host snapshot checks and no duplicate add/enqueue`, () => resultFixture(async remote => {
    const local = { ...remote, repo: mode === 'clean' ? remote.task.worktree : remote.repo,
      runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } }, f = await setupController(local);
    f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
    const created = await f.create();
    await f.send(created.fingerprint, async frame => ({ requestHash: frame.requestHash,
      result: await prepareRemoteSource(remote.runtimePath, JSON.parse(frame.requestBytes), { namespace: remote.task.namespace }) }));
    let task = await loadWorkspace(remote.runtime, f.input.task), adds = 0, enqueues = 0;
    const maskSource = async () => {
      execFileSync(remote.runtime.git, ['-C', task.worktree, 'update-index', mode === 'assume-unchanged' ? '--assume-unchanged' : '--skip-worktree', 'source.txt']);
      await writeFile(join(task.worktree, 'source.txt'), 'hidden source edit must not escape raw verification');
    };
    if (['masked-index', 'assume-unchanged'].includes(mode)) await maskSource();
    if (mode === 'remote-source-drift') await writeFile(join(task.worktree, 'source.txt'), 'unexpected source edit before admission');
    const backend = { config: { namespace: remote.task.namespace, home: remote.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => remote.rows,
      add: async (_argv, _cwd, label) => { adds++; remote.rows.push({ id: 43, created: new Date().toISOString(), phase: 'STASHED', references: [task.id], label });
        if (mode === 'masked-after-add') await maskSource(); if (mode === 'lost-add') throw new Error('lost add reply'); return 43; },
      enqueue: async () => { enqueues++; remote.rows[1].phase = 'QUEUED'; if (mode === 'lost-enqueue') throw new Error('lost enqueue reply'); } };
    const send = async frame => {
      assert.equal(frame.operation, 'admit'); const request = JSON.parse(frame.requestBytes);
      if (mode !== 'remote-source-drift') assert.equal(request.expectedFingerprint, await snapshot(task, remote.runtime));
      return { requestHash: frame.requestHash, result: await admitPreparedTask(remote.runtimePath, request, { backend }) };
    };
    if (['dirty', 'clean'].includes(mode)) {
      await f.admit(created.fingerprint, send); task = await loadWorkspace(remote.runtime, task.id); assert.equal(task.nonce, f.input.admissionNonce);
      assert.equal((await f.inspect()).admissionDispatch, 'ACKNOWLEDGED');
      // Even if a queued initial task later gets a misleading clean Git diff,
      // direct/scope launch authorization must recheck the actual raw source.
      await maskSource(); await assert.rejects(assertAdmissionLaunch(task, remote.runtimePath, remote.runtime));
    } else {
      await assert.rejects(f.admit(created.fingerprint, send), e => e.code === 'DISPATCH_UNKNOWN'); assert.equal((await f.inspect()).admissionDispatch, 'SEND_RECORDED');
      if (!['remote-source-drift', 'masked-index', 'assume-unchanged'].includes(mode)) {
        const observed = await inspectAdmission(remote.runtimePath, { task: task.id, expectedHost: task.executionHost, nonce: f.input.admissionNonce }, { backend });
        assert.equal(observed.admission, 'UNCERTAIN'); assert.equal(observed.phase, mode === 'lost-add' || mode === 'masked-after-add' ? 'STASHED' : 'QUEUED');
      }
    }
    await assert.rejects(f.admit(created.fingerprint, send), e => e.code === 'ALREADY_CLAIMED');
    const noAdd = ['remote-source-drift', 'masked-index', 'assume-unchanged'].includes(mode);
    assert.equal(adds, noAdd ? 0 : 1); assert.equal(enqueues, noAdd || ['lost-add', 'masked-after-add'].includes(mode) ? 0 : 1);
    assert.equal((await f.inspect()).remoteState, 'UNVERIFIED');
  }));
}
