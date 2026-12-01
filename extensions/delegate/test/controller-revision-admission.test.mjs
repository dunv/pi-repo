// Temporary LOCAL journals/Git/fsync plus fake callbacks/queues. No live SSH,
// daemon, model, credentials, systemd or installed runtime is involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fixture, candidateInput, dispatchInput, revisionReply, revisionAdmissionReply } from './controller-revision-fixture.mjs';
import { setupController } from './controller-fixture.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';
import { createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission, dispatchControllerCollection } from '../controller-intent.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision, inspectRemoteRevisionAdmission } from '../remote-revision-admission.mjs';
import { exportRemoteResult } from '../result-transfer.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { digest } from '../core.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const fencePath = f => join(f.controllerRoot, '.locks', `controller-revision-admit-${f.input.task}.json`);
const admit = (f, req, callback = revisionAdmissionReply, options = {}) => dispatchControllerRevisionAdmission(req, { ...f.options, ...options, send: callback });
async function prepared(f) {
  const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created);
  await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply }); return { created, req };
}
async function original(f) {
  const names = ['intent.json', 'source.json', 'intent-complete.json', 'prepare-send.json', 'prepare-reply.json', 'prepare-complete.json',
    'admit-send.json', 'admit-reply.json', 'admit-complete.json', 'collect-send.json', 'collect-result.json', 'collect-reply.json', 'collect-complete.json',
    'revision-intent.json', 'revision-intent-complete.json', 'revision-prepare-send.json', 'revision-prepare-reply.json', 'revision-prepare-complete.json'];
  return new Map(await Promise.all(names.map(async name => [name, await readFile(join(f.directory, name))])));
}

test('requires complete preparation and sends the preallocated JOB nonce in one separate fixed admission request; all original bindings stay unchanged', () => fixture(async f => {
  const { req } = await prepared(f), before = await original(f); let calls = 0;
  const ack = await admit(f, req, async frame => {
    calls++; assert.equal(frame.operation, 'revision-admit'); assert.equal(frame.requestHash, digest(frame.requestBytes));
    assert.deepEqual(JSON.parse(frame.requestBytes), { task: f.input.task, attempt: f.revisionInput.attempt, nonce: f.revisionInput.admissionNonce,
      expectedHost: f.input.expectedHost, expectedPreparationNonce: f.revisionInput.preparationNonce, expectedFingerprint: f.query.expectedResultFingerprint });
    const fence = JSON.parse(await readFile(fencePath(f))); assert.match(fence.prerequisiteHash, /^[a-f0-9]{64}$/);
    assert.ok((await lstat(join(f.directory, 'revision-admit-send.json'))).isFile()); return revisionAdmissionReply(frame);
  });
  assert.equal(ack.operation, 'revision-admit'); assert.equal(ack.nonce, f.revisionInput.admissionNonce); assert.equal(ack.dispatch, 'ACKNOWLEDGED');
  assert.equal(ack.remoteState, 'UNVERIFIED'); assert.equal(ack.accepted, false); assert.equal(ack.reviewRequired, true); assert.equal(ack.phase, undefined); assert.equal(ack.workerAdmitted, undefined);
  for (const [name, bytes] of before) assert.deepEqual(await readFile(join(f.directory, name)), bytes);
  const seen = await f.inspect(); assert.equal(seen.firstRevision.admissionDispatch, 'ACKNOWLEDGED'); assert.equal(seen.firstRevision.preparationDispatch, 'ACKNOWLEDGED');
  assert.equal(seen.firstRevision.phase, undefined); assert.equal(seen.remoteState, 'UNVERIFIED');
  await assert.rejects(admit(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
}));

test('candidate reservation, lost preparation reply and missing preparation marker cannot authorize admission', async () => {
  for (const mode of ['unprepared', 'lost-reply', 'missing-marker']) await fixture(async f => {
    const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created); let calls = 0;
    if (mode === 'lost-reply') await assert.rejects(dispatchControllerRevisionPreparation(req, { ...f.options, send: () => { throw new Error('lost'); } }));
    if (mode === 'missing-marker') {
      await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply }); await rm(join(f.directory, 'revision-prepare-complete.json'));
    }
    await assert.rejects(admit(f, req, () => { calls++; })); assert.equal(calls, 0); await absent(fencePath(f));
    assert.equal((await f.inspect()).firstRevision.admissionDispatch, 'NOT_CLAIMED');
  });
});

