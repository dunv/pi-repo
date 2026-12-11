// Entire native payload4 over fake SSH and temporary host APIs. No model,
// provider, actual check, daemon, live host approval or activation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, lstat, writeFile, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reviewFixture } from './remote-review-fixture.mjs';
import { describeRemoteReview, submitRemoteReview, inspectRemoteReview, reviewRemoteReview, cleanupRemoteReview, reviseRemoteReview } from '../remote-review.mjs';
import { contract, validateReviewRequest, requestLimit, responseLimit, REVIEW_LIMITS } from '../remote-review-protocol.mjs';
import { checkedCatalog } from '../remote-checked-contract.mjs';
import { digest } from '../core.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { runRemoteCheck } from '../check-runner.mjs';
import { syntheticCheckLauncher, syntheticSystemd, prepareSyntheticChecks, syntheticMode } from './native-check-fixture.mjs';
const fixture = fn => reviewFixture(fn, { protocol: 4 });
const submit = f => submitRemoteReview(f.input, f.owner, f.options);
const cleanup = { disposition: 'discarded', summary: 'Synthetic checked source/results independently reviewed; retained fixture outcome.' };
const absent = p => assert.rejects(lstat(p), { code: 'ENOENT' });

test('native checked INITIAL and ONE FIRST retain complete results, inert mirrors and independently guarded cleanup', () => fixture(async f => {
  const description = await describeRemoteReview(f.options);
  assert.equal(description.checks, true); assert.equal(description.revisionLimit, 1);
  assert.deepEqual(description.models, [{ id: 'evo-x2/qwen3.8:27b', backend: 'pi', model: 'evo-x2/qwen3.8:27b', thinking: ['medium'] }]);
  assert.deepEqual(description.environments.map(e => e.id), ['implementation-checked']);
  assert.deepEqual(description.environments[0].verificationPlans, [{ profile: 'fixture', checks: f.input.checks }]);
  const before = await readFile(join(f.repo, '.git', 'index'));
  const initial = await submit(f), inspection = await inspectRemoteReview(initial.task, f.options);
  assert.equal(inspection.status.phase, 'QUEUED'); assert.equal(inspection.checkStatus.checks[0].outcome.state, 'NOT_RUN');
  assert.equal(inspection.accepted, false);
  const remoteTask = await loadWorkspace(f.runtime, initial.task.slice('remote-review:'.length));
  await writeFile(join(remoteTask.worktree, 'new.bin'), Buffer.from([255, 0, 45]), { mode: 0o700 });
  await unlink(join(remoteTask.worktree, 'new.txt'));
  await f.finish(initial.task);
  const reviewed = await reviewRemoteReview(initial.task, f.options);
  assert.equal(reviewed.collected, true); assert.equal(reviewed.evidenceComplete, true); assert.equal(reviewed.allChecksPassed, false);
  assert.equal(reviewed.checks[0].state, 'NOT_RUN'); assert.equal(reviewed.currentLiveness, 'UNVERIFIED');
  const retained = JSON.parse(await readFile(reviewed.resultFile)); assert.equal(retained.kind, 'remote-checked-initial-result');
  assert.deepEqual(retained.checks[0].artifacts, [null,null,null,null]);
  assert.deepEqual(await readFile(join(reviewed.baseline, 'binary')), Buffer.from([0, 255, 5, 0]));
  assert.deepEqual(await readFile(join(reviewed.current, 'new.bin')), Buffer.from([255, 0, 45]));
  assert.equal(retained.source.baseline.find(f => f.path === 'new.bin').mode, '100755');
  await absent(join(reviewed.current, 'new.txt'));
  assert.equal((await lstat(join(reviewed.current, 'source.txt'))).mode & 0o777, 0o600);
  const revision = await reviseRemoteReview({ task: initial.task, expectedNonce: initial.nonce, expectedFingerprint: reviewed.resultFingerprint,
    model: f.input.model, thinking: f.input.thinking, brief: 'Synthetic FIRST, preserve checked plan.' }, f.options);
  assert.equal(revision.executionHost.id, initial.executionHost.id);
  await writeFile(join(remoteTask.worktree, 'new.bin'), Buffer.from([44, 0, 254]));
  await writeFile(join(remoteTask.worktree, 'first.txt'), 'FIRST own bytes\n', { mode: 0o600 });
  await f.finish(initial.task, 'EXITED', revision.attempt);
  const first = await reviewRemoteReview(initial.task, f.options);
  assert.equal(first.changesRelativeTo, 'previous-result'); assert.equal(first.allChecksPassed, false);
  const firstResult = JSON.parse(await readFile(first.resultFile)); assert.equal(firstResult.kind, 'remote-checked-first-result');
  assert.equal(firstResult.binding.revision.previousFingerprint, retained.fingerprint);
  assert.deepEqual(await readFile(join(first.baseline, 'new.bin')), Buffer.from([255, 0, 45]));
  assert.deepEqual(await readFile(join(first.current, 'new.bin')), Buffer.from([44, 0, 254]));
  assert.equal(await readFile(join(first.current, 'first.txt'), 'utf8'), 'FIRST own bytes\n');
  await assert.rejects(reviseRemoteReview({ task: initial.task, expectedNonce: revision.nonce, expectedFingerprint: first.resultFingerprint,
    model: f.input.model, thinking: f.input.thinking, brief: 'Chaining must refuse.' }, f.options));
  const plan = await cleanupRemoteReview(initial.task, {}, f.options); assert.equal(plan.remote.cleanup, 'NO_PLAN');
  const removed = await cleanupRemoteReview(initial.task, cleanup, f.options);
  assert.equal(removed.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(removed.localCleanup, 'ACKNOWLEDGED');
  for (const p of [...removed.remoteRemoved, ...removed.localRemoved]) await absent(p);
  assert.ok((await lstat(first.resultFile)).isFile()); assert.ok((await lstat(reviewed.resultFile)).isFile());
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), before);
  const frames = await f.frames(); assert.equal(frames.filter(r => r.operation === 'revision-remote-cleanup').length, 1);
}));

