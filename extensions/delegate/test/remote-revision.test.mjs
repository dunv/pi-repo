// Temporary files/Git/fences; fake read-only backend. No worker or queue actions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm, lstat, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { prepareRemoteRevision, inspectRemoteRevision } from '../remote-revision.mjs';
import { revisionClaimDirectory, reserveRevisionAttempt, REVISION_INTENT, REVISION_COMPLETE } from '../remote-revision-records.mjs';
import { assertAdmissionLaunch, COMPLETE } from '../admission-records.mjs';
import { PREP_COMPLETE } from '../preparation-records.mjs';
import { cleanupRemoteWorkspace } from '../remote-cleanup.mjs';
import { withTaskLock } from '../lock.mjs';
import { json, prepareRevision } from '../core.mjs';
import { scopedRun } from '../scope.mjs';
import { run } from '../run.mjs';

async function fixture(fn, enabled = true) {
  return resultFixture(async f => {
    const result = await f.collect(), input = { task: f.task.id, attempt: randomUUID(), nonce: randomUUID(), expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: result.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Explicit first follow-up in the SAME temporary remote workspace.' } };
    await fn({ ...f, result, input, claims: revisionClaimDirectory(f.runtime, f.task.id),
      directory: join(f.task.directory, 'revisions', input.attempt),
      prepare: (req = input, options = {}) => prepareRemoteRevision(f.runtimePath, req, { observe: f.observe, ...options }),
      inspect: (req = { task: f.task.id, expectedHost: f.task.executionHost }) => inspectRemoteRevision(f.runtimePath, req) });
  }, { revisionPreparation: enabled });
}
const absent = async path => assert.rejects(lstat(path), { code: 'ENOENT' });
const claimed = f => { try { readFileSync(join(f.claims, f.input.attempt + '.json')); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };

test('prepares exact first-follow-up plan without changing initial task/receipt/brief/source/index/workspace/output or admitting work', () => fixture(async f => {
  const taskBytes = await readFile(join(f.task.directory, 'task.json')), brief = await readFile(join(f.task.directory, 'brief.md'));
  const initialReceipt = await readFile(join(f.task.directory, COMPLETE)), originalIndex = await readFile(join(f.repo, '.git', 'index'));
  const identity = await lstat(f.task.worktree), head = f.remoteGit('rev-parse', 'HEAD'), backend = structuredClone(f.rows);
  await mkdir(join(f.task.directory, 'build-output')); await writeFile(join(f.task.directory, 'build-output', 'keep'), 'reuse');
  const result = await f.prepare(); assert.equal(result.workerAdmitted, false); assert.equal(result.admissionRequired, true); assert.equal(result.accepted, false);
  assert.equal(result.revisionPreparation, 'PREPARED'); assert.equal(result.previousNonce, f.task.nonce);
  const plan = await json(join(f.directory, 'attempt.json'));
  assert.equal(plan.expectedFingerprint, f.result.verificationFingerprint); assert.equal(plan.remoteRevisionPreparation, 1);
  assert.equal(await readFile(join(f.directory, 'brief.md'), 'utf8'), f.input.plan.brief);
  assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), taskBytes);
  assert.deepEqual(await readFile(join(f.task.directory, 'brief.md')), brief); assert.deepEqual(await readFile(join(f.task.directory, COMPLETE)), initialReceipt);
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), originalIndex); assert.equal(f.remoteGit('rev-parse', 'HEAD'), head);
  assert.equal((await lstat(f.task.worktree)).ino, identity.ino); assert.equal(await readFile(join(f.task.directory, 'build-output', 'keep'), 'utf8'), 'reuse');
  assert.deepEqual(f.rows, backend);
  const inspected = await f.inspect(); assert.equal(inspected.recordStage, 'PREPARATION_RECORDED'); assert.equal(inspected.runtimeMatches, true);
  assert.equal(inspected.nonce, f.input.nonce); assert.equal(inspected.attemptReserved, true); assert.equal(inspected.nonceReserved, true);
  assert.equal(inspected.workerAdmitted, false); assert.equal(inspected.recovery, 'INSPECT_ONLY');
  for (const req of [f.input, { ...f.input, nonce: randomUUID() }, { ...f.input, attempt: randomUUID(), nonce: randomUUID() }]) await assert.rejects(f.prepare(req), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(assertAdmissionLaunch(f.task, f.runtimePath, f.runtime), /Remote revision/);
  await assert.rejects(scopedRun(f.runtimePath, f.task.id), /Remote revision/);
  await assert.rejects(scopedRun(f.runtimePath, f.task.id, f.input.attempt), /Remote revision/);
  await assert.rejects(run(f.runtimePath, f.task.id, f.input.attempt), /Remote revision/);
  await assert.rejects(f.collect(), /Remote revision/);
  await assert.rejects(prepareRevision(f.task, {}, f.runtime), /future remote revision/);
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost, expectedNonce: f.task.nonce,
    expectedFingerprint: f.result.fingerprint, disposition: 'discarded', summary: 'Unsupported pending revision must be retained.' }, { observe: f.observe }), /Remote revision/);
}));

