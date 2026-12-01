// Temporary journals/Git/fsync and fake callbacks/queues only. Actual host APIs
// below never invoke a live SSH endpoint/model/daemon/systemd/check process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat, mkdir, rename, symlink, link, open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture, candidateInput, dispatchInput, revisionReply, revisionAdmissionReply } from './controller-revision-fixture.mjs';
import { setupController } from './controller-fixture.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';
import { createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission, dispatchControllerRevisionCollection,
  readControllerRevisionResult, materializeControllerRevisionReview, readControllerInitialResult, materializeControllerInitialReview, dispatchControllerCollection } from '../controller-intent.mjs';
import { sealRemoteResult, exportRemoteResult, RESULT_LIMITS, reviewMirrorName } from '../result-transfer.mjs';
import { exportRemoteRevisionResult } from '../remote-revision-result.mjs';
import { exportSourceSnapshot } from '../source-transfer.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision } from '../remote-revision-admission.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { digest } from '../core.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const fence = (f, stage = 'collect') => join(f.controllerRoot, '.locks', `controller-revision-${stage}-${f.input.task}.json`);
async function admitted(f, mode = 'complete') {
  const created = await createControllerRevisionIntent(f.revisionInput, f.options), req = dispatchInput(f.revisionInput, created);
  await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply });
  if (mode === 'uncertain') await assert.rejects(dispatchControllerRevisionAdmission(req, { ...f.options, send: () => { throw new Error('lost admission reply'); } }));
  else if (mode !== 'missing') await dispatchControllerRevisionAdmission(req, { ...f.options, send: revisionAdmissionReply });
  return req;
}
const collect = (f, req, send, options = {}) => dispatchControllerRevisionCollection(req, { ...f.options, ...options, send });
async function resultReply(f, frame) {
  const previous = JSON.parse(await readFile(join(f.directory, 'collect-result.json'))), input = f.revisionInput;
  const binding = { ...previous.binding, attempt: input.attempt, nonce: input.admissionNonce,
    revision: { preparationNonce: input.preparationNonce, previousNonce: f.input.admissionNonce, previousFingerprint: previous.fingerprint } };
  return { requestHash: frame.requestHash, result: sealRemoteResult(binding, 'b'.repeat(64), previous.source,
    { task: binding.task, attempt: binding.attempt, nonce: binding.nonce, phase: 'EXITED', id: 44, exitCode: 0 }, [null, null, null]) };
}
async function retained(f) {
  const req = await admitted(f), ack = await collect(f, req, frame => resultReply(f, frame));
  return { req, ack, query: { ...req, expectedRevisionResultFingerprint: ack.resultFingerprint } };
}
async function original(f) {
  const names = ['intent.json', 'source.json', 'intent-complete.json', 'prepare-complete.json', 'admit-complete.json', 'collect-send.json', 'collect-result.json',
    'collect-reply.json', 'collect-complete.json', 'revision-intent.json', 'revision-intent-complete.json', 'revision-prepare-send.json', 'revision-prepare-reply.json',
    'revision-prepare-complete.json', 'revision-admit-send.json', 'revision-admit-reply.json', 'revision-admit-complete.json'];
  return new Map(await Promise.all(names.map(async name => [name, await readFile(join(f.directory, name))])));
}