test('native checked source-v2 carries approved inert data through INITIAL/FIRST review and two-sided cleanup', () => reviewFixture(async f => {
  const initial = await submit(f); await f.finish(initial.task);
  const review = await reviewRemoteReview(initial.task, f.options), data = '.agents/skills/gitea-ci/SKILL.md';
  assert.equal((JSON.parse(await readFile(review.resultFile))).source.version, 2);
  assert.equal(await readFile(join(review.current, data), 'utf8'), 'Untrusted inert fixture DATA.\n');
  assert.equal((await lstat(join(review.current, data))).mode & 0o777, 0o600);
  const next = await reviseRemoteReview({ task: initial.task, expectedNonce: initial.nonce, expectedFingerprint: review.resultFingerprint,
    model: f.input.model, thinking: f.input.thinking, brief: 'Preserve inert data exactly.' }, f.options);
  await f.finish(initial.task, 'EXITED', next.attempt);
  const first = await reviewRemoteReview(initial.task, f.options);
  assert.equal(await readFile(join(first.current, data), 'utf8'), 'Untrusted inert fixture DATA.\n');
  assert.equal((await cleanupRemoteReview(initial.task, cleanup, f.options)).remoteCleanupDispatch, 'ACKNOWLEDGED');
}, { protocol: 4, checkedSourcePolicy: { version: 1, inertAgentFiles: ['.agents/skills/gitea-ci/SKILL.md'] },
  prepareSource: async f => { await mkdir(join(f.repo, '.agents/skills/gitea-ci'), { recursive: true, mode: 0o700 });
    await writeFile(join(f.repo, '.agents/skills/gitea-ci/SKILL.md'), 'Untrusted inert fixture DATA.\n', { mode: 0o700 }); } }));

