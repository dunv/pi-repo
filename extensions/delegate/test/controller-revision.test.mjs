// Real temporary LOCAL journals/Git/fsync; fake callbacks unless explicitly using
// model-free host preparation. No installed transport/model/daemon/service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { controllerFixture, setupController } from './controller-fixture.mjs';
import { retained, candidateInput, dispatchInput, revisionReply, fixture } from './controller-revision-fixture.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';
import { createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerCollection, readControllerInitialResult } from '../controller-intent.mjs';
import { exportRemoteResult } from '../result-transfer.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { prepareRemoteRevision, inspectRemoteRevision } from '../remote-revision.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { digest } from '../core.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const candidatePath = f => join(f.controllerRoot, '.locks', `controller-revision-${f.input.task}.json`);
const fencePath = f => join(f.controllerRoot, '.locks', `controller-revision-prepare-${f.input.task}.json`);
const send = (f, req, callback = revisionReply, options = {}) => dispatchControllerRevisionPreparation(req, { ...f.options, ...options, send: callback });
async function captureOriginal(f) {
  const names = ['intent.json', 'source.json', 'intent-complete.json', 'prepare-send.json', 'prepare-reply.json', 'prepare-complete.json',
    'admit-send.json', 'admit-reply.json', 'admit-complete.json', 'collect-send.json', 'collect-result.json', 'collect-reply.json', 'collect-complete.json'];
  return new Map(await Promise.all(names.map(async name => [name, await readFile(join(f.directory, name))])));
}
async function unchanged(f, original) { for (const [name, bytes] of original) assert.deepEqual(await readFile(join(f.directory, name)), bytes); }

test('freezes one candidate against independently retained INITIAL result, original host/environment and distinct role IDs without changing predecessor', () => fixture(async f => {
  const original = await captureOriginal(f), input = f.revisionInput, created = await createControllerRevisionIntent(input, f.options);
  assert.equal(created.localIntent, 'READY'); assert.equal(created.remoteState, 'UNVERIFIED'); assert.equal(created.accepted, false);
  assert.equal(created.previousFingerprint, f.query.expectedResultFingerprint); assert.equal(created.preparationNonce, input.preparationNonce); assert.equal(created.admissionNonce, input.admissionNonce);
  const intent = JSON.parse(await readFile(join(f.directory, 'revision-intent.json'))), claim = JSON.parse(await readFile(candidatePath(f)));
  assert.equal(intent.fingerprint, created.revisionFingerprint); assert.equal(intent.previousNonce, f.input.admissionNonce); assert.deepEqual(intent.plan, input.plan);
  assert.equal(intent.configuration, undefined); assert.equal(intent.source, undefined); assert.equal(claim.revisionFingerprint, created.revisionFingerprint);
  for (const path of [`revision-attempt-${input.attempt}`, `nonce-${input.preparationNonce}`, `nonce-${input.admissionNonce}`]) assert.equal((await lstat(join(f.controllerRoot, '.locks', path))).size, 0);
  const seen = await f.inspect(); assert.equal(seen.firstRevision.localIntent, 'READY'); assert.equal(seen.firstRevision.preparationDispatch, 'NOT_CLAIMED'); assert.equal(seen.remoteState, 'UNVERIFIED');
  assert.equal(seen.firstRevision.admissionNonce, input.admissionNonce); assert.equal(seen.firstRevision.workerAdmitted, undefined);
  await unchanged(f, original);
  const previous = await readControllerInitialResult(f.query, f.options); assert.equal(previous.result.fingerprint, f.query.expectedResultFingerprint);
  await absent(fencePath(f));
}));

