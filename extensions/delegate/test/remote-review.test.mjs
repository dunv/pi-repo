// Entire remote source-review workflow via fake SSH + real temporary host APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reviewFixture } from './remote-review-fixture.mjs';
import { remoteReviewConfiguration, describeRemoteReview, submitRemoteReview, inspectRemoteReview, reviewRemoteReview, cleanupRemoteReview } from '../remote-review.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { requestRemoteReview } from '../remote-review-client.mjs';
import { validateReviewRequest, REVIEW_LIMITS, boundedReviewInput } from '../remote-review-protocol.mjs';
import { handleRemoteReviewInput, loadRemoteReviewContext } from '../remote-review-host.mjs';
import { digest } from '../core.mjs';
import { Readable } from 'node:stream';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const submit = (f, options = {}) => submitRemoteReview(f.input, f.owner, f.options, options);
const taskId = handle => handle.slice('remote-review:'.length);

test('source-review vertical path: discovery -> frozen source -> queue -> status/log -> inert local review -> two-sided cleanup', () => reviewFixture(async f => {
  const source = await readFile(join(f.repo, 'source.txt')), index = await readFile(join(f.repo, '.git', 'index'));
  const descriptor = await describeRemoteReview(f.options);
  assert.equal(descriptor.environment, 'source-review'); assert.equal(descriptor.interfaceVersion, 2); assert.equal(descriptor.checks, false); assert.equal(descriptor.revisions, false);
  assert.deepEqual(descriptor.models.map(m => m.id), ['fixture/model', 'claude-code/claude-sonnet-4-6']);
  const entries = [], result = await submit(f, { onIntent: entry => entries.push(entry) });
  assert.match(result.task, /^remote-review:/); assert.equal(entries.length, 1); assert.equal(entries[0].task, result.task);
  assert.equal(result.status.phase, 'QUEUED'); assert.equal(result.accepted, false); assert.equal(result.fallback, false);
  const task = await loadWorkspace(f.runtime, taskId(result.task)); assert.equal(task.environment, 'source-review');
  assert.equal(task.execution.capabilities.source, 'read-only'); assert.equal(task.execution.capabilities.checks, false);
  assert.equal(task.owner.file, undefined); assert.equal(task.executionHost.id, f.input.executionHost);
  const queued = await reviewRemoteReview(result.task, f.options); assert.equal(queued.collected, false); assert.equal(queued.status.phase, 'QUEUED');
  assert.equal((await f.frames()).filter(r => r.operation === 'collect').length, 0);
  await f.finish(result.task);
  const logs = await inspectRemoteReview(result.task, f.options, { logs: true, limit: 16 }); assert.equal(logs.log.text, Buffer.from('UNTRUSTED log bytes').subarray(-16).toString());
  assert.equal(logs.status.phase, 'EXITED'); assert.equal(logs.accepted, false);
  const review = await reviewRemoteReview(result.task, f.options); assert.equal(review.collected, true); assert.equal(review.statusIsHistorical, true);
  assert.equal(review.result, undefined); assert.ok(JSON.stringify(review).length < 8192); assert.equal(review.diffViewerAvailable, false);
  assert.deepEqual(await readFile(join(review.current, 'source.txt')), source); assert.deepEqual(await readFile(join(review.baseline, 'source.txt')), source);
  assert.equal(await readFile(review.artifacts.find(a => a.name === 'report.md').path, 'utf8'), 'UNTRUSTED fixture report; no model executed.');
  assert.equal((await reviewRemoteReview(result.task, f.options)).resultFingerprint, review.resultFingerprint);
  assert.equal((await f.frames()).filter(r => r.operation === 'collect').length, 1);
  await absent(join(review.mirror, '.git')); await absent(f.repo + '.worktrees');
  const inspected = await cleanupRemoteReview(result.task, {}, f.options); assert.equal(inspected.remote.cleanup, 'NO_PLAN'); assert.equal(inspected.recovery, 'INSPECT_ONLY');
  const cleanup = { disposition: 'discarded', summary: 'Reviewed fixture evidence and retained outcome in main session.' };
  const removed = await cleanupRemoteReview(result.task, cleanup, f.options);
  assert.equal(removed.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(removed.localCleanup, 'ACKNOWLEDGED'); assert.equal(removed.controllerEvidenceRetained, true);
  for (const p of [...removed.remoteRemoved, removed.localRemoved]) await absent(p);
  assert.ok((await lstat(review.resultFile)).isFile()); assert.ok((await lstat(f.task.worktree)).isDirectory());
  assert.deepEqual(await readFile(join(f.repo, 'source.txt')), source); assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index);
  await cleanupRemoteReview(result.task, cleanup, f.options); assert.equal((await f.frames()).filter(r => r.operation === 'remote-cleanup').length, 1);
  const historical = await reviewRemoteReview(result.task, f.options); assert.equal(historical.mirrorState, 'CLEANUP_ACKNOWLEDGED');
  assert.equal(historical.current, null); assert.equal(historical.reviewFile, null); assert.equal(historical.artifacts[0].path, null);
  await assert.rejects(cleanupRemoteReview(result.task, { ...cleanup, summary: 'changed' }, f.options));
  const frames = await f.frames();
  for (const frame of frames) {
    for (const flag of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'IdentityAgent=none', 'ForwardAgent=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ControlMaster=no']) assert.ok(frame.args.includes(flag));
    assert.equal(frame.env.SSH_AUTH_SOCK, undefined); assert.equal(frame.env.PI_DELEGATE_RUNTIME, undefined);
    assert.equal(frame.args.at(-1), "'/immutable/fixed-review-runner' '/private/remote-review-operator.json'");
    assert.ok(!frame.args.some(a => a.includes(f.input.brief) || a.includes(task.id)));
  }
}));