test('current collection is independently bound to initial origin/predecessor and exact revision JOB; all initial/candidate/admission bytes remain unchanged', () => fixture(async f => {
  const req = await admitted(f), before = await original(f); let calls = 0;
  const ack = await collect(f, req, async frame => {
    calls++; assert.equal(frame.operation, 'revision-collect'); assert.equal(frame.requestHash, digest(frame.requestBytes));
    assert.deepEqual(JSON.parse(frame.requestBytes), { task: f.input.task, attempt: f.revisionInput.attempt, expectedHost: f.input.expectedHost, expectedNonce: f.revisionInput.admissionNonce });
    assert.ok((await lstat(fence(f))).isFile()); assert.ok((await lstat(join(f.directory, 'revision-collect-send.json'))).isFile());
    return resultReply(f, frame);
  });
  assert.equal(ack.dispatch, 'ACKNOWLEDGED'); assert.equal(ack.accepted, false); assert.equal(ack.remoteState, 'UNVERIFIED'); assert.equal(ack.phase, undefined);
  for (const [name, bytes] of before) assert.deepEqual(await readFile(join(f.directory, name)), bytes);
  const query = { ...req, expectedRevisionResultFingerprint: ack.resultFingerprint }, saved = await readControllerRevisionResult(query, f.options);
  assert.equal(saved.result.version, 2); assert.equal(saved.binding.nonce, f.revisionInput.admissionNonce); assert.equal(saved.previous.fingerprint, f.query.expectedResultFingerprint);
  assert.equal(saved.originIdentity.path, f.repo); assert.equal(saved.remoteState, 'UNVERIFIED');
  assert.deepEqual(Buffer.from(JSON.stringify(saved.result) + '\n'), await readFile(join(f.directory, 'revision-collect-result.json')));
  assert.equal((await readControllerInitialResult(f.query, f.options)).result.version, 1);
  assert.equal((await f.inspect()).initialResultFingerprint, f.query.expectedResultFingerprint);
  assert.equal((await f.inspect()).firstRevision.resultFingerprint, ack.resultFingerprint);
  assert.equal((await f.inspect()).firstRevision.collectionDispatch, 'ACKNOWLEDGED'); assert.equal((await f.inspect()).firstRevision.reviewHandoff, 'NOT_CLAIMED');
  await assert.rejects(collect(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1); await absent(fence(f, 'review'));
}));

test('missing, uncertain or incomplete revision admission refuses before collection claim', async () => {
  for (const mode of ['missing', 'uncertain', 'marker']) await fixture(async f => {
    const req = await admitted(f, mode === 'marker' ? 'complete' : mode); let calls = 0;
    if (mode === 'marker') await rm(join(f.directory, 'revision-admit-complete.json'));
    await assert.rejects(collect(f, req, () => { calls++; })); assert.equal(calls, 0); await absent(fence(f));
    assert.equal((await f.inspect()).firstRevision.collectionDispatch, 'NOT_CLAIMED');
  });
});

test('lost current collection reply or whole bundle loss retains permanent uncertainty, never replays or reconstructs predecessor', async () => {
  for (const mode of ['lost', 'bundle']) await fixture(async f => {
    const req = await admitted(f); let calls = 0;
    await assert.rejects(collect(f, req, () => { calls++; throw new Error('PRIVATE_LOST_RESULT_REPLY'); }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
    if (mode === 'bundle') await rm(f.directory, { recursive: true });
    assert.equal((await f.inspect()).firstRevision.collectionDispatch, mode === 'bundle' ? 'CLAIM_RECORDED' : 'SEND_RECORDED');
    await assert.rejects(collect(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
    await absent(join(f.directory, 'revision-collect-complete.json'));
  });
});

test('result/reply without completion marker remains incomplete and cannot be read, reviewed or recollected', async () => {
  for (const mode of ['reply', 'result']) await fixture(async f => {
    const { req, query } = await retained(f); await rm(join(f.directory, 'revision-collect-complete.json'));
    if (mode === 'result') await rm(join(f.directory, 'revision-collect-reply.json'));
    assert.equal((await f.inspect()).firstRevision.collectionDispatch, mode === 'reply' ? 'REPLY_RECORDED' : 'RESULT_RECORDED');
    await assert.rejects(readControllerRevisionResult(query, f.options)); await assert.rejects(materializeControllerRevisionReview(query, f.options)); await absent(fence(f, 'review'));
    await assert.rejects(collect(f, req, () => assert.fail('must not resend')), e => e.code === 'ALREADY_CLAIMED');
  });
});

for (const mode of ['hash', 'initial', 'attempt', 'nonce', 'preparation', 'previous-nonce', 'previous-hash', 'host', 'source', 'fingerprint', 'accepted', 'RUNNING', 'exit']) {
  test(`invalid current result ${mode} cannot be retained or retried`, () => fixture(async f => {
    const req = await admitted(f); let calls = 0;
    await assert.rejects(collect(f, req, async frame => {
      calls++; const response = await resultReply(f, frame), r = response.result;
      if (mode === 'hash') response.requestHash = '0'.repeat(64);
      if (mode === 'initial') response.result = JSON.parse(await readFile(join(f.directory, 'collect-result.json')));
      if (mode === 'attempt') r.binding.attempt = randomUUID();
      if (mode === 'nonce') r.binding.nonce = f.input.admissionNonce;
      if (mode === 'preparation') r.binding.revision.preparationNonce = f.input.preparationNonce;
      if (mode === 'previous-nonce') r.binding.revision.previousNonce = randomUUID();
      if (mode === 'previous-hash') r.binding.revision.previousFingerprint = '0'.repeat(64);
      if (mode === 'host') r.binding.host.id = 'foreign';
      if (mode === 'source') r.binding.sourceFingerprint = '0'.repeat(64);
      if (mode === 'fingerprint') r.fingerprint = '0'.repeat(64);
      if (mode === 'accepted') r.accepted = true;
      if (mode === 'RUNNING') r.status.phase = 'RUNNING';
      if (mode === 'exit') { r.status.phase = 'ABSENT'; r.status.exitCode = 0; }
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(join(f.directory, 'revision-collect-result.json')); assert.equal((await f.inspect()).firstRevision.collectionDispatch, 'SEND_RECORDED');
    await assert.rejects(collect(f, req, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  }));
}

test('cancellation and wrong/missing independent hashes refuse before claim; callback/input/endpoint are captured', () => fixture(async f => {
  const req = await admitted(f); let calls = 0;
  for (const patch of [{ expectedFingerprint: undefined }, { expectedRevisionFingerprint: undefined }, { expectedResultFingerprint: undefined },
    { expectedFingerprint: '0'.repeat(64) }, { expectedRevisionFingerprint: '0'.repeat(64) }, { expectedResultFingerprint: '0'.repeat(64) },
    { attempt: randomUUID() }, { expectedHost: { ...req.expectedHost, id: 'foreign' } }, { nonce: f.revisionInput.admissionNonce }]) {
    await assert.rejects(collect(f, { ...req, ...patch }, () => { calls++; }));
  }
  await assert.rejects(collect(f, req, () => { calls++; }, { guard: () => { throw new Error('cancel'); } }));
  assert.equal(calls, 0); await absent(fence(f));
  const input = structuredClone(req), options = { ...f.options };
  options.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).attempt, f.revisionInput.attempt); assert.equal(frame.transport.target, 'fixture-execution'); return resultReply(f, frame); };
  options.guard = () => { input.attempt = randomUUID(); options.send = () => assert.fail('wrong callback'); };
  await dispatchControllerRevisionCollection(input, options); assert.equal(calls, 1);
}));

test('concurrent current collection invokes once and concurrent review materializes once', () => fixture(async f => {
  const req = await admitted(f); let calls = 0;
  const callback = frame => { calls++; return resultReply(f, frame); };
  const results = await Promise.allSettled([collect(f, req, callback), collect(f, req, callback)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
  const ack = results.find(r => r.status === 'fulfilled').value, query = { ...req, expectedRevisionResultFingerprint: ack.resultFingerprint };
  const reviews = await Promise.allSettled([materializeControllerRevisionReview(query, f.options), materializeControllerRevisionReview(query, f.options)]);
  assert.equal(reviews.filter(r => r.status === 'fulfilled').length, 1);
}));

test('post-send predecessor/candidate/admission drift prevents acknowledgement without ever resending', async () => {
  for (const mode of ['initial', 'candidate', 'admission']) await fixture(async f => {
    const req = await admitted(f);
    await assert.rejects(collect(f, req, async frame => {
      const response = await resultReply(f, frame);
      const path = mode === 'initial' ? join(f.directory, 'collect-result.json') : mode === 'candidate' ? join(f.directory, 'revision-intent.json') : join(f.directory, 'revision-admit-complete.json');
      await writeFile(path, '{}'); return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(join(f.directory, 'revision-collect-complete.json'));
    await assert.rejects(collect(f, req, () => assert.fail('must not resend')), e => e.code === 'ALREADY_CLAIMED');
  });
});

test('current review is a separately fenced inert mirror; initial mirrors/results and dirty local source stay independent', () => fixture(async f => {
  const { query } = await retained(f), initialReview = await materializeControllerInitialReview(f.query, f.options);
  const initialBytes = await readFile(join(initialReview.mirror, 'review.json'));
  await writeFile(join(f.repo, 'source.txt'), 'unrelated local work');
  const review = await materializeControllerRevisionReview(query, f.options);
  assert.equal(review.handoff, 'ACKNOWLEDGED'); assert.equal(review.sourceState, 'DRIFTED'); assert.equal(review.changesRelativeTo, 'previous-result');
  assert.equal(review.previousFingerprint, f.query.expectedResultFingerprint); assert.equal(review.attempt, f.revisionInput.attempt); assert.equal(review.accepted, false);
  assert.notEqual(review.mirror, initialReview.mirror); assert.deepEqual(await readFile(join(initialReview.mirror, 'review.json')), initialBytes);
  assert.equal(JSON.parse(await readFile(join(review.mirror, 'previous.json'))).fingerprint, f.query.expectedResultFingerprint);
  assert.deepEqual(await readFile(join(review.mirror, 'current', 'binary')), Buffer.from([0, 255, 5, 0]));
  assert.equal((await lstat(join(review.mirror, 'current', 'internal-link'))).isSymbolicLink(), false);
  assert.equal((await lstat(join(review.mirror, 'current', 'nested', 'file'))).mode & 0o777, 0o600);
  await absent(join(review.mirror, '.git')); await absent(join(review.mirror, 'artifact-report.md'));
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'unrelated local work');
  assert.equal((await f.inspect()).firstRevision.reviewHandoff, 'ACKNOWLEDGED');
  // Historical local handoff is not a current filesystem or remote liveness claim.
  await rm(review.mirror, { recursive: true }); assert.equal((await f.inspect()).firstRevision.reviewHandoff, 'ACKNOWLEDGED');
  assert.equal((await readControllerRevisionResult(query, f.options)).previous.version, 1);
  await assert.rejects(materializeControllerRevisionReview(query, f.options), e => e.code === 'ALREADY_CLAIMED');
}));

test('review requires independently retained CURRENT result hash in addition to original/predecessor/candidate hashes', () => fixture(async f => {
  const { query } = await retained(f);
  for (const expectedRevisionResultFingerprint of [undefined, f.query.expectedResultFingerprint, '0'.repeat(64)]) {
    const input = { ...query, expectedRevisionResultFingerprint };
    await assert.rejects(readControllerRevisionResult(input, f.options)); await assert.rejects(materializeControllerRevisionReview(input, f.options)); await absent(fence(f, 'review'));
  }
  await assert.rejects(materializeControllerRevisionReview(query, { ...f.options, guard: () => { throw new Error('cancel'); } })); await absent(fence(f, 'review'));
  await rename(f.repo, f.repo + '-old'); await mkdir(f.repo);
  await assert.rejects(materializeControllerRevisionReview(query, f.options)); await absent(fence(f, 'review'));
}));

test('existing/partial current mirror and lost review markers never authorize reimport, including after bundle loss', async () => {
  for (const mode of ['existing', 'marker', 'bundle']) await fixture(async f => {
    const { query, ack } = await retained(f), mirror = join(f.mirrorRoot, reviewMirrorName(f.input.task, ack.resultFingerprint));
    if (mode === 'existing') {
      await mkdir(mirror, { mode: 0o700 }); await writeFile(join(mirror, 'partial'), 'must survive');
      await assert.rejects(materializeControllerRevisionReview(query, f.options), e => e.code === 'REVIEW_UNKNOWN');
      assert.equal(await readFile(join(mirror, 'partial'), 'utf8'), 'must survive');
    } else {
      await materializeControllerRevisionReview(query, f.options);
      if (mode === 'marker') await rm(join(f.directory, 'revision-review-complete.json')); else await rm(f.directory, { recursive: true });
    }
    assert.equal((await f.inspect()).firstRevision.reviewHandoff, mode === 'marker' ? 'REPLY_RECORDED' : 'CLAIM_RECORDED');
    await assert.rejects(materializeControllerRevisionReview(query, f.options), e => e.code === 'ALREADY_CLAIMED'); assert.ok((await lstat(mirror)).isDirectory());
  });
});

test('tampered/unsafe/oversized current data and corrupt predecessor are never read/reviewed or silently replaced', async () => {
  for (const mode of ['result', 'initial', 'symlink', 'hardlink', 'large', 'out-of-order']) await fixture(async f => {
    const { query } = await retained(f), path = join(f.directory, 'revision-collect-result.json');
    if (mode === 'result') { const value = JSON.parse(await readFile(path)); value.status.exitCode = 17; await writeFile(path, JSON.stringify(value) + '\n'); }
    if (mode === 'initial') await writeFile(join(f.directory, 'collect-result.json'), '{}');
    if (mode === 'symlink') { const external = join(f.dir, 'external-result.json'); await rename(path, external); await symlink(external, path); }
    if (mode === 'hardlink') await link(path, join(f.dir, 'external-result.json'));
    if (mode === 'large') { const file = await open(path, 'r+'); try { await file.truncate(RESULT_LIMITS.envelope + 2); } finally { await file.close(); } }
    if (mode === 'out-of-order') await writeFile(join(f.directory, 'revision-review-reply.json'), '{}', { mode: 0o600 });
    await assert.rejects(f.inspect()); await assert.rejects(readControllerRevisionResult(query, f.options)); await assert.rejects(materializeControllerRevisionReview(query, f.options)); await absent(fence(f, 'review'));
  });
});

test('orphan current result/review records cannot be ignored to create a fresh candidate', async () => {
  for (const name of ['revision-collect-send.json', 'revision-review-reply.json']) await fixture(async f => {
    await writeFile(join(f.directory, name), '{}', { mode: 0o600 });
    await assert.rejects(createControllerRevisionIntent(f.revisionInput, f.options)); await assert.rejects(f.inspect());
    await absent(join(f.controllerRoot, '.locks', `controller-revision-${f.input.task}.json`));
  });
});

for (const phase of ['ABSENT', 'KILLED', 'EXITED']) {
  test(`current ${phase} evidence remains unaccepted with no fabricated success or exit`, () => fixture(async f => {
    const req = await admitted(f), ack = await collect(f, req, async frame => {
      const response = await resultReply(f, frame), r = response.result;
      response.result = sealRemoteResult(r.binding, r.verificationFingerprint, r.source, { task: r.binding.task, attempt: r.binding.attempt, nonce: r.binding.nonce,
        phase, ...(phase === 'ABSENT' ? {} : { id: 44 }), ...(phase === 'EXITED' ? { exitCode: 17 } : {}) }, r.artifacts); return response;
    });
    const saved = await readControllerRevisionResult({ ...req, expectedRevisionResultFingerprint: ack.resultFingerprint }, f.options);
    assert.equal(saved.result.status.phase, phase); assert.equal(saved.result.status.exitCode, phase === 'EXITED' ? 17 : undefined);
    assert.equal(saved.accepted, false); assert.equal(saved.remoteState, 'UNVERIFIED'); assert.equal(saved.workerSuccess, undefined); assert.equal(saved.remoteCleanup, undefined);
  }));
}

for (const mode of ['confirmed', 'lost-reply']) {
  test(`actual model-free initial and revision lifecycle exports exact predecessor-aware results: ${mode}`, () => resultFixture(async remote => {
    const f = await setupController({ ...remote, repo: remote.repo, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } });
    f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
    const created = await f.create(), query = { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint };
    await f.send(created.fingerprint, async frame => ({ requestHash: frame.requestHash,
      result: await prepareRemoteSource(remote.runtimePath, JSON.parse(frame.requestBytes), { namespace: remote.task.namespace }) }));
    let task = await loadWorkspace(remote.runtime, f.input.task), adds = 0, enqueues = 0;
    const rows = [], backend = { config: { namespace: task.namespace, home: remote.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => rows,
      add: async (_argv, _cwd, label) => { const id = 90 + ++adds; rows.push({ id, created: new Date().toISOString(), phase: 'STASHED', references: [task.id], label }); return id; },
      enqueue: async id => { enqueues++; rows.find(row => row.id === id).phase = 'QUEUED'; } };
    await f.admit(created.fingerprint, async frame => ({ requestHash: frame.requestHash, result: await admitPreparedTask(remote.runtimePath, JSON.parse(frame.requestBytes), { backend }) }));
    task = await loadWorkspace(remote.runtime, task.id); rows[0].phase = 'EXITED'; rows[0].exitCode = 0;
    await writeFile(join(task.worktree, 'source.txt'), 'INITIAL worker result'); await writeFile(join(task.worktree, 'initial-only'), 'unchanged initial addition');
    await writeFile(join(task.directory, 'report.md'), 'INITIAL report, never current', { mode: 0o600 });
    const observe = async () => ({ namespace: task.namespace, tasks: rows });
    const initialAck = await dispatchControllerCollection(query, { ...f.options, send: async frame => ({ requestHash: frame.requestHash,
      result: await exportRemoteResult(remote.runtimePath, JSON.parse(frame.requestBytes), { observe }) }) });
    const input = candidateInput({ ...query, expectedResultFingerprint: initialAck.resultFingerprint }), candidate = await createControllerRevisionIntent(input, f.options), req = dispatchInput(input, candidate);
    const originalTask = await readFile(join(task.directory, 'task.json')), identity = await lstat(task.worktree), originalInitial = await readFile(join(f.directory, 'collect-result.json'));
    await dispatchControllerRevisionPreparation(req, { ...f.options, send: async frame => ({ requestHash: frame.requestHash, result: await prepareRemoteRevision(remote.runtimePath, JSON.parse(frame.requestBytes), { observe }) }) });
    await dispatchControllerRevisionAdmission(req, { ...f.options, send: async frame => ({ requestHash: frame.requestHash, result: await admitRemoteRevision(remote.runtimePath, JSON.parse(frame.requestBytes), { backend }) }) });
    rows[1].phase = 'EXITED'; rows[1].exitCode = 0;
    await writeFile(join(task.worktree, 'source.txt'), 'CURRENT revision result'); await writeFile(join(task.worktree, 'binary'), Buffer.from([255, 0, 17]));
    await writeFile(join(task.worktree, 'revision-new'), 'new revision content'); await rm(join(task.worktree, 'new.txt'));
    const callback = async frame => {
      const result = await exportRemoteRevisionResult(remote.runtimePath, JSON.parse(frame.requestBytes), { observe });
      if (mode === 'lost-reply') throw new Error('export succeeded but reply lost'); return { requestHash: frame.requestHash, result };
    };
    if (mode === 'lost-reply') {
      await assert.rejects(collect(f, req, callback), e => e.code === 'DISPATCH_UNKNOWN');
      assert.equal((await f.inspect()).firstRevision.collectionDispatch, 'SEND_RECORDED');
    } else {
      const ack = await collect(f, req, callback), readQuery = { ...req, expectedRevisionResultFingerprint: ack.resultFingerprint };
      const saved = await readControllerRevisionResult(readQuery, f.options), review = await materializeControllerRevisionReview(readQuery, f.options);
      assert.equal(saved.result.version, 2); assert.equal(saved.previous.fingerprint, initialAck.resultFingerprint); assert.equal(saved.binding.nonce, input.admissionNonce);
      assert.equal(await readFile(join(review.mirror, 'baseline', 'source.txt'), 'utf8'), 'INITIAL worker result');
      assert.equal(await readFile(join(review.mirror, 'current', 'source.txt'), 'utf8'), 'CURRENT revision result');
      assert.deepEqual(await readFile(join(review.mirror, 'current', 'binary')), Buffer.from([255, 0, 17])); await absent(join(review.mirror, 'current', 'new.txt'));
      assert.deepEqual(review.changes.map(c => c.path), ['binary', 'new.txt', 'revision-new', 'source.txt']);
      assert.equal(review.sourceState, 'UNCHANGED'); assert.equal(review.changesRelativeTo, 'previous-result'); await absent(join(review.mirror, 'artifact-report.md'));
      assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'working\r\n');
      assert.equal((await exportSourceSnapshot(f.repo, f.options.runtime)).fingerprint, f.source.fingerprint);
    }
    assert.deepEqual(await readFile(join(f.directory, 'collect-result.json')), originalInitial); assert.deepEqual(await readFile(join(task.directory, 'task.json')), originalTask);
    assert.equal((await lstat(task.worktree)).ino, identity.ino); assert.equal(adds, 2); assert.equal(enqueues, 2);
    await assert.rejects(collect(f, req, callback), e => e.code === 'ALREADY_CLAIMED');
  }, { revisionPreparation: true, revisionAdmission: true }));
}
