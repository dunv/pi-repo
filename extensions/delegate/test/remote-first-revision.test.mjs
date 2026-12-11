// Authenticated adapter fixtures only: real journals/host APIs, fake SSH/queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reviewFixture } from './remote-review-fixture.mjs';
import { submitRemoteReview, reviseRemoteReview, describeRemoteReview, reviewRemoteReview, inspectRemoteReview, cleanupRemoteReview } from '../remote-review.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { remoteWorkerContext } from '../remote-worker-context.mjs';
import { dispatchControllerCollection } from '../controller-intent.mjs';
import { handleRemoteReviewInput, loadRemoteReviewContext } from '../remote-review-host.mjs';
import { digest } from '../core.mjs';
import { remoteReviewSender } from '../remote-review-client.mjs';
import { withTaskLock } from '../lock.mjs';
import { observeControllerLock } from './controller-lock-fixture.mjs';

const fixture = fn => reviewFixture(fn, { protocol: 3 });
async function initial(f) {
  const submitted = await submitRemoteReview({ ...f.input, environment: 'implementation' }, f.owner, f.options);
  const task = await loadWorkspace(f.runtime, submitted.task.slice('remote-review:'.length));
  await writeFile(join(task.worktree, 'initial.bin'), Buffer.from([255, 0, 1]));
  await f.finish(submitted.task);
  const review = await reviewRemoteReview(submitted.task, f.options);
  const input = { task: submitted.task, expectedNonce: submitted.nonce, expectedFingerprint: review.resultFingerprint,
    model: f.input.model, thinking: f.input.thinking, brief: 'Explicit first follow-up in the same workspace.' };
  return { submitted, task, review, input };
}
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });

for (const mode of ['bad-revision-limit', 'bad-revision-operations']) test(`FIRST descriptor ${mode} refuses before new source/intent dispatch`, () => fixture(async f => {
  await writeFile(f.modePath, mode);
  await assert.rejects(submitRemoteReview(f.input, f.owner, f.options));
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
  assert.deepEqual((await f.frames()).map(frame => frame.operation), ['describe']);
}));