for (const operation of ['prepare', 'admit', 'collect', 'remote-cleanup']) {
  test(`lost ${operation} reply never resends, migrates, fabricates completion or loses the local task handle`, () => reviewFixture(async f => {
    let handle;
    if (['prepare', 'admit'].includes(operation)) {
      await writeFile(f.modePath, 'disconnect-' + operation);
      await assert.rejects(submit(f, { onIntent: entry => { handle = entry.task; } }), error => error.message.includes(handle)
        && error.message.includes('Outcome may be unknown') && !error.message.includes('before dispatch') && !error.message.includes('PRIVATE_'));
      await writeFile(f.modePath, '');
      const inspection = await inspectRemoteReview(handle, f.options);
      assert.equal(inspection.controller[operation === 'prepare' ? 'preparationDispatch' : 'admissionDispatch'], 'SEND_RECORDED');
      assert.equal(inspection.accepted, false);
      if (operation === 'prepare') assert.equal(inspection.remotePreparation.preparation, 'PREPARED');
    } else {
      handle = (await submit(f)).task; await f.finish(handle);
      if (operation === 'remote-cleanup') await reviewRemoteReview(handle, f.options);
      await writeFile(f.modePath, 'disconnect-' + operation);
      if (operation === 'collect') await assert.rejects(reviewRemoteReview(handle, f.options));
      else await assert.rejects(cleanupRemoteReview(handle, { disposition: 'discarded', summary: 'Retained result.' }, f.options));
      await writeFile(f.modePath, '');
      if (operation === 'collect') await assert.rejects(reviewRemoteReview(handle, f.options));
      else await assert.rejects(cleanupRemoteReview(handle, { disposition: 'discarded', summary: 'Retained result.' }, f.options));
    }
    assert.equal((await f.frames()).filter(r => r.operation === operation).length, 1);
    const queue = JSON.parse(await readFile(f.rowsPath)); assert.equal(queue.length, operation === 'prepare' ? 0 : 1);
    await absent(f.repo + '.worktrees');
  }));
}