test('an unexpected permanent revision claim also blocks an already-closing initial cleanup plan', () => fixture(async f => {
  const request = { task: f.task.id, expectedHost: f.task.executionHost, expectedNonce: f.task.nonce,
    expectedFingerprint: f.result.fingerprint, disposition: 'discarded', summary: 'Temporary closing fixture only.' };
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, request, { observe: f.observe, guard: () => {
    try { readFileSync(join(f.task.directory, 'remote-cleanup-closing.json')); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    throw new Error('fixture pause after closing');
  } }), /pause after closing/);
  await mkdir(f.claims, { mode: 0o700 }); await writeFile(join(f.claims, f.input.attempt + '.json'), '{}', { mode: 0o600 });
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, request, { observe: f.observe }), /Remote revision/);
  assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('the explicitly selected native Claude route/effort is frozen without provider calls or a model fallback', () => fixture(async f => {
  const req = { ...f.input, plan: { ...f.input.plan, backend: 'claude', model: 'claude-sonnet-4-6', thinking: 'medium' } };
  await f.prepare(req); const plan = await json(join(f.directory, 'attempt.json'));
  assert.equal(plan.backend, 'claude'); assert.equal(plan.model, req.plan.model); assert.equal(plan.thinking, 'medium');
  assert.equal((await json(join(f.task.directory, 'task.json'))).model, f.task.model);
}));

test('preflight refuses stale/wrong identities, routes, effort and extra scope before any claim or revision payload', () => fixture(async f => {
  const changes = [r => { r.expectedHost.id = 'foreign'; }, r => { r.expectedNonce = randomUUID(); }, r => { r.expectedFingerprint = '0'.repeat(64); },
    r => { r.plan.model = 'fixture/not-approved'; }, r => { r.plan.backend = 'automatic'; }, r => { r.plan.thinking = 'guess'; },
    r => { r.plan.brief = ''; }, r => { r.plan.checks = []; }, r => { r.plan.environment = 'implementation-checked'; }, r => { r.attempt = r.task; }];
  for (const change of changes) { const req = structuredClone(f.input); change(req); await assert.rejects(f.prepare(req)); }
  const policyPath = f.task.execution.policy.path, policy = await readFile(policyPath);
  await writeFile(policyPath, policy + '\n'); await assert.rejects(f.prepare()); await writeFile(policyPath, policy);
  await absent(join(f.task.directory, 'revisions'));
  assert.deepEqual(await readdir(f.claims).catch(e => { if (e.code === 'ENOENT') return []; throw e; }), []);
}));

test('requires a new opt-in present in the original runtime seal; cannot upgrade an old task or reuse a local approval', () => fixture(async f => {
  await assert.rejects(f.prepare());
  const runtime = JSON.parse(await readFile(f.runtimePath, 'utf8')); runtime.remoteRevisionPreparationProtocol = 1;
  await writeFile(f.runtimePath, JSON.stringify(runtime)); await assert.rejects(f.prepare());
  await absent(join(f.task.directory, 'revisions')); await absent(f.claims);
}, false));

test('busy/uncertain backend, missing original bindings and a cleanup plan block preparation', () => fixture(async f => {
  await withTaskLock(f.runtime, f.task.id, true, async () => { await assert.rejects(f.prepare(), /UNAVAILABLE/); });
  for (const phase of ['QUEUED', 'RUNNING', 'LOCKED', 'UNKNOWN', 'ADMISSION_UNKNOWN']) { f.rows[0].phase = phase; await assert.rejects(f.prepare()); }
  f.rows[0].phase = 'EXITED';
  for (const name of [COMPLETE, PREP_COMPLETE]) {
    const path = join(f.task.directory, name), original = await readFile(path); await rm(path); await assert.rejects(f.prepare()); await writeFile(path, original, { mode: 0o600 });
  }
  await writeFile(join(f.task.directory, 'remote-cleanup.json'), '{}', { mode: 0o600 }); await assert.rejects(f.prepare());
  await absent(f.claims);
}));

test('cancellation before claim never burns the attempt; canonical input is copied before async work', () => fixture(async f => {
  await assert.rejects(f.prepare(f.input, { guard: () => { throw new Error('cancel'); } }));
  await absent(f.claims);
  const task = f.input.task, nonce = f.input.nonce, attempt = f.input.attempt, brief = f.input.plan.brief;
  const prepared = await f.prepare(f.input, { guard: () => { f.input.task = randomUUID(); f.input.nonce = randomUUID(); f.input.plan.brief = 'mutated'; } });
  assert.equal(prepared.task, task); assert.equal(prepared.nonce, nonce); assert.equal(prepared.attempt, attempt);
  assert.equal(await readFile(join(f.directory, 'brief.md'), 'utf8'), brief);
}));

