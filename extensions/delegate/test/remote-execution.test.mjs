// INITIAL writable no-check transport. Fake SSH/backend; no live model/auth.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, unlink, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reviewFixture } from './remote-review-fixture.mjs';
import { describeRemoteReview, submitRemoteReview, inspectRemoteReview, reviewRemoteReview, cleanupRemoteReview } from '../remote-review.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { environments, workerTools } from '../environments.mjs';
import { validateReviewRequest } from '../remote-review-protocol.mjs';
import { digest } from '../core.mjs';
import { dispatchRemoteReviewRequest } from '../remote-review-host.mjs';

const executionFixture = fn => reviewFixture(fn, { protocol: 2 });
const id = handle => handle.slice('remote-review:'.length);
const submit = f => submitRemoteReview({ ...f.input, environment: 'implementation' }, f.owner, f.options);

test('explicit v2 no-check purposes omit checked approvals but preserve exact capabilities', () => executionFixture(async f => {
  const entries = environments(f.runtime);
  assert.deepEqual(entries.map(e => e.id), ['source-review', 'implementation']);
  assert.deepEqual(workerTools({ execution: entries[0] }), ['read', 'grep', 'find', 'ls']);
  assert.deepEqual(workerTools({ execution: entries[1] }), ['read', 'grep', 'find', 'ls', 'edit', 'write']);
  assert.deepEqual(f.runtime.profiles, {});
}));