test('one fixed preparation callback binds exact candidate/plan/predecessor but sends no new source or admission nonce', () => fixture(async f => {
  const original = await captureOriginal(f), input = f.revisionInput, created = await createControllerRevisionIntent(input, f.options); let calls = 0;
  const ack = await send(f, dispatchInput(input, created), async frame => {
    calls++; const request = JSON.parse(frame.requestBytes); assert.equal(frame.operation, 'revision-prepare'); assert.equal(frame.requestHash, digest(frame.requestBytes));
    assert.deepEqual(request, { task: input.task, attempt: input.attempt, nonce: input.preparationNonce, expectedHost: input.expectedHost,
      expectedNonce: f.input.admissionNonce, expectedFingerprint: f.query.expectedResultFingerprint, plan: input.plan });
    assert.equal(request.admissionNonce, undefined); assert.equal(request.source, undefined); assert.equal(request.environment, undefined);
    assert.ok((await lstat(fencePath(f))).isFile()); assert.ok((await lstat(join(f.directory, 'revision-prepare-send.json'))).isFile());
    return revisionReply(frame);
  });
  assert.equal(ack.dispatch, 'ACKNOWLEDGED'); assert.equal(ack.nonce, input.preparationNonce); assert.equal(ack.admissionNonce, input.admissionNonce);
  assert.equal(ack.remoteState, 'UNVERIFIED'); assert.equal(ack.workerAdmitted, undefined); assert.equal(ack.admissionRequired, true);
  assert.equal((await f.inspect()).firstRevision.preparationDispatch, 'ACKNOWLEDGED'); await unchanged(f, original);
  await assert.rejects(send(f, dispatchInput(input, created), () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
}));

test('complete retained predecessor is required; incomplete collection is not repaired or reconstructed from reply', () => controllerFixture(async f => {
  const { query } = await retained(f, { createOnly: true });
  await assert.rejects(createControllerRevisionIntent(candidateInput({ ...query, expectedResultFingerprint: 'a'.repeat(64) }), f.options)); await absent(candidatePath(f));
}));

test('missing collection completion or wrong result hash refuses before candidate claim', async () => {
  for (const mode of ['marker', 'hash', 'result']) await fixture(async f => {
    const input = structuredClone(f.revisionInput);
    if (mode === 'marker') await rm(join(f.directory, 'collect-complete.json'));
    if (mode === 'hash') input.expectedResultFingerprint = '0'.repeat(64);
    if (mode === 'result') await writeFile(join(f.directory, 'collect-result.json'), '{}');
    await assert.rejects(createControllerRevisionIntent(input, f.options)); await absent(candidatePath(f));
  });
});

test('invalid role IDs, widened plans and missing hashes refuse before claiming', () => fixture(async f => {
  for (const patch of [{ attempt: f.input.task }, { attempt: f.input.preparationNonce }, { admissionNonce: f.input.admissionNonce },
    { preparationNonce: f.revisionInput.attempt }, { admissionNonce: f.revisionInput.preparationNonce }, { expectedFingerprint: undefined }, { expectedResultFingerprint: undefined },
    { expectedHost: { ...f.input.expectedHost, id: 'foreign' } }, { plan: { ...f.revisionInput.plan, environment: 'implementation-checked' } },
    { plan: { ...f.revisionInput.plan, checks: [] } }, { plan: { ...f.revisionInput.plan, model: 'x'.repeat(257) } },
    { plan: { ...f.revisionInput.plan, brief: '' } }, { plan: { ...f.revisionInput.plan, backend: 'claude' } }, { nonce: randomUUID() }]) {
    await assert.rejects(createControllerRevisionIntent({ ...f.revisionInput, ...patch }, f.options)); await absent(candidatePath(f));
  }
}));

test('exact explicit Claude route is retained, never silently rewritten to the original Pi backend/model', () => fixture(async f => {
  const input = { ...f.revisionInput, plan: { backend: 'claude', model: 'claude-sonnet-4-6', thinking: 'high', brief: 'Explicit selected revision route, no call yet.' } };
  const created = await createControllerRevisionIntent(input, f.options);
  await send(f, dispatchInput(input, created), frame => { assert.deepEqual(JSON.parse(frame.requestBytes).plan, input.plan); return revisionReply(frame); });
}));

test('creation cancellation leaves no candidate and caller mutation cannot change frozen IDs/plan', () => fixture(async f => {
  await assert.rejects(createControllerRevisionIntent(f.revisionInput, { ...f.options, guard: () => { throw new Error('cancel'); } }));
  await absent(candidatePath(f));
  const input = structuredClone(f.revisionInput), expected = structuredClone(input);
  const created = await createControllerRevisionIntent(input, { ...f.options, guard: () => { input.attempt = randomUUID(); input.plan.brief = 'do not use'; } });
  assert.equal(created.attempt, expected.attempt);
  await send(f, dispatchInput(expected, created), frame => { assert.deepEqual(JSON.parse(frame.requestBytes).plan, expected.plan); return revisionReply(frame); });
}));

test('source-review revisions cannot widen the original no-check environment through a revision plan', () => controllerFixture(async f => {
  f.input.plan.environment = 'source-review'; const { query } = await retained(f), input = candidateInput(query);
  const created = await createControllerRevisionIntent(input, f.options);
  const original = JSON.parse(await readFile(join(f.directory, 'intent.json'))); assert.equal(original.plan.environment, 'source-review');
  await send(f, dispatchInput(input, created), frame => { assert.equal(JSON.parse(frame.requestBytes).plan.environment, undefined); return revisionReply(frame); });
}));

test('rogue out-of-order preparation files, unsafe payloads and corrupt permanent claims are never unclaimed state', async () => {
  for (const mode of ['rogue', 'candidate', 'intent', 'extra']) await fixture(async f => {
    if (mode === 'rogue') await writeFile(join(f.directory, 'revision-prepare-reply.json'), '{}', { mode: 0o600 });
    else {
      await createControllerRevisionIntent(f.revisionInput, f.options);
      if (mode === 'candidate') await writeFile(candidatePath(f), 'null');
      if (mode === 'intent') await writeFile(join(f.directory, 'revision-intent.json'), '{}');
      if (mode === 'extra') await writeFile(join(f.directory, 'revision-extra.json'), '{}', { mode: 0o600 });
    }
    await assert.rejects(f.inspect());
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.query), f.options));
    await absent(fencePath(f));
  });
});