test('native checked pass/failure and full 1MiB logs survive FIRST, indexed reads and compact two-sided cleanup fences', () => reviewFixture(async f => {
  const initial = await submit(f); await f.finish(initial.task);
  const id = initial.task.slice('remote-review:'.length), scopes = { observeScopes: async () => ({ executionHost: f.options.transport.expectedHost, scopes: [] }) };
  const passed = await runRemoteCheck(f.runtimePath, { task: id, attempt: null, index: 0, nonce: randomUUID() }, scopes);
  assert.equal(passed.passed, true);
  const logs = await inspectRemoteReview(initial.task, f.options, { logs: true, checkIndex: 0, limit: 16 });
  assert.equal(logs.task, initial.task); assert.equal(logs.log.text, 'I'.repeat(16));
  assert.equal(logs.log.size, 1024 * 1024); assert.equal(logs.checks[0].outcome.passed, true);
  const reviewed = await reviewRemoteReview(initial.task, f.options);
  assert.equal(reviewed.evidenceComplete, true); assert.equal(reviewed.allChecksPassed, true); assert.equal(reviewed.accepted, false);
  assert.equal((await readFile(join(reviewed.mirror, 'checks/0/output.log'))).length, 1024 * 1024);
  const revision = await reviseRemoteReview({ task: initial.task, expectedNonce: initial.nonce, expectedFingerprint: reviewed.resultFingerprint,
    model: f.input.model, thinking: f.input.thinking, brief: 'Own FIRST check outcome, not inherited INITIAL pass.' }, f.options);
  await f.finish(initial.task, 'EXITED', revision.attempt);
  await writeFile(syntheticMode(f), JSON.stringify({ char: 'F', code: 17 }));
  const failed = await runRemoteCheck(f.runtimePath, { task: id, attempt: revision.attempt, index: 0, nonce: randomUUID() }, scopes);
  assert.equal(failed.state, 'COMPLETE'); assert.equal(failed.code, 17); assert.equal(failed.passed, false);
  const firstLogs = await inspectRemoteReview(initial.task, f.options, { logs: true, checkIndex: 0, offset: 0, limit: 16 });
  assert.equal(firstLogs.task, initial.task); assert.equal(firstLogs.log.text, 'F'.repeat(16));
  const first = await reviewRemoteReview(initial.task, f.options);
  assert.equal(first.evidenceComplete, true); assert.equal(first.allChecksPassed, false); assert.equal(first.checks[0].code, 17);
  assert.equal((await readFile(join(first.mirror, 'checks/0/output.log'))).length, 1024 * 1024);
  assert.ok((await lstat(first.resultFile)).size > 1024 * 1024);
  const removed = await cleanupRemoteReview(initial.task, cleanup, f.options);
  assert.equal(removed.remoteCleanupDispatch, 'ACKNOWLEDGED');
  const fence = JSON.parse(await readFile(join(f.options.controllerRoot, '.locks', `controller-revision-remote-cleanup-${id}.json`)));
  assert.ok(fence.requestBytes > 2 * 1024 * 1024);
  assert.equal(Object.hasOwn(fence.request, 'result'), false); assert.equal(Object.hasOwn(fence.request, 'previous'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(fence)) < 8192);
  assert.ok((await lstat(first.resultFile)).isFile()); assert.ok((await lstat(reviewed.resultFile)).isFile());
}, { protocol: 4, checkedLauncher: syntheticCheckLauncher, checkedSystemd: syntheticSystemd, prepareRuntime: prepareSyntheticChecks }));

test('checked catalog rejects local source/check mismatch before any host mutation or allocation', () => fixture(async f => {
  for (const changes of [{ profile: 'unknown' }, { checks: [] }, { checks: [{ kind: 'test', targets: ['//other:test'] }] },
    { repo: f.repo + '/nested' }, { environment: 'implementation', profile: undefined, checks: [] }]) {
    await assert.rejects(submitRemoteReview({ ...f.input, ...changes }, f.owner, f.options));
  }
  assert.equal((await f.frames()).filter(r => ['prepare','admit'].includes(r.operation)).length, 0);
  for (const mutate of [v => v.checked.executionUid = -1, v => v.checked.policy.sha256 = '0'.repeat(64),
    v => v.checked.profiles[0].verification.prepared = { version: 1 }, v => v.checked.profiles[0].sourcePolicy.inertAgentFiles = ['.agents/evil'],
    v => v.checked.profiles.push(v.checked.profiles[0])]) {
    const cfg = structuredClone(f.config.executionContract); mutate(cfg); assert.throws(() => contract(cfg));
  }
}));