test('protocol 2 requires its own runtime opt-in and exact no-check purposes even with matching byte hashes', () => executionFixture(async f => {
  const original = structuredClone(f.runtime);
  for (const change of [r => { delete r.remoteExecutionProtocol; }, r => { r.remoteExecutionProtocol = 1; },
    r => { r.environmentPurposes = ['source-review']; delete r.environments.implementation; },
    r => { r.profiles = { fake: { command: '/unapproved', args: [] } }; },
    r => { r.environments.implementation.policy = { ...r.environments.implementation.policy, sha256: 'f'.repeat(64) }; }]) {
    const runtime = structuredClone(original); change(runtime);
    await writeFile(f.runtimePath, JSON.stringify(runtime));
    const contract = { ...f.options.executionContract, runtimeSha256: digest(await readFile(f.runtimePath)) };
    const request = { protocol: 2, requestId: randomUUID(), operation: 'describe', expectedHost: f.task.executionHost,
      contract, requestHash: digest('{}'), payload: {} };
    await assert.rejects(dispatchRemoteReviewRequest(request, { runtimePath: f.runtimePath, runtime, contract,
      backend: { config: { home: runtime.home } }, sessionFiles: [] }));
  }
  await writeFile(f.runtimePath, JSON.stringify(original));
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

test('protocol 2 writable lifecycle retains dirty baseline and complete binary/new/deleted results without integrating', () => executionFixture(async f => {
  const original = await readFile(join(f.repo, 'source.txt')), index = await readFile(join(f.repo, '.git', 'index'));
  const descriptor = await describeRemoteReview(f.options);
  assert.equal(descriptor.remoteExecution, 'initial-no-check');
  assert.deepEqual(descriptor.environments.map(e => e.id), ['source-review', 'implementation']);
  assert.equal(descriptor.checks, false); assert.equal(descriptor.revisions, false); assert.equal(descriptor.readinessVerified, false);
  const submitted = await submit(f), task = await loadWorkspace(f.runtime, id(submitted.task));
  assert.equal(submitted.environment, 'implementation'); assert.equal(task.execution.capabilities.source, 'writable-worktree');
  assert.deepEqual(task.checks, []); assert.equal(task.profile, undefined);
  await writeFile(join(task.worktree, 'source.txt'), Buffer.from([0, 255, 13, 10]));
  await writeFile(join(task.worktree, 'new.bin'), Buffer.from([255, 0, 42]));
  // Delete an inherited tracked binary input, not a transient new file.
  const deleted = 'binary';
  await unlink(join(task.worktree, deleted));
  await f.finish(submitted.task);
  const review = await reviewRemoteReview(submitted.task, f.options);
  assert.equal(review.collected, true); assert.equal(review.sourceState, 'UNCHANGED');
  assert.deepEqual(await readFile(join(review.baseline, 'source.txt')), original);
  assert.deepEqual(await readFile(join(review.current, 'source.txt')), Buffer.from([0, 255, 13, 10]));
  assert.deepEqual(await readFile(join(review.current, 'new.bin')), Buffer.from([255, 0, 42]));
  await assert.rejects(lstat(join(review.current, deleted)), { code: 'ENOENT' });
  const manifest = JSON.parse(await readFile(review.reviewFile));
  assert.ok(manifest.changes.length >= 3); assert.equal(manifest.checks.length, 0);
  const cleanup = await cleanupRemoteReview(submitted.task, { disposition: 'discarded', summary: 'Reviewed complete synthetic writable result; no integration.' }, f.options);
  assert.equal(cleanup.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(cleanup.localCleanup, 'ACKNOWLEDGED');
  assert.deepEqual(await readFile(join(f.repo, 'source.txt')), original); assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index);
  assert.ok((await lstat(review.resultFile)).isFile());
}));

test('protocol 1 refuses writable preparation and cannot be widened by new source alone', () => reviewFixture(async f => {
  await assert.rejects(submit(f));
  assert.ok((await f.frames()).every(frame => frame.operation === 'describe'));
  const payload = { task: randomUUID(), nonce: randomUUID(), expectedHost: f.task.executionHost, source: {}, owner: f.owner,
    plan: { environment: 'implementation', backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'test', checks: [] } };
  const request = { protocol: 1, requestId: randomUUID(), operation: 'prepare', expectedHost: f.task.executionHost,
    contract: f.options.executionContract, requestHash: digest(JSON.stringify(payload)), payload };
  assert.throws(() => validateReviewRequest(request));
  assert.throws(() => validateReviewRequest({ ...request, protocol: 2 })); // exact contract version, no downgrade
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

test('protocol 2 still rejects checks, profiles, unsupported purposes and unapproved route before intent', () => executionFixture(async f => {
  for (const patch of [{ environment: 'implementation-checked' }, { checks: [{ kind: 'test', targets: ['x'] }] },
    { profile: 'unapproved' }, { model: 'other/model' }, { thinking: 'guess' }]) {
    await assert.rejects(submitRemoteReview({ ...f.input, environment: 'implementation', ...patch }, f.owner, f.options));
  }
  assert.deepEqual((await readdir(f.local.controllerRoot)).filter(n => n !== '.locks'), []);
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

test('route selection is scoped to the requested remote environment, not the aggregated model catalogue', () => reviewFixture(async f => {
  const discovery = await describeRemoteReview(f.options);
  assert.ok(discovery.models.some(m => m.id === 'fixture/implementation-only'));
  await assert.rejects(submit(f)); // fixture/model is approved only for source-review
  await assert.rejects(submitRemoteReview({ ...f.input, model: 'fixture/implementation-only' }, f.owner, f.options));
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
  assert.ok((await f.frames()).every(frame => frame.operation === 'describe'));
  const task = await submitRemoteReview({ ...f.input, environment: 'implementation', model: 'fixture/implementation-only' }, f.owner, f.options);
  assert.equal(task.model, 'fixture/implementation-only');
}, { protocol: 2, configureRuntime: runtime => { runtime.environments.implementation.routes.pi = ['fixture/implementation-only']; } }));

for (const mode of ['bad-ro-capability', 'bad-checked-capability', 'bad-purpose', 'bad-profiles']) {
  test(`invalid protocol 2 descriptor ${mode} refuses before source disclosure or intent`, () => executionFixture(async f => {
    await writeFile(f.modePath, mode); await assert.rejects(submit(f));
    assert.deepEqual(await readdir(f.local.controllerRoot), []);
    assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
    assert.deepEqual((await f.frames()).map(frame => frame.operation), ['describe']);
  }));
}

for (const operation of ['prepare', 'admit', 'collect', 'remote-cleanup']) {
  test(`writable protocol 2 lost ${operation} reply retains evidence without replay`, () => executionFixture(async f => {
    let handle;
    if (['prepare', 'admit'].includes(operation)) {
      await writeFile(f.modePath, 'disconnect-' + operation);
      await assert.rejects(submitRemoteReview({ ...f.input, environment: 'implementation' }, f.owner, f.options,
        { onIntent: entry => { handle = entry.task; } }), error => error.message.includes(handle) && error.message.includes('Outcome may be unknown'));
      await writeFile(f.modePath, '');
      const inspection = await inspectRemoteReview(handle, f.options);
      assert.equal(inspection.controller[operation === 'prepare' ? 'preparationDispatch' : 'admissionDispatch'], 'SEND_RECORDED');
    } else {
      handle = (await submit(f)).task; await f.finish(handle);
      if (operation === 'remote-cleanup') await reviewRemoteReview(handle, f.options);
      await writeFile(f.modePath, 'disconnect-' + operation);
      const collect = () => operation === 'collect' ? reviewRemoteReview(handle, f.options)
        : cleanupRemoteReview(handle, { disposition: 'discarded', summary: 'Retained synthetic result.' }, f.options);
      await assert.rejects(collect()); await writeFile(f.modePath, ''); await assert.rejects(collect());
    }
    assert.equal((await f.frames()).filter(frame => frame.operation === operation).length, 1);
    assert.equal(JSON.parse(await readFile(f.rowsPath)).length, operation === 'prepare' ? 0 : 1);
    await assert.rejects(lstat(f.repo + '.worktrees'), { code: 'ENOENT' });
  }));
}