test('concurrent candidate creation creates exactly one immutable candidate and no second candidate after success', () => fixture(async f => {
  const results = await Promise.allSettled([createControllerRevisionIntent(f.revisionInput, f.options), createControllerRevisionIntent(candidateInput(f.query), f.options)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(createControllerRevisionIntent(candidateInput(f.query), f.options), e => e.code === 'ALREADY_CLAIMED');
}));

test('nonce/attempt collisions burn candidate without permission to reconstruct or choose replacement IDs', async () => {
  for (const mode of ['attempt', 'preparation', 'admission']) await fixture(async f => {
    const input = f.revisionInput, name = mode === 'attempt' ? `revision-attempt-${input.attempt}` : `nonce-${mode === 'preparation' ? input.preparationNonce : input.admissionNonce}`;
    await writeFile(join(f.controllerRoot, '.locks', name), '', { mode: 0o600 });
    await assert.rejects(createControllerRevisionIntent(input, f.options), e => e.code === 'LOCAL_REVISION_UNKNOWN');
    assert.equal((await f.inspect()).firstRevision.localIntent, 'INCOMPLETE');
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.query), f.options), e => e.code === 'ALREADY_CLAIMED');
    await absent(join(f.directory, 'revision-intent-complete.json')); await absent(fencePath(f));
  });
});

test('candidate marker loss never authorizes repair or dispatch; whole bundle loss retains only independent candidate identity', async () => {
  for (const mode of ['marker', 'bundle']) await fixture(async f => {
    const created = await createControllerRevisionIntent(f.revisionInput, f.options);
    if (mode === 'marker') await rm(join(f.directory, 'revision-intent-complete.json')); else await rm(f.directory, { recursive: true });
    const seen = await f.inspect(); assert.equal(seen.firstRevision.attempt, f.revisionInput.attempt); assert.equal(seen.firstRevision.localIntent, 'INCOMPLETE');
    let calls = 0; await assert.rejects(send(f, dispatchInput(f.revisionInput, created), () => { calls++; })); assert.equal(calls, 0); await absent(fencePath(f));
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.query), f.options), e => e.code === 'ALREADY_CLAIMED');
  });
});

test('lost preparation reply and missing completion remain uncertain forever, including after whole bundle loss', async () => {
  for (const mode of ['lost', 'marker', 'bundle']) await fixture(async f => {
    const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created); let calls = 0;
    if (mode === 'marker') {
      await send(f, req, frame => { calls++; return revisionReply(frame); }); await rm(join(f.directory, 'revision-prepare-complete.json'));
    } else {
      await assert.rejects(send(f, req, () => { calls++; throw new Error('PRIVATE_LOST_PREPARATION_REPLY'); }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
      if (mode === 'bundle') await rm(f.directory, { recursive: true });
    }
    assert.equal((await f.inspect()).firstRevision.preparationDispatch, mode === 'marker' ? 'REPLY_RECORDED' : mode === 'bundle' ? 'CLAIM_RECORDED' : 'SEND_RECORDED');
    await assert.rejects(send(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.query), f.options), e => e.code === 'ALREADY_CLAIMED');
  });
});

