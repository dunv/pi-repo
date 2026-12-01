// Temporary journals/Git only. No real SSH, provider, daemon or service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat, symlink, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { controllerFixture as fixture, setupController, preparationReply, admissionReply } from './controller-fixture.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';
import { dispatchControllerCollection, readControllerInitialResult, materializeControllerInitialReview } from '../controller-intent.mjs';
import { validateSourceSnapshot, exportSourceSnapshot } from '../source-transfer.mjs';
import { sealRemoteResult, exportRemoteResult, reviewMirrorName } from '../result-transfer.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { digest } from '../core.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const fence = (f, stage) => join(f.controllerRoot, '.locks', `controller-${stage}-${f.input.task}.json`);
async function admitted(f) {
  const created = await f.create(); await f.send(created.fingerprint, preparationReply); await f.admit(created.fingerprint, admissionReply); return created;
}
const query = (f, created) => ({ task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint });
const collect = (f, created, send, options = {}) => dispatchControllerCollection(query(f, created), { ...f.options, ...options, send });
async function replyFor(f, frame) {
  const intent = JSON.parse(await readFile(join(f.directory, 'intent.json'))), origin = JSON.parse(await readFile(join(f.directory, 'source.json')));
  const binding = { task: f.input.task, attempt: null, nonce: f.input.admissionNonce, host: f.input.expectedHost,
    sourceFingerprint: origin.fingerprint, sourceHead: origin.head.oid, sourceTree: validateSourceSnapshot(origin).baselineTree, base: intent.base };
  return { requestHash: frame.requestHash, result: sealRemoteResult(binding, 'a'.repeat(64), origin,
    { task: binding.task, attempt: null, nonce: binding.nonce, phase: 'EXITED', id: 43, exitCode: 0 }, [null, null, null]) };
}
const resultQuery = (f, created, resultFingerprint) => ({ ...query(f, created), expectedResultFingerprint: resultFingerprint });
async function retained(f) {
  const created = await admitted(f), ack = await collect(f, created, frame => replyFor(f, frame));
  return { created, ack, req: resultQuery(f, created, ack.resultFingerprint) };
}

test('collection uses frozen independent identity, retains exact initial envelope before ack, never rewrites intent or auto-reviews', () => fixture(async f => {
  const created = await admitted(f), original = new Map();
  for (const name of ['intent.json', 'source.json', 'intent-complete.json', 'prepare-complete.json', 'admit-complete.json']) original.set(name, await readFile(join(f.directory, name)));
  let calls = 0;
  const ack = await collect(f, created, async frame => {
    calls++; assert.equal(frame.operation, 'collect'); assert.equal(frame.requestHash, digest(frame.requestBytes));
    assert.deepEqual(JSON.parse(frame.requestBytes), { task: f.input.task, expectedHost: f.input.expectedHost, expectedNonce: f.input.admissionNonce });
    assert.ok((await lstat(fence(f, 'collect'))).isFile()); assert.ok((await lstat(join(f.directory, 'collect-send.json'))).isFile());
    return replyFor(f, frame);
  });
  assert.equal(ack.dispatch, 'ACKNOWLEDGED'); assert.equal(ack.remoteState, 'UNVERIFIED'); assert.equal(ack.accepted, false); assert.equal(ack.phase, undefined);
  for (const [name, bytes] of original) assert.deepEqual(await readFile(join(f.directory, name)), bytes);
  const seen = await f.inspect(); assert.equal(seen.collectionDispatch, 'ACKNOWLEDGED'); assert.equal(seen.initialResultFingerprint, ack.resultFingerprint); assert.equal(seen.reviewHandoff, 'NOT_CLAIMED');
  const read = await readControllerInitialResult(resultQuery(f, created, ack.resultFingerprint), f.options);
  assert.deepEqual(Buffer.from(JSON.stringify(read.result) + '\n'), await readFile(join(f.directory, 'collect-result.json')));
  assert.equal(read.binding.nonce, f.input.admissionNonce); assert.equal(read.originIdentity.path, f.repo); assert.equal(read.remoteState, 'UNVERIFIED');
  await assert.rejects(collect(f, created, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  await absent(fence(f, 'review'));
}));

test('missing or uncertain admission is not collection authority', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  await assert.rejects(collect(f, created, () => { calls++; }));
  await f.send(created.fingerprint, preparationReply); await assert.rejects(f.admit(created.fingerprint, () => { throw new Error('lost'); }));
  await assert.rejects(collect(f, created, () => { calls++; })); assert.equal(calls, 0); await absent(fence(f, 'collect'));
}));