for (const operation of ['prepare','admit','collect','remote-cleanup']) test(`checked lost ${operation} reply retains one-shot evidence without resend`, () => fixture(async f => {
  let handle;
  if (['prepare','admit'].includes(operation)) {
    await writeFile(f.modePath, 'disconnect-' + operation);
    await assert.rejects(submitRemoteReview(f.input, f.owner, f.options, { onIntent: e => { handle = e.task; } }));
  } else {
    handle = (await submit(f)).task; await f.finish(handle);
    if (operation === 'remote-cleanup') await reviewRemoteReview(handle, f.options);
    await writeFile(f.modePath, 'disconnect-' + operation);
    await assert.rejects(operation === 'collect' ? reviewRemoteReview(handle, f.options) : cleanupRemoteReview(handle, cleanup, f.options));
    await writeFile(f.modePath, '');
    await assert.rejects(operation === 'collect' ? reviewRemoteReview(handle, f.options) : cleanupRemoteReview(handle, cleanup, f.options));
  }
  assert.ok(handle); assert.equal((await f.frames()).filter(r => r.operation === operation).length, 1);
  const inspection = await inspectRemoteReview(handle, f.options); assert.equal(inspection.recovery, 'INSPECT_ONLY');
}));

test('collection cannot self-approve a different admitted task plan, even with a recomputed checked fingerprint', () => fixture(async f => {
  const task = await submit(f); await f.finish(task.task);
  await writeFile(f.modePath, 'wrong-checked-plan');
  await assert.rejects(reviewRemoteReview(task.task, f.options));
  await writeFile(f.modePath, '');
  await assert.rejects(reviewRemoteReview(task.task, f.options));
  assert.equal((await f.frames()).filter(r => r.operation === 'collect').length, 1);
}));

test('checked discovery refuses unqualified model/auth routes before any mutation', () => reviewFixture(async f => {
  await assert.rejects(describeRemoteReview(f.options));
  assert.equal((await f.frames()).filter(f => f.operation !== 'describe').length, 0);
}, { protocol: 4, configureRuntime: r => { r.environments['implementation-checked'].routes.claude = ['claude-sonnet-4-6']; } }));

test('checked framing binds independently retained envelopes; old protocol limits and schemas remain unchanged', () => fixture(async f => {
  const c = f.config.executionContract, task = randomUUID(), nonce = randomUUID(), previous = { fingerprint: 'f'.repeat(64) };
  const payload = { task, attempt: randomUUID(), nonce, expectedHost: f.options.transport.expectedHost, expectedNonce: randomUUID(),
    expectedFingerprint: previous.fingerprint, plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'data only' }, previous };
  const frame = { protocol: 4, requestId: randomUUID(), operation: 'revision-prepare', expectedHost: payload.expectedHost, contract: c,
    requestHash: digest(JSON.stringify(payload)), payload };
  assert.equal(validateReviewRequest(frame), frame);
  const old = { ...frame, protocol: 3, contract: { ...c, protocol: 3 } }; delete old.contract.checked;
  assert.throws(() => validateReviewRequest(old));
  assert.equal(requestLimit('remote-cleanup', 3), 8192); assert.equal(responseLimit('collect', 3), REVIEW_LIMITS.response);
  assert.ok(requestLimit('revision-remote-cleanup', 4) >= 240 * 1024 * 1024);
  assert.ok(responseLimit('collect', 4) >= 120 * 1024 * 1024);
  assert.equal(checkedCatalog(c.checked, c.policySha256).profiles[0].id, 'fixture');
}));