test('wrong attempt/intent/result/host and cancellation refuse before send claim', () => fixture(async f => {
  const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created); let calls = 0;
  for (const patch of [{ attempt: randomUUID() }, { expectedRevisionFingerprint: undefined }, { expectedRevisionFingerprint: '0'.repeat(64) },
    { expectedFingerprint: '0'.repeat(64) }, { expectedResultFingerprint: '0'.repeat(64) }, { expectedHost: { ...f.input.expectedHost, id: 'foreign' } }, { nonce: f.revisionInput.preparationNonce }]) {
    await assert.rejects(send(f, { ...req, ...patch }, () => { calls++; }));
  }
  await assert.rejects(send(f, req, () => { calls++; }, { guard: () => { throw new Error('cancel'); } }));
  assert.equal(calls, 0); await absent(fencePath(f));
}));

for (const mode of ['hash', 'host', 'attempt', 'job-nonce', 'previous', 'accepted', 'worker', 'admission', 'phase']) {
  test(`invalid revision preparation ${mode} cannot acknowledge or enable resend`, () => fixture(async f => {
    const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created); let calls = 0;
    await assert.rejects(send(f, req, frame => {
      calls++; const response = revisionReply(frame), r = response.result;
      if (mode === 'hash') response.requestHash = '0'.repeat(64);
      if (mode === 'host') r.executionHost.id = 'foreign';
      if (mode === 'attempt') r.attempt = randomUUID();
      if (mode === 'job-nonce') r.nonce = f.revisionInput.admissionNonce;
      if (mode === 'previous') r.previousNonce = f.input.preparationNonce;
      if (mode === 'accepted') r.accepted = true;
      if (mode === 'worker') r.workerAdmitted = true;
      if (mode === 'admission') r.admissionRequired = false;
      if (mode === 'phase') r.phase = 'EXITED';
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    assert.equal((await f.inspect()).firstRevision.preparationDispatch, 'SEND_RECORDED');
    await assert.rejects(send(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
    await absent(join(f.directory, 'revision-prepare-complete.json'));
  }));
}

test('predecessor/candidate drift during callback never overwrites sealed initial records or acknowledges the send', async () => {
  for (const mode of ['result', 'intent', 'candidate']) await fixture(async f => {
    const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created);
    await assert.rejects(send(f, req, async frame => {
      if (mode === 'result') await writeFile(join(f.directory, 'collect-result.json'), '{}');
      if (mode === 'intent') await writeFile(join(f.directory, 'revision-intent.json'), '{}');
      if (mode === 'candidate') { const path = candidatePath(f), value = JSON.parse(await readFile(path)); value.recordedAt = new Date(0).toISOString(); await writeFile(path, JSON.stringify(value)); }
      return revisionReply(frame);
    }), e => e.code === 'DISPATCH_UNKNOWN');
    await assert.rejects(send(f, req), e => e.code === 'ALREADY_CLAIMED'); await absent(join(f.directory, 'revision-prepare-complete.json'));
  });
});

test('origin edits do not replace predecessor, but origin identity replacement blocks before dispatch', () => fixture(async f => {
  await writeFile(join(f.repo, 'source.txt'), 'new independent local work');
  const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created);
  await rename(f.repo, f.repo + '-original'); await mkdir(f.repo);
  await assert.rejects(send(f, req)); await absent(fencePath(f));
}));

test('dispatch captures IDs and trusted callback before asynchronous work', () => fixture(async f => {
  const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created), options = { ...f.options }; let calls = 0;
  options.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).attempt, f.revisionInput.attempt); return revisionReply(frame); };
  options.guard = () => { req.attempt = randomUUID(); options.send = () => assert.fail('wrong callback'); };
  const ack = await dispatchControllerRevisionPreparation(req, options); assert.equal(ack.attempt, f.revisionInput.attempt); assert.equal(calls, 1);
}));