test('malformed owner metadata fails before handshake, handle allocation or controller/remote mutation', () => reviewFixture(async f => {
  for (const patch of [{ session: 'bad/id' }, { session: '' }, { session: 'a'.repeat(257) }, { name: 7 }, { name: 'line\nbreak' }]) {
    await assert.rejects(submitRemoteReview(f.input, { ...f.owner, ...patch }, f.options), error =>
      error.code === 'INVALID_OWNER_BEFORE_SUBMISSION' && !error.message.includes('remote-review:'));
  }
  assert.deepEqual(await f.frames(), []); assert.deepEqual(await readdir(f.local.controllerRoot), []);
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

test('local source failure reports no mutation dispatch by this call, without fabricating a retained task or exposing errors', () => reviewFixture(async f => {
  await writeFile(join(f.repo, '.agents'), 'unsupported agent control input');
  await assert.rejects(submit(f), error => error.message.includes('failed before dispatch')
    && error.message.includes('No remote preparation/admission was attempted by this call')
    && !error.message.includes('Outcome may be unknown') && !error.message.includes('task retained'));
  assert.ok((await f.frames()).every(r => r.operation === 'describe'));
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
  assert.deepEqual((await readdir(f.local.controllerRoot)).filter(n => n !== '.locks'), []);
}));

test('local handoff failure retains a complete local intent but never attempts remote preparation/admission', () => reviewFixture(async f => {
  let handle;
  await assert.rejects(submit(f, { onIntent: entry => { handle = entry.task; throw new Error('PRIVATE_HANDOFF_ERROR'); } }), error =>
    error.message.includes(handle) && error.message.includes('failed before dispatch') && !error.message.includes('PRIVATE_'));
  assert.ok((await lstat(join(f.local.controllerRoot, taskId(handle), 'intent-complete.json'))).isFile());
  assert.ok((await f.frames()).every(r => r.operation === 'describe'));
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
  const inspected = await inspectRemoteReview(handle, f.options);
  assert.equal(inspected.controller.localIntent, 'READY');
  assert.equal(inspected.controller.preparationDispatch, 'NOT_CLAIMED');
  assert.equal(inspected.controller.admissionDispatch, 'NOT_CLAIMED');
}));

test('unsupported environment/route/host/checks never creates an intent or submits work', () => reviewFixture(async f => {
  for (const patch of [{ environment: 'implementation' }, { checks: [{ kind: 'test', targets: ['anything'] }] }, { profile: 'fixture' },
    { executionHost: 'foreign' }, { model: 'other/model' }, { backend: 'claude' }, { thinking: 'guess' }]) {
    await assert.rejects(submitRemoteReview({ ...f.input, ...patch }, f.owner, f.options));
  }
  assert.deepEqual((await readdir(f.local.controllerRoot)).filter(n => n !== '.locks'), []);
  assert.ok((await f.frames()).every(f => f.operation === 'describe')); assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

for (const mode of ['wrong-host', 'wrong-contract', 'wrong-request', 'wrong-request-hash', 'wrong-protocol', 'invalid-json', 'oversize']) {
  test(`handshake ${mode} refuses before source disclosure or local task creation`, () => reviewFixture(async f => {
    await writeFile(f.modePath, mode); await assert.rejects(submit(f), error => !error.message.includes('PRIVATE_') && (mode !== 'oversize' || error.code === 'UNAVAILABLE'));
    assert.deepEqual((await f.frames()).map(r => r.operation), ['describe']); assert.deepEqual(await readdir(f.local.controllerRoot), []);
  }));
}

test('changed runtime/policy pins and agent controls refuse without bypass or local fallback', () => reviewFixture(async f => {
  await writeFile(join(f.repo, '.agents'), 'unsupported agent control input');
  await assert.rejects(submit(f)); assert.ok((await f.frames()).every(r => r.operation === 'describe'));
  await rm(join(f.repo, '.agents'));
  const bytes = await readFile(f.runtimePath); await writeFile(f.runtimePath, bytes + '\n');
  await assert.rejects(describeRemoteReview(f.options)); await writeFile(f.runtimePath, bytes);
  await writeFile(f.runtime.environments['source-review'].policy.path, '{}'); await assert.rejects(describeRemoteReview(f.options));
  assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
}));

test('endpoint refuses implementation admission/collection/cleanup even with authenticated task identity', () => reviewFixture(async f => {
  const p = { task: f.task.id, expectedHost: f.task.executionHost, expectedNonce: f.task.nonce };
  await assert.rejects(requestRemoteReview(f.options.transport, f.options.executionContract, 'collect', p));
  await assert.rejects(requestRemoteReview(f.options.transport, f.options.executionContract, 'remote-cleanup', { ...p,
    expectedFingerprint: (await f.collect()).fingerprint, disposition: 'discarded', summary: 'Wrong endpoint purpose.' }));
  assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('private explicit configuration is mandatory, and changing pins blocks access to old controller handles', () => reviewFixture(async f => {
  assert.equal(await remoteReviewConfiguration(undefined, f.local.options.runtime), null);
  await writeFile(f.configPath, JSON.stringify({ ...f.config, enabled: false })); await assert.rejects(remoteReviewConfiguration(f.configPath, f.local.options.runtime));
  await writeFile(f.configPath, JSON.stringify(f.config)); const task = (await submit(f)).task;
  const options = { ...f.options, executionContract: { ...f.options.executionContract, sourceRevision: 'b'.repeat(40) } };
  await assert.rejects(inspectRemoteReview(task, options)); await assert.rejects(reviewRemoteReview(task, options));
  assert.equal((await f.frames()).filter(r => r.operation === 'admit').length, 1);
}));

for (const phase of ['RUNNING', 'UNKNOWN', 'KILLED']) {
  test(`${phase} remains authoritative remote evidence, never automatic worker success or replay permission`, () => reviewFixture(async f => {
    const task = await submit(f); await f.finish(task.task, phase);
    const result = await reviewRemoteReview(task.task, f.options); assert.equal(result.status.phase, phase); assert.equal(result.accepted, false);
    assert.equal(result.workerSuccess, undefined); assert.equal(result.status.exitCode, undefined);
    assert.equal(result.collected, phase === 'KILLED');
    assert.equal((await f.frames()).filter(r => r.operation === 'collect').length, phase === 'KILLED' ? 1 : 0);
  }));
}

test('fixed endpoint private approval/configuration loads without contacting a model or backend, and disabled approval refuses', () => reviewFixture(async f => {
  const path = join(f.dir, 'endpoint.json'), cfg = { protocol: 1, enabled: true, runtime: f.runtimePath,
    pueue: { binary: '/fixture/pueue', config: '/fixture/pueue.yml', data: join(f.dir, 'pueue-data'), namespace: f.task.namespace,
      home: f.runtime.home, path: process.env.PATH }, contract: f.options.executionContract, protectedSessionFiles: [] };
  await writeFile(path, JSON.stringify(cfg), { mode: 0o600 }); const ctx = await loadRemoteReviewContext(path);
  const request = { protocol: 1, requestId: randomUUID(), operation: 'describe', expectedHost: f.task.executionHost,
    contract: f.options.executionContract, requestHash: digest('{}'), payload: {} };
  const response = JSON.parse(await handleRemoteReviewInput(JSON.stringify(request), () => ctx)); assert.equal(response.ok, true);
  assert.equal(response.result.readinessVerified, false); assert.deepEqual(await f.frames(), []);
  for (const patch of [{ enabled: false }, { protocol: 3 }, { protectedSessionFiles: ['relative'] }]) {
    await writeFile(path, JSON.stringify({ ...cfg, ...patch })); await assert.rejects(loadRemoteReviewContext(path));
  }
  for (const operation of ['revise', 'shell', 'implementation']) assert.throws(() => validateReviewRequest({ ...request, operation }));
  assert.throws(() => validateReviewRequest({ ...request, operation: 'prepare', payload: { task: randomUUID(), nonce: randomUUID(), expectedHost: request.expectedHost,
    plan: { environment: 'implementation', checks: [] } } }));
}));

test('old/malformed/oversized wire inputs refuse before context load; source-review protocol never accepts revisions or checks', async () => {
  let calls = 0;
  for (const text of ['{}', 'null', '{"protocol":3}', 'PRIVATE_INVALID_JSON']) {
    const result = JSON.parse(await handleRemoteReviewInput(text, () => { calls++; })); assert.equal(result.ok, false); assert.equal(result.error, 'UNAVAILABLE');
    assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
  }
  assert.equal(calls, 0);
  await assert.rejects(boundedReviewInput(Readable.from(['0123456789']), 9));
  assert.equal(REVIEW_LIMITS.control, 1024 * 1024);
  await assert.rejects(loadRemoteReviewContext('/missing/not-configured'));
});