test('lost admission reply consumes the operation forever; scratch loss does not reconstruct the queue or admission records', async () => {
  for (const mode of ['lost', 'bundle', 'reply']) await fixture(async f => {
    const { req } = await prepared(f); let calls = 0;
    if (mode === 'reply') {
      await admit(f, req, frame => { calls++; return revisionAdmissionReply(frame); }); await rm(join(f.directory, 'revision-admit-complete.json'));
    } else {
      await assert.rejects(admit(f, req, () => { calls++; throw new Error('PRIVATE_LOST_ADMISSION_REPLY'); }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
      if (mode === 'bundle') await rm(f.directory, { recursive: true });
    }
    const seen = await f.inspect(); assert.equal(seen.firstRevision.admissionDispatch, mode === 'reply' ? 'REPLY_RECORDED' : mode === 'bundle' ? 'CLAIM_RECORDED' : 'SEND_RECORDED');
    assert.equal(seen.firstRevision.admissionNonce, f.revisionInput.admissionNonce); assert.equal(seen.remoteState, 'UNVERIFIED');
    await assert.rejects(admit(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
    await assert.rejects(dispatchControllerRevisionPreparation(req, { ...f.options, send: () => { calls++; } }), e => e.code === 'ALREADY_CLAIMED');
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.query), f.options), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  });
});

for (const phase of ['QUEUED', 'RUNNING', 'PAUSED', 'EXITED']) {
  test(`historical revision admission ${phase} is not a current worker/provider completion claim`, () => fixture(async f => {
    const { req } = await prepared(f), ack = await admit(f, req, frame => revisionAdmissionReply(frame, phase));
    assert.equal(ack.dispatch, 'ACKNOWLEDGED'); assert.equal(ack.phase, undefined); assert.equal(ack.exitCode, undefined); assert.equal(ack.remoteState, 'UNVERIFIED');
    assert.equal((await f.inspect()).firstRevision.admissionDispatch, 'ACKNOWLEDGED'); assert.equal(ack.accepted, false);
  }));
}

for (const mode of ['hash', 'task', 'host', 'attempt', 'initial-nonce', 'preparation-nonce', 'accepted', 'review', 'exit', 'id', 'UNCERTAIN', 'UNKNOWN', 'KILLED', 'STASHED', 'LOCKED']) {
  test(`invalid revision admission ${mode} cannot acknowledge or authorize another callback`, () => fixture(async f => {
    const { req } = await prepared(f); let calls = 0;
    await assert.rejects(admit(f, req, frame => {
      calls++; const response = revisionAdmissionReply(frame), r = response.result;
      if (mode === 'hash') response.requestHash = '0'.repeat(64);
      if (mode === 'task') r.task = randomUUID();
      if (mode === 'host') r.executionHost.id = 'foreign';
      if (mode === 'attempt') r.attempt = null;
      if (mode === 'initial-nonce') r.nonce = f.input.admissionNonce;
      if (mode === 'preparation-nonce') r.nonce = f.revisionInput.preparationNonce;
      if (mode === 'accepted') r.accepted = true;
      if (mode === 'review') r.reviewRequired = false;
      if (mode === 'exit') r.exitCode = 0;
      if (mode === 'id') r.id = -1;
      if (mode === 'UNCERTAIN') r.admission = 'UNCERTAIN';
      if (['UNKNOWN', 'KILLED', 'STASHED', 'LOCKED'].includes(mode)) r.phase = mode;
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    assert.equal((await f.inspect()).firstRevision.admissionDispatch, 'SEND_RECORDED'); await absent(join(f.directory, 'revision-admit-complete.json'));
    await assert.rejects(admit(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  }));
}

test('missing/wrong independent fingerprints, attempt/host, overrides and cancellation refuse before admission claim', () => fixture(async f => {
  const { req } = await prepared(f); let calls = 0;
  for (const patch of [{ expectedFingerprint: undefined }, { expectedRevisionFingerprint: undefined }, { expectedResultFingerprint: undefined },
    { expectedFingerprint: '0'.repeat(64) }, { expectedRevisionFingerprint: '0'.repeat(64) }, { expectedResultFingerprint: '0'.repeat(64) },
    { attempt: randomUUID() }, { expectedHost: { ...req.expectedHost, id: 'foreign' } }, { nonce: f.revisionInput.admissionNonce }, { plan: f.revisionInput.plan }]) {
    await assert.rejects(admit(f, { ...req, ...patch }, () => { calls++; }));
  }
  await assert.rejects(admit(f, req, () => { calls++; }, { guard: () => { throw new Error('cancel'); } }));
  assert.equal(calls, 0); await absent(fencePath(f));
}));

test('concurrent revision admission invokes once; input/callback/endpoint are captured before asynchronous work', () => fixture(async f => {
  const { req } = await prepared(f), input = structuredClone(req), options = { ...f.options }; let calls = 0;
  options.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).nonce, f.revisionInput.admissionNonce); assert.equal(frame.transport.target, 'fixture-execution'); return revisionAdmissionReply(frame); };
  options.guard = () => { input.attempt = randomUUID(); options.send = () => assert.fail('wrong callback'); };
  const results = await Promise.allSettled([dispatchControllerRevisionAdmission(input, options), admit(f, req, frame => { calls++; return revisionAdmissionReply(frame); })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
}));

test('admission captures caller IDs and callback even when the pre-claim guard mutates the caller objects', () => fixture(async f => {
  const { req } = await prepared(f), input = structuredClone(req), options = { ...f.options }; let calls = 0;
  options.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).attempt, f.revisionInput.attempt); return revisionAdmissionReply(frame); };
  options.guard = () => { input.attempt = randomUUID(); input.expectedHost.id = 'foreign'; options.send = () => assert.fail('wrong callback'); };
  const ack = await dispatchControllerRevisionAdmission(input, options); assert.equal(ack.attempt, f.revisionInput.attempt); assert.equal(calls, 1);
}));

test('orphan admission metadata without ANY candidate prevents candidate creation rather than being ignored', () => fixture(async f => {
  await writeFile(join(f.directory, 'revision-admit-send.json'), '{}', { mode: 0o600 });
  await assert.rejects(createControllerRevisionIntent(f.revisionInput, f.options));
  await absent(join(f.controllerRoot, '.locks', `controller-revision-${f.input.task}.json`)); await assert.rejects(f.inspect());
}));

test('preparation/predecessor/candidate drift during callback cannot acknowledge or resend', async () => {
  for (const mode of ['prepare', 'result', 'candidate']) await fixture(async f => {
    const { req } = await prepared(f);
    await assert.rejects(admit(f, req, async frame => {
      const path = mode === 'prepare' ? join(f.directory, 'revision-prepare-complete.json') : mode === 'result' ? join(f.directory, 'collect-result.json')
        : join(f.controllerRoot, '.locks', `controller-revision-${f.input.task}.json`);
      if (mode === 'result') await writeFile(path, '{}');
      else { const value = JSON.parse(await readFile(path)); value.recordedAt = new Date(0).toISOString(); await writeFile(path, JSON.stringify(value)); }
      return revisionAdmissionReply(frame);
    }), e => e.code === 'DISPATCH_UNKNOWN');
    await assert.rejects(admit(f, req), e => e.code === 'ALREADY_CLAIMED'); await absent(join(f.directory, 'revision-admit-complete.json'));
  });
});

test('out-of-order admission files or corrupt permanent admission claim refuse rather than becoming not-claimed state', async () => {
  for (const mode of ['rogue', 'fence']) await fixture(async f => {
    const { req } = await prepared(f);
    if (mode === 'rogue') await writeFile(join(f.directory, 'revision-admit-reply.json'), '{}', { mode: 0o600 });
    else await writeFile(fencePath(f), 'null', { mode: 0o600 });
    await assert.rejects(f.inspect()); await assert.rejects(admit(f, req));
  });
});

test('admission fence still blocks preparation when preparation fence is lost; no missing marker is repaired', () => fixture(async f => {
  const { req } = await prepared(f); await admit(f, req);
  await rm(join(f.controllerRoot, '.locks', `controller-revision-prepare-${f.input.task}.json`));
  await assert.rejects(dispatchControllerRevisionPreparation(req, { ...f.options, send: () => assert.fail('must not reprepare') }), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(f.inspect());
}));

for (const mode of ['confirmed', 'lost-add', 'lost-enqueue', 'source-drift', 'masked-index', 'masked-after-add']) {
  test(`actual model-free revision admission: ${mode}, independent host guards and no duplicate add/enqueue`, () => resultFixture(async remote => {
    const f = await setupController({ ...remote, repo: remote.repo, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } });
    f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
    const created = await f.create(), query = { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint };
    await f.send(created.fingerprint, async frame => ({ requestHash: frame.requestHash,
      result: await prepareRemoteSource(remote.runtimePath, JSON.parse(frame.requestBytes), { namespace: remote.task.namespace }) }));
    let task = await loadWorkspace(remote.runtime, f.input.task), adds = 0, enqueues = 0;
    const maskSource = async () => {
      execFileSync(remote.runtime.git, ['-C', task.worktree, 'update-index', '--skip-worktree', 'source.txt']);
      await writeFile(join(task.worktree, 'source.txt'), 'hidden current source drift');
    };
    const rows = [], backend = { config: { namespace: task.namespace, home: remote.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => rows,
      add: async (_argv, _cwd, label) => {
        adds++; const id = 90 + adds; rows.push({ id, created: new Date().toISOString(), phase: 'STASHED', references: [task.id], label });
        if (adds === 2 && mode === 'masked-after-add') await maskSource();
        if (adds === 2 && mode === 'lost-add') throw new Error('lost add reply'); return id;
      },
      enqueue: async id => { enqueues++; rows.find(row => row.id === id).phase = 'QUEUED'; if (enqueues === 2 && mode === 'lost-enqueue') throw new Error('lost enqueue reply'); } };
    await f.admit(created.fingerprint, async frame => ({ requestHash: frame.requestHash, result: await admitPreparedTask(remote.runtimePath, JSON.parse(frame.requestBytes), { backend }) }));
    task = await loadWorkspace(remote.runtime, task.id); rows[0].phase = 'EXITED'; rows[0].exitCode = 0;
    await writeFile(join(task.worktree, 'first-result'), 'content from initial worker');
    const observe = async () => ({ namespace: task.namespace, tasks: rows });
    const ack = await dispatchControllerCollection(query, { ...f.options, send: async frame => ({ requestHash: frame.requestHash,
      result: await exportRemoteResult(remote.runtimePath, JSON.parse(frame.requestBytes), { observe }) }) });
    const input = candidateInput({ ...query, expectedResultFingerprint: ack.resultFingerprint }), candidate = await createControllerRevisionIntent(input, f.options), req = dispatchInput(input, candidate);
    const originalTask = await readFile(join(task.directory, 'task.json')), identity = await lstat(task.worktree);
    await dispatchControllerRevisionPreparation(req, { ...f.options, send: async frame => ({ requestHash: frame.requestHash,
      result: await prepareRemoteRevision(remote.runtimePath, JSON.parse(frame.requestBytes), { observe }) }) });
    if (mode === 'source-drift') await writeFile(join(task.worktree, 'late-source'), 'changed after preparation');
    if (mode === 'masked-index') await maskSource();
    let calls = 0;
    const callback = async frame => { calls++; return { requestHash: frame.requestHash, result: await admitRemoteRevision(remote.runtimePath, JSON.parse(frame.requestBytes), { backend }) }; };
    if (mode === 'confirmed') await admit(f, req, callback);
    else await assert.rejects(admit(f, req, callback), e => e.code === 'DISPATCH_UNKNOWN');
    assert.deepEqual(await readFile(join(task.directory, 'task.json')), originalTask); assert.equal((await lstat(task.worktree)).ino, identity.ino);
    assert.equal((await f.inspect()).firstRevision.admissionDispatch, mode === 'confirmed' ? 'ACKNOWLEDGED' : 'SEND_RECORDED');
    if (['confirmed', 'lost-add', 'lost-enqueue', 'masked-after-add'].includes(mode)) {
      const status = await inspectRemoteRevisionAdmission(remote.runtimePath, { task: task.id, attempt: input.attempt, expectedHost: task.executionHost, nonce: input.admissionNonce }, { backend });
      assert.equal(status.admission, mode === 'confirmed' ? 'CONFIRMED' : 'UNCERTAIN');
      assert.equal(status.phase, ['lost-add', 'masked-after-add'].includes(mode) ? 'STASHED' : 'QUEUED');
    }
    const noAdd = ['source-drift', 'masked-index'].includes(mode);
    assert.equal(adds, noAdd ? 1 : 2); assert.equal(enqueues, noAdd || ['lost-add', 'masked-after-add'].includes(mode) ? 1 : 2);
    await assert.rejects(admit(f, req, callback), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
    await assert.rejects(dispatchControllerRevisionPreparation(req, { ...f.options, send: () => assert.fail('must not reprepare') }), e => e.code === 'ALREADY_CLAIMED');
  }, { revisionPreparation: true, revisionAdmission: true }));
}