test('lost collection reply permanently fences resend; whole bundle loss retains uncertainty without recreating data', () => fixture(async f => {
  const created = await admitted(f); let calls = 0;
  await assert.rejects(collect(f, created, () => { calls++; throw new Error('PRIVATE_LOST_REPLY'); }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
  assert.equal((await f.inspect()).collectionDispatch, 'SEND_RECORDED');
  await rm(f.directory, { recursive: true }); assert.equal((await f.inspect()).collectionDispatch, 'CLAIM_RECORDED');
  await assert.rejects(collect(f, created, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1); await absent(f.directory);
}));

test('lost completion or reply markers stay incomplete, block read/review and never authorize recollection', async () => {
  for (const mode of ['complete', 'reply']) await fixture(async f => {
    const { created, req } = await retained(f);
    await rm(join(f.directory, 'collect-complete.json'));
    if (mode === 'reply') await rm(join(f.directory, 'collect-reply.json'));
    assert.equal((await f.inspect()).collectionDispatch, mode === 'complete' ? 'REPLY_RECORDED' : 'RESULT_RECORDED');
    await assert.rejects(readControllerInitialResult(req, f.options)); await assert.rejects(materializeControllerInitialReview(req, f.options)); await absent(fence(f, 'review'));
    await assert.rejects(collect(f, created, () => assert.fail('must not resend')), e => e.code === 'ALREADY_CLAIMED');
  });
});

for (const mode of ['hash', 'task', 'nonce', 'host', 'attempt', 'source', 'fingerprint', 'accepted', 'RUNNING', 'exit']) {
  test(`invalid collection ${mode} cannot be retained or retried`, () => fixture(async f => {
    const created = await admitted(f); let calls = 0;
    await assert.rejects(collect(f, created, async frame => {
      calls++; const response = await replyFor(f, frame), r = response.result;
      if (mode === 'hash') response.requestHash = '0'.repeat(64);
      if (mode === 'task') r.binding.task = randomUUID();
      if (mode === 'nonce') r.binding.nonce = f.input.preparationNonce;
      if (mode === 'host') r.binding.host.id = 'foreign';
      if (mode === 'attempt') r.binding.attempt = randomUUID();
      if (mode === 'source') r.binding.sourceFingerprint = '0'.repeat(64);
      if (mode === 'fingerprint') r.fingerprint = '0'.repeat(64);
      if (mode === 'accepted') r.accepted = true;
      if (mode === 'RUNNING') r.status.phase = 'RUNNING';
      if (mode === 'exit') { r.status.phase = 'ABSENT'; r.status.exitCode = 0; }
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(join(f.directory, 'collect-result.json')); assert.equal((await f.inspect()).collectionDispatch, 'SEND_RECORDED');
    await assert.rejects(collect(f, created, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  }));
}

test('concurrent collection invokes one callback; cancellation/missing fingerprint refuse before claim', () => fixture(async f => {
  const created = await admitted(f); let calls = 0;
  await assert.rejects(collect(f, created, () => { calls++; }, { guard: () => { throw new Error('cancel'); } }));
  await assert.rejects(dispatchControllerCollection({ ...query(f, created), expectedFingerprint: undefined }, { ...f.options, send: () => { calls++; } }));
  await absent(fence(f, 'collect'));
  const send = async frame => { calls++; return replyFor(f, frame); };
  const results = await Promise.allSettled([collect(f, created, send), collect(f, created, send)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
}));

test('control-prefix/source drift during collection cannot acknowledge an already dispatched operation', async () => {
  for (const mode of ['source', 'admission']) await fixture(async f => {
    const created = await admitted(f);
    await assert.rejects(collect(f, created, async frame => {
      const response = await replyFor(f, frame);
      if (mode === 'source') await writeFile(join(f.directory, 'source.json'), '{}');
      else {
        const path = join(f.directory, 'admit-complete.json'), marker = JSON.parse(await readFile(path)); marker.recordedAt = new Date(0).toISOString(); await writeFile(path, JSON.stringify(marker));
      }
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(join(f.directory, 'collect-complete.json'));
    await assert.rejects(collect(f, created, () => assert.fail('must not resend')), e => e.code === 'ALREADY_CLAIMED');
  });
});

test('local review is separately fenced, inert and historical; dirty origin is flagged, not overwritten', () => fixture(async f => {
  const { created, ack, req } = await retained(f);
  await writeFile(join(f.repo, 'source.txt'), 'new local edit after source was frozen');
  const review = await materializeControllerInitialReview(req, f.options);
  assert.equal(review.handoff, 'ACKNOWLEDGED'); assert.equal(review.sourceState, 'DRIFTED'); assert.equal(review.accepted, false); assert.equal(review.integrationRequired, true);
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'new local edit after source was frozen');
  assert.deepEqual(await readFile(join(review.mirror, 'current', 'binary')), Buffer.from([0, 255, 5, 0]));
  assert.equal((await lstat(join(review.mirror, 'current', 'internal-link'))).isSymbolicLink(), false);
  assert.equal((await lstat(join(review.mirror, 'current', 'nested', 'file'))).mode & 0o777, 0o600);
  await absent(join(review.mirror, '.git')); await absent(join(review.mirror, 'artifact-report.md'));
  assert.equal((await f.inspect()).reviewHandoff, 'ACKNOWLEDGED');
  const saved = await readControllerInitialResult(req, f.options); assert.equal(saved.result.fingerprint, ack.resultFingerprint);
  // Historical handoff is not an assertion that the mirror still exists.
  await rm(review.mirror, { recursive: true }); assert.equal((await f.inspect()).reviewHandoff, 'ACKNOWLEDGED');
  await assert.rejects(materializeControllerInitialReview(req, f.options), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(created.fingerprint, req.expectedFingerprint);
}));

test('wrong result fingerprints and replaced origin identity block review before claim', () => fixture(async f => {
  const { req } = await retained(f);
  for (const expectedResultFingerprint of [undefined, '0'.repeat(64)]) {
    await assert.rejects(materializeControllerInitialReview({ ...req, expectedResultFingerprint }, f.options));
    await assert.rejects(readControllerInitialResult({ ...req, expectedResultFingerprint }, f.options));
  }
  await rename(f.repo, f.repo + '-original'); await mkdir(f.repo);
  await assert.rejects(materializeControllerInitialReview(req, f.options)); await absent(fence(f, 'review'));
}));

test('existing/partial mirror refuses one review handoff; lost reply or bundle never authorizes reimport', async () => {
  for (const mode of ['existing', 'reply', 'bundle']) await fixture(async f => {
    const { req, ack } = await retained(f), mirror = join(f.mirrorRoot, reviewMirrorName(f.input.task, ack.resultFingerprint));
    if (mode === 'existing') {
      await mkdir(mirror, { mode: 0o700 }); await writeFile(join(mirror, 'partial'), 'must survive');
      await assert.rejects(materializeControllerInitialReview(req, f.options), e => e.code === 'REVIEW_UNKNOWN');
      assert.equal(await readFile(join(mirror, 'partial'), 'utf8'), 'must survive');
    } else {
      await materializeControllerInitialReview(req, f.options);
      if (mode === 'bundle') await rm(f.directory, { recursive: true });
      else await rm(join(f.directory, 'review-complete.json'));
    }
    assert.equal((await f.inspect()).reviewHandoff, mode === 'reply' ? 'REPLY_RECORDED' : 'CLAIM_RECORDED');
    await assert.rejects(materializeControllerInitialReview(req, f.options), e => e.code === 'ALREADY_CLAIMED');
    assert.ok((await lstat(mirror)).isDirectory());
  });
});

test('tampered result, symlink payload, unknown files and out-of-order review metadata never become acknowledged evidence', async () => {
  for (const mode of ['result', 'symlink', 'unknown', 'review']) await fixture(async f => {
    const { req } = await retained(f), path = join(f.directory, 'collect-result.json');
    if (mode === 'result') { const value = JSON.parse(await readFile(path)); value.status.exitCode = 7; await writeFile(path, JSON.stringify(value) + '\n'); }
    if (mode === 'symlink') { const target = join(f.dir, 'external-result.json'); await rename(path, target); await symlink(target, path); }
    if (mode === 'unknown') await writeFile(join(f.directory, 'unexpected'), 'no');
    if (mode === 'review') await writeFile(join(f.directory, 'review-reply.json'), '{}', { mode: 0o600 });
    await assert.rejects(f.inspect()); await assert.rejects(readControllerInitialResult(req, f.options)); await assert.rejects(materializeControllerInitialReview(req, f.options));
    await absent(fence(f, 'review'));
  });
});

test('concurrent review materializes once; guard cancellation leaves no claim', () => fixture(async f => {
  const { req } = await retained(f);
  await assert.rejects(materializeControllerInitialReview(req, { ...f.options, guard: () => { throw new Error('cancel'); } }));
  await absent(fence(f, 'review'));
  const results = await Promise.allSettled([materializeControllerInitialReview(req, f.options), materializeControllerInitialReview(req, f.options)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await f.inspect()).reviewHandoff, 'ACKNOWLEDGED');
}));

for (const phase of ['ABSENT', 'KILLED', 'EXITED']) {
  test(`retained ${phase} result is never upgraded to worker success or cleanup authority`, () => fixture(async f => {
    const created = await admitted(f);
    const ack = await collect(f, created, async frame => {
      const response = await replyFor(f, frame), r = response.result;
      const status = { task: r.binding.task, attempt: null, nonce: r.binding.nonce, phase,
        ...(phase === 'ABSENT' ? {} : { id: 43 }), ...(phase === 'EXITED' ? { exitCode: 17 } : {}) };
      response.result = sealRemoteResult(r.binding, r.verificationFingerprint, r.source, status, r.artifacts); return response;
    });
    const saved = await readControllerInitialResult(resultQuery(f, created, ack.resultFingerprint), f.options);
    assert.equal(saved.result.status.phase, phase); assert.equal(saved.result.status.exitCode, phase === 'EXITED' ? 17 : undefined);
    assert.equal(saved.accepted, false); assert.equal(saved.remoteState, 'UNVERIFIED'); assert.equal(saved.workerSuccess, undefined); assert.equal(saved.remoteCleanup, undefined);
  }));
}

test('captured collection inputs/callback cannot be retargeted by caller mutation', () => fixture(async f => {
  const created = await admitted(f), req = query(f, created), options = { ...f.options }; let calls = 0;
  options.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).task, f.input.task); assert.equal(frame.transport.target, 'fixture-execution'); return replyFor(f, frame); };
  options.guard = () => { req.task = randomUUID(); options.send = () => assert.fail('wrong callback'); };
  const ack = await dispatchControllerCollection(req, options); assert.equal(ack.task, f.input.task); assert.equal(calls, 1);
}));

test('result file bounds and hard links are refused without replay or review claim', async () => {
  for (const mode of ['large', 'hardlink']) await fixture(async f => {
    const { req } = await retained(f), path = join(f.directory, 'collect-result.json');
    if (mode === 'large') {
      const { open } = await import('node:fs/promises'), file = await open(path, 'r+');
      try { await file.truncate(102 * 1024 * 1024); } finally { await file.close(); }
    } else {
      const { link } = await import('node:fs/promises'); await link(path, join(f.dir, 'unexpected-link'));
    }
    await assert.rejects(f.inspect()); await assert.rejects(readControllerInitialResult(req, f.options));
    await assert.rejects(materializeControllerInitialReview(req, f.options)); await absent(fence(f, 'review'));
  });
});

test('actual model-free host prepare/admit/collect returns binary/new/deleted/mode results into a local review, without live transport', () => resultFixture(async remote => {
  const f = await setupController({ ...remote, repo: remote.repo, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } });
  f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
  const created = await f.create();
  await f.send(created.fingerprint, async frame => ({ requestHash: frame.requestHash,
    result: await prepareRemoteSource(remote.runtimePath, JSON.parse(frame.requestBytes), { namespace: remote.task.namespace }) }));
  let task = await loadWorkspace(remote.runtime, f.input.task);
  const rows = [], backend = { config: { namespace: task.namespace, home: remote.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => rows,
    add: async (_argv, _cwd, label) => { rows.push({ id: 91, created: new Date().toISOString(), phase: 'STASHED', references: [task.id], label }); return 91; }, enqueue: async () => { rows[0].phase = 'QUEUED'; } };
  await f.admit(created.fingerprint, async frame => ({ requestHash: frame.requestHash, result: await admitPreparedTask(remote.runtimePath, JSON.parse(frame.requestBytes), { backend }) }));
  task = await loadWorkspace(remote.runtime, task.id);
  await writeFile(join(task.worktree, 'binary'), Buffer.from([0, 17, 255, 0])); await writeFile(join(task.worktree, 'worker-new'), 'worker content'); await rm(join(task.worktree, 'new.txt'));
  rows[0].phase = 'EXITED'; rows[0].exitCode = 0;
  const ack = await collect(f, created, async frame => ({ requestHash: frame.requestHash,
    result: await exportRemoteResult(remote.runtimePath, JSON.parse(frame.requestBytes), { observe: async () => ({ namespace: task.namespace, tasks: rows }) }) }));
  const req = resultQuery(f, created, ack.resultFingerprint), retained = await readControllerInitialResult(req, f.options);
  assert.equal(retained.result.binding.nonce, f.input.admissionNonce);
  const review = await materializeControllerInitialReview(req, f.options);
  assert.deepEqual(await readFile(join(review.mirror, 'current', 'binary')), Buffer.from([0, 17, 255, 0]));
  assert.equal(await readFile(join(review.mirror, 'current', 'worker-new'), 'utf8'), 'worker content'); await absent(join(review.mirror, 'current', 'new.txt'));
  assert.ok(review.changes.some(c => c.path === 'new.txt' && c.after === null));
  assert.equal((await exportSourceSnapshot(f.repo, f.options.runtime)).fingerprint, f.source.fingerprint);
}));