test('failure after intent retains uncertainty, never repeats preparation or lets initial launch/collection resume', () => fixture(async f => {
  let afterClaim = false;
  await assert.rejects(f.prepare(f.input, { observe: async () => {
    if (claimed(f)) { afterClaim = true; throw new Error('backend disconnected after claim'); }
    return f.observe();
  } }), e => e.code === 'PREPARATION_UNKNOWN');
  assert.equal(afterClaim, true);
  const inspection = await f.inspect(); assert.equal(inspection.recordStage, 'INTENT_RECORDED'); assert.equal(inspection.revisionPreparation, 'UNCERTAIN');
  await absent(join(f.directory, REVISION_COMPLETE)); await assert.rejects(f.prepare(), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(f.collect(), /Remote revision/); await assert.rejects(assertAdmissionLaunch(f.task, f.runtimePath, f.runtime), /Remote revision/);
  assert.ok((await lstat(join(f.directory, REVISION_INTENT))).isFile());
}));

test('global attempt collision and scratch loss retain inspectable permanent claim without replay or invented intent', () => fixture(async f => {
  await reserveRevisionAttempt(f.runtime, f.input.attempt);
  await assert.rejects(f.prepare(), e => e.code === 'PREPARATION_UNKNOWN');
  const inspection = await f.inspect(); assert.equal(inspection.recordStage, 'CLAIM_RECORDED'); assert.equal(inspection.runtimeMatches, null);
  assert.equal(inspection.attemptReserved, true); assert.equal(inspection.nonceReserved, false);
  await rm(f.task.directory, { recursive: true });
  assert.equal((await f.inspect()).revisionPreparation, 'UNCERTAIN'); await assert.rejects(f.prepare());
  await absent(f.task.directory);
}));

test('concurrent controllers create exactly one candidate, and reused nonce fences never imply ownership', () => fixture(async f => {
  const results = await Promise.allSettled([f.prepare(), f.prepare()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.deepEqual(await readdir(f.claims), [f.input.attempt + '.json']);
}));

test('a preparation-nonce collision retains a claim-only transaction, not fabricated readiness or permission to replay', () => fixture(async f => {
  const original = await json(join(f.task.directory, 'preparation-intent.json'));
  const req = { ...f.input, nonce: original.nonce };
  await assert.rejects(f.prepare(req), e => e.code === 'PREPARATION_UNKNOWN');
  const inspection = await f.inspect(); assert.equal(inspection.recordStage, 'CLAIM_RECORDED'); assert.equal(inspection.nonceReserved, true);
  assert.equal(inspection.revisionPreparation, 'UNCERTAIN'); assert.equal(inspection.workerAdmitted, false);
  await absent(f.directory); await assert.rejects(f.prepare(req), e => e.code === 'ALREADY_CLAIMED');
}));

test('source changes at post-claim idle recheck block the complete marker, not source snapshot repair', () => fixture(async f => {
  await assert.rejects(f.prepare(f.input, { observe: async () => {
    if (claimed(f)) await writeFile(join(f.task.worktree, 'source.txt'), 'concurrent source edit');
    return f.observe();
  } }), e => e.code === 'PREPARATION_UNKNOWN');
  await absent(join(f.directory, REVISION_COMPLETE)); assert.equal((await f.inspect()).revisionPreparation, 'UNCERTAIN');
  assert.equal(await readFile(join(f.task.worktree, 'source.txt'), 'utf8'), 'concurrent source edit');
}));

test('inspection binds task/host/attempt/nonce and rejects corrupt claims, artifacts or missing fences', () => fixture(async f => {
  await f.prepare();
  const bytes = await readFile(f.runtimePath), runtime = JSON.parse(bytes); runtime.workerSlice = 'changed.slice';
  await writeFile(f.runtimePath, JSON.stringify(runtime)); assert.equal((await f.inspect()).runtimeMatches, false); await writeFile(f.runtimePath, bytes);
  for (const req of [{ task: f.task.id, expectedHost: { ...f.task.executionHost, id: 'foreign' } },
    { task: f.task.id, expectedHost: f.task.executionHost, attempt: randomUUID() }, { task: f.task.id, expectedHost: f.task.executionHost, nonce: randomUUID() }]) await assert.rejects(f.inspect(req));
  const path = join(f.directory, 'attempt.json'), original = await readFile(path); await writeFile(path, 'null'); await assert.rejects(f.inspect()); await writeFile(path, original);
  const claimPath = join(f.claims, f.input.attempt + '.json'), claim = await readFile(claimPath); await writeFile(claimPath, 'false');
  await assert.rejects(f.inspect()); await assert.rejects(f.collect(), /Remote revision/); await writeFile(claimPath, claim);
  await rm(join(f.runtime.state, '.locks', `nonce-${f.input.nonce}`)); await assert.rejects(f.inspect());
}));