test('parallel dispatch invokes once; captured input/plan/callback cannot be retargeted', () => fixture(async f => {
  const input = structuredClone(f.revisionInput), created = await createControllerRevisionIntent(input, f.options), req = dispatchInput(input, created);
  input.plan.brief = 'mutated after creation'; let calls = 0;
  const callback = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).plan.brief, f.revisionInput.plan.brief); return revisionReply(frame); };
  const results = await Promise.allSettled([send(f, req, callback), send(f, req, callback)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
}));

for (const mode of ['confirmed', 'lost-reply', 'stale-source']) {
  test(`actual model-free host revision preparation: ${mode}, same workspace/runtime and no extra queue action`, () => resultFixture(async remote => {
  const f = await setupController({ ...remote, repo: remote.repo, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } });
  f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
  const created = await f.create(), query = { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint };
  await f.send(created.fingerprint, async frame => ({ requestHash: frame.requestHash,
    result: await prepareRemoteSource(remote.runtimePath, JSON.parse(frame.requestBytes), { namespace: remote.task.namespace }) }));
  let task = await loadWorkspace(remote.runtime, f.input.task), adds = 0, enqueues = 0;
  const rows = [], backend = { config: { namespace: task.namespace, home: remote.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => rows,
    add: async (_argv, _cwd, label) => { adds++; rows.push({ id: 91, created: new Date().toISOString(), phase: 'STASHED', references: [task.id], label }); return 91; },
    enqueue: async () => { enqueues++; rows[0].phase = 'QUEUED'; } };
  await f.admit(created.fingerprint, async frame => ({ requestHash: frame.requestHash, result: await admitPreparedTask(remote.runtimePath, JSON.parse(frame.requestBytes), { backend }) }));
  task = await loadWorkspace(remote.runtime, task.id); rows[0].phase = 'EXITED'; rows[0].exitCode = 0;
  await writeFile(join(task.worktree, 'first-result'), 'content from initial worker');
  const observe = async () => ({ namespace: task.namespace, tasks: rows });
  const ack = await dispatchControllerCollection(query, { ...f.options, send: async frame => ({ requestHash: frame.requestHash,
    result: await exportRemoteResult(remote.runtimePath, JSON.parse(frame.requestBytes), { observe }) }) });
  const input = candidateInput({ ...query, expectedResultFingerprint: ack.resultFingerprint }), candidate = await createControllerRevisionIntent(input, f.options);
  const originalTask = await readFile(join(task.directory, 'task.json')), identity = await lstat(task.worktree), req = dispatchInput(input, candidate);
  if (mode === 'stale-source') await writeFile(join(task.worktree, 'late-source'), 'changed after independent initial result was retained');
  const callback = async frame => {
    const result = await prepareRemoteRevision(remote.runtimePath, JSON.parse(frame.requestBytes), { observe });
    if (mode === 'lost-reply') throw new Error('host prepared but authenticated reply lost');
    return { requestHash: frame.requestHash, result };
  };
  if (mode === 'confirmed') await send(f, req, callback);
  else await assert.rejects(send(f, req, callback), e => e.code === 'DISPATCH_UNKNOWN');
  assert.deepEqual(await readFile(join(task.directory, 'task.json')), originalTask); assert.equal((await lstat(task.worktree)).ino, identity.ino);
  assert.equal(await readFile(join(task.worktree, 'first-result'), 'utf8'), 'content from initial worker');
  if (mode === 'stale-source') await assert.rejects(inspectRemoteRevision(remote.runtimePath, { task: task.id, expectedHost: task.executionHost }));
  else {
    const seen = await inspectRemoteRevision(remote.runtimePath, { task: task.id, expectedHost: task.executionHost });
    assert.equal(seen.revisionPreparation, 'PREPARED'); assert.equal(seen.nonce, input.preparationNonce); assert.equal(seen.workerAdmitted, false);
  }
  assert.equal((await f.inspect()).firstRevision.preparationDispatch, mode === 'confirmed' ? 'ACKNOWLEDGED' : 'SEND_RECORDED');
  assert.equal(adds, 1); assert.equal(enqueues, 1); // INITIAL only; revision was not admitted
  await assert.rejects(send(f, req), e => e.code === 'ALREADY_CLAIMED');
}, { revisionPreparation: true, revisionAdmission: true }));
}