test('private FIRST operator config loads explicit protocol 3; mismatched versions cannot opt in', () => fixture(async f => {
  const path = join(f.dir, 'first-operator.json');
  const config = { protocol: 3, enabled: true, runtime: f.runtimePath, contract: f.options.executionContract,
    pueue: { binary: '/fixture/pueue', config: '/fixture/pueue.yml', data: join(f.dir, 'pueue-data'), namespace: f.task.namespace,
      home: f.runtime.home, path: process.env.PATH }, protectedSessionFiles: [] };
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const context = await loadRemoteReviewContext(path);
  const request = { protocol: 3, requestId: randomUUID(), operation: 'describe', expectedHost: f.options.transport.expectedHost,
    contract: config.contract, payload: {}, requestHash: digest('{}') };
  const result = JSON.parse(await handleRemoteReviewInput(JSON.stringify(request), () => context));
  assert.equal(result.ok, true); assert.equal(result.result.revisionLimit, 1); assert.equal(result.result.readinessVerified, false);
  for (const protocol of [1, 2, 4]) {
    await writeFile(path, JSON.stringify({ ...config, protocol })); await assert.rejects(loadRemoteReviewContext(path));
  }
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

test('protocol 3 FIRST follow-up preserves host/workspace/output and independently reviews/cleans both attempts', () => fixture(async f => {
  const descriptor = await describeRemoteReview(f.options);
  assert.equal(descriptor.revisions, true); assert.equal(descriptor.revisionLimit, 1); assert.equal(descriptor.checks, false);
  const before = await readFile(join(f.repo, '.git', 'index'));
  const first = await initial(f), originalManifest = await readFile(join(first.task.directory, 'task.json'));
  const entries = [];
  const next = await reviseRemoteReview(first.input, f.options, { onIntent: entry => entries.push(entry) });
  assert.equal(next.task, first.submitted.task); assert.equal(next.executionHost.id, f.input.executionHost);
  assert.notEqual(next.nonce, first.submitted.nonce); assert.ok(next.attempt); assert.equal(next.revisionLimit, 1);
  assert.equal(entries.length, 1); assert.equal(next.status.phase, 'QUEUED');
  assert.deepEqual(await readFile(join(first.task.directory, 'task.json')), originalManifest);
  const task = await loadWorkspace(f.runtime, first.task.id); assert.equal(task.worktree, first.task.worktree);
  const attempt = join(task.directory, 'revisions', next.attempt);
  assert.ok((await lstat(attempt)).isDirectory());
  await writeFile(join(task.worktree, 'revision.bin'), Buffer.from([255, 0, 2]));
  await f.finish(next.task, 'EXITED', next.attempt);
  const log = await inspectRemoteReview(next.task, f.options, { logs: true });
  assert.equal(log.status.attempt, next.attempt); assert.equal(log.status.nonce, next.nonce); assert.equal(log.status.phase, 'EXITED');
  const current = await reviewRemoteReview(next.task, f.options);
  assert.equal(current.attempt, next.attempt); assert.equal(current.nonce, next.nonce); assert.equal(current.changesRelativeTo, 'previous-result');
  assert.deepEqual(await readFile(join(current.baseline, 'initial.bin')), Buffer.from([255, 0, 1]));
  await absent(join(current.baseline, 'revision.bin'));
  assert.deepEqual(await readFile(join(current.current, 'revision.bin')), Buffer.from([255, 0, 2]));
  const projection = JSON.parse(await readFile(current.reviewFile));
  assert.ok(projection.changes.every(change => change.path !== 'initial.bin'));
  assert.ok(current.resultFile.endsWith('/revision-collect-result.json'));
  await assert.rejects(reviseRemoteReview({ ...first.input, expectedNonce: next.nonce, expectedFingerprint: current.resultFingerprint }, f.options), /one FIRST/);
  const inspected = await cleanupRemoteReview(next.task, {}, f.options); assert.equal(inspected.remote.attempt, next.attempt);
  const request = { disposition: 'discarded', summary: 'Reviewed both complete synthetic results; no integration.' };
  const removed = await cleanupRemoteReview(next.task, request, f.options);
  assert.equal(removed.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(removed.localCleanup, 'ACKNOWLEDGED'); assert.equal(removed.localRemoved.length, 2);
  for (const path of [...removed.remoteRemoved, ...removed.localRemoved]) await absent(path);
  assert.ok((await lstat(first.review.resultFile)).isFile()); assert.ok((await lstat(current.resultFile)).isFile());
  await cleanupRemoteReview(next.task, request, f.options);
  const historical = await reviewRemoteReview(next.task, f.options);
  assert.equal(historical.mirrorState, 'CLEANUP_ACKNOWLEDGED'); assert.equal(historical.current, null);
  assert.equal((await f.frames()).filter(frame => frame.operation === 'revision-remote-cleanup').length, 1);
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), before);
}));

test('trusted outer worker context validates real complete admission and exports only exact task claims/fences', () => fixture(async f => {
  const first = await initial(f), next = await reviseRemoteReview(first.input, f.options);
  const context = await remoteWorkerContext(f.runtimePath, first.task.id, next.attempt);
  assert.equal(context.nonce, next.nonce); assert.equal(context.attempt, next.attempt);
  assert.deepEqual(context.plan, { backend: 'pi', model: f.input.model, thinking: f.input.thinking });
  assert.equal(context.controlFiles.length, 8); assert.equal(new Set(context.controlFiles).size, 8);
  assert.ok(context.controlFiles.every(path => path.startsWith(f.runtime.state + '/.locks/')));
  await assert.rejects(remoteWorkerContext(f.runtimePath, first.task.id, randomUUID()));
  await assert.rejects(remoteWorkerContext(f.runtimePath, first.task.id, '-'));
  const fence = context.controlFiles.find(path => path.endsWith('nonce-' + next.nonce));
  const bytes = await readFile(fence); await writeFile(fence, 'changed');
  await assert.rejects(remoteWorkerContext(f.runtimePath, first.task.id, next.attempt)); await writeFile(fence, bytes);
  await writeFile(join(first.task.worktree, 'changed-after-handoff'), 'stale source');
  await assert.rejects(remoteWorkerContext(f.runtimePath, first.task.id, next.attempt));
}));

test('stale predecessor/job/route and missing review cannot allocate a first candidate or send mutation', () => fixture(async f => {
  const first = await initial(f);
  for (const patch of [{ expectedNonce: randomUUID() }, { expectedFingerprint: 'f'.repeat(64) }, { model: 'unapproved/model' }, { thinking: 'guess' },
    { environment: 'implementation-checked' }, { checks: [] }, { executionHost: 'foreign' }]) {
    await assert.rejects(reviseRemoteReview({ ...first.input, ...patch }, f.options));
    const seen = await inspectRemoteReview(first.input.task, f.options); assert.equal(seen.controller.firstRevision, null);
  }
  assert.equal((await f.frames()).filter(frame => frame.operation.startsWith('revision-')).length, 0);
}));

test('collection without the explicit initial review handoff cannot start a follow-up', () => fixture(async f => {
  const submitted = await submitRemoteReview(f.input, f.owner, f.options); await f.finish(submitted.task);
  await dispatchControllerCollection({ task: submitted.task.slice('remote-review:'.length), expectedHost: f.options.transport.expectedHost,
    expectedFingerprint: submitted.controllerFingerprint }, { ...f.options, send: remoteReviewSender(f.options.executionContract) });
  const seen = await inspectRemoteReview(submitted.task, f.options);
  assert.equal(seen.controller.collectionDispatch, 'ACKNOWLEDGED'); assert.equal(seen.controller.reviewHandoff, 'NOT_CLAIMED');
  await assert.rejects(reviseRemoteReview({ task: submitted.task, expectedNonce: submitted.nonce, expectedFingerprint: seen.controller.initialResultFingerprint,
    brief: 'No prior review', model: f.input.model, thinking: f.input.thinking }, f.options));
  assert.equal((await inspectRemoteReview(submitted.task, f.options)).controller.firstRevision, null);
}));

test('concurrent first follow-ups admit exactly one candidate, never choose a newer directory', () => fixture(async f => {
  const first = await initial(f);
  const results = await Promise.allSettled([reviseRemoteReview(first.input, f.options), reviseRemoteReview(first.input, f.options)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, JSON.stringify({
    results: results.map(r => r.status === 'fulfilled' ? { status: r.status, attempt: r.value.attempt } : { status: r.status, error: r.reason.message }),
    operations: (await f.frames()).map(frame => frame.operation), rows: JSON.parse(await readFile(f.rowsPath)),
  }));
  assert.equal((await f.frames()).filter(frame => frame.operation === 'revision-admit').length, 1);
  assert.equal(JSON.parse(await readFile(f.rowsPath)).length, 2);
}));

test('a concurrent controller reader after candidate creation delays FIRST dispatch without stranding or replacing the candidate', () => fixture(async f => {
  // Install before INITIAL freezes the controller configuration; arming below
  // observes only FIRST's exclusive task acquisition after candidate creation.
  const observer = await observeControllerLock(f.dir, f.options.runtime.flock, null);
  f.options.runtime.flock = observer.path;
  const release = Promise.withResolvers(), entered = Promise.withResolvers(), ready = Promise.withResolvers();
  let reader, revision, created;
  try {
    const first = await initial(f);
    revision = reviseRemoteReview(first.input, f.options, { onIntent: async intent => {
      created = intent;
      reader = withTaskLock({ ...f.options.runtime, state: f.options.controllerRoot }, first.task.id, true, async () => { entered.resolve(); await release.promise; });
      await entered.promise;
      await observer.arm(); ready.resolve();
    } });
    revision.catch(ready.reject);
    await ready.promise;
    const attempted = await observer.attempted;
    assert.equal(attempted.lock, join(f.options.controllerRoot, '.locks', first.task.id));
    assert.deepEqual(attempted.args, ['--exclusive', '3']);
    // No remote mutation was sent while the reader still held the task lock.
    assert.equal((await f.frames()).filter(frame => frame.operation === 'revision-prepare' || frame.operation === 'revision-admit').length, 0);
    release.resolve(); await reader;
    const next = await revision, state = await inspectRemoteReview(first.input.task, f.options);
    assert.equal(next.attempt, created.attempt); assert.equal(next.nonce, created.nonce);
    assert.equal(state.controller.firstRevision.preparationDispatch, 'ACKNOWLEDGED');
    assert.equal(state.controller.firstRevision.admissionDispatch, 'ACKNOWLEDGED');
    for (const operation of ['revision-prepare', 'revision-admit']) assert.equal((await f.frames()).filter(frame => frame.operation === operation).length, 1);
    assert.equal(JSON.parse(await readFile(f.rowsPath)).length, 2);
    await assert.rejects(reviseRemoteReview(first.input, f.options), /one FIRST/);
  } finally {
    release.resolve(); observer.close();
    await Promise.allSettled([reader, revision].filter(Boolean));
  }
}));

for (const operation of ['revision-prepare', 'revision-admit', 'revision-collect', 'revision-remote-cleanup']) {
  test(`lost ${operation} reply preserves exact attempt, never repairs acknowledgements or replays`, () => fixture(async f => {
    const first = await initial(f); let next;
    if (['revision-prepare', 'revision-admit'].includes(operation)) {
      await writeFile(f.modePath, 'disconnect-' + operation);
      await assert.rejects(reviseRemoteReview(first.input, f.options), /Outcome may be unknown/);
      await writeFile(f.modePath, '');
      const inspection = await inspectRemoteReview(first.input.task, f.options);
      const field = operation === 'revision-prepare' ? 'preparationDispatch' : 'admissionDispatch';
      assert.equal(inspection.controller.firstRevision[field], 'SEND_RECORDED');
      if (operation === 'revision-prepare') assert.equal(inspection.remotePreparation.revisionPreparation, 'PREPARED');
      assert.equal((await reviewRemoteReview(first.input.task, f.options)).collected, false);
      await assert.rejects(reviseRemoteReview(first.input, f.options), /one FIRST/);
    } else {
      next = await reviseRemoteReview(first.input, f.options); await f.finish(next.task, 'EXITED', next.attempt);
      if (operation === 'revision-remote-cleanup') await reviewRemoteReview(next.task, f.options);
      await writeFile(f.modePath, 'disconnect-' + operation);
      const invoke = () => operation === 'revision-collect' ? reviewRemoteReview(next.task, f.options)
        : cleanupRemoteReview(next.task, { disposition: 'discarded', summary: 'Retained synthetic result.' }, f.options);
      await assert.rejects(invoke()); await writeFile(f.modePath, ''); await assert.rejects(invoke());
      assert.ok((await lstat(first.review.mirror)).isDirectory());
    }
    assert.equal((await f.frames()).filter(frame => frame.operation === operation).length, 1);
    assert.equal(JSON.parse(await readFile(f.rowsPath)).length, operation === 'revision-prepare' ? 1 : 2);
    await absent(f.repo + '.worktrees');
  }));
}
