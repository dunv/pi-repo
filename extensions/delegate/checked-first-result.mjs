// Internal ONE checked FIRST collection. No native endpoint, mirror,
// chaining, cleanup or integration. INITIAL/no-check formats remain distinct.
import { readFile, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, runtimeFrom } from './core.mjs';
import { keys, isUUID, validHost } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { assertStopped } from './containment.mjs';
import { revisionDirectory } from './remote-revision-records.mjs';
import { loadRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { assertRegisteredAdmissionWorktree } from './admission-records.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { assertCheckJournalIdle } from './check-journal.mjs';
import { observeSystemdChecks } from './check-systemd.mjs';
import { checkedPredecessorSeal, validateCheckedPredecessorSeal } from './checked-predecessor.mjs';
import { validateSourceSnapshot } from './source-transfer.mjs';
import { assertInertSnapshots } from './inert-source-lifecycle.mjs';
import { canonicalBinding as initialBinding, canonicalCheckedAttemptResult, fingerprint,
  checkedInitialBinding, checkedWorkerArtifacts, workerProof, captureCheckedAttempt,
  validateCheckedInitialResult, validateRetainedCheckedInitialResult } from './checked-result.mjs';

const KIND = 'remote-checked-first-result';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = () => { throw new Error('Checked FIRST result unavailable/changed; retain evidence, no replay, fallback or integration'); };
function canonicalBinding(value) {
  if (!value || !isUUID(value.attempt) || !keys(value.revision,
    ['previousAttempt', 'preparationNonce', 'previousNonce', 'previousFingerprint', 'planHash', 'predecessor'])
    || value.revision.previousAttempt !== null || !isUUID(value.revision.preparationNonce) || !isUUID(value.revision.previousNonce)
    || !hash(value.revision.previousFingerprint) || !hash(value.revision.planHash)
    || new Set([value.task, value.attempt, value.nonce, value.revision.preparationNonce, value.revision.previousNonce]).size !== 5) fail();
  const { revision, ...rest } = value;
  const base = initialBinding({ ...rest, attempt: null, nonce: revision.previousNonce });
  if (!isUUID(value.nonce)) fail();
  const predecessor = validateCheckedPredecessorSeal(revision.predecessor);
  if (predecessor.fingerprint !== revision.previousFingerprint) fail();
  return { ...base, attempt: value.attempt, nonce: value.nonce, revision: { previousAttempt: null,
    preparationNonce: revision.preparationNonce, previousNonce: revision.previousNonce, previousFingerprint: revision.previousFingerprint,
    planHash: revision.planHash, predecessor: { version: 1, fingerprint: predecessor.fingerprint, sha256: predecessor.sha256, bytes: predecessor.bytes } } };
}
function previousBinding(value) {
  const { revision, ...rest } = value;
  return initialBinding({ ...rest, attempt: null, nonce: revision.previousNonce });
}
// Caller supplies a separately validated loadRemoteRevisionAdmission result,
// not a binding learned from the FIRST response itself.
export function checkedFirstBinding(state, runtimePath, runtimeSha256) {
  const { task, candidate, preparation, admission } = state;
  return canonicalBinding({ ...checkedInitialBinding(task, runtimePath, runtimeSha256), attempt: candidate.attempt, nonce: admission.claim.nonce,
    revision: { previousAttempt: null, preparationNonce: candidate.nonce, previousNonce: task.nonce,
      previousFingerprint: preparation.intent.resultFingerprint, planHash: preparation.intent.planHash,
      predecessor: preparation.plan.checkedInitialResult } });
}
function retained(value, binding, previous) {
  const expected = canonicalBinding(binding);
  const predecessor = validateRetainedCheckedInitialResult(previous, previousBinding(expected));
  if (predecessor.fingerprint !== expected.revision.previousFingerprint
    || !same(checkedPredecessorSeal(predecessor), expected.revision.predecessor)) fail();
  const body = canonicalCheckedAttemptResult({ ...value, binding: canonicalBinding(value.binding) }, expected, KIND);
  if (fingerprint(body) !== value.fingerprint) fail();
  assertInertSnapshots(predecessor.source, body.source, { sourcePolicy: expected.remoteCheck.sourcePolicy });
  return { envelope: { ...body, fingerprint: value.fingerprint }, predecessor };
}
// Pure host retention validation, NOT a substitute for controller origin/review
// or current idle proof. Both bindings are independently retained metadata.
export function validateRetainedCheckedFirstResult(value, binding, previous) {
  return retained(value, binding, previous).envelope;
}
// Pure receiver: caller MUST retain the exact INITIAL envelope AND original
// controller snapshot independently. No liveness/acceptance follows from hashes.
export function validateCheckedFirstResult(value, { binding, origin, previous }) {
  const expected = canonicalBinding(binding);
  const predecessor = validateCheckedInitialResult(previous, { binding: previousBinding(expected), origin });
  const validated = retained(value, expected, predecessor.envelope);
  return { envelope: validated.envelope, original: predecessor.original, source: validateSourceSnapshot(validated.envelope.source, { sourcePolicy: expected.remoteCheck.sourcePolicy }), previous: predecessor,
    missingChecks: validated.envelope.checks.filter(check => !check.outcome.passed).map(check => check.index),
    currentLiveness: 'UNVERIFIED', accepted: false };
}
async function noClosing(task) {
  for (const name of ['remote-cleanup.json', 'remote-cleanup-closing.json', 'remote-revision-cleanup.json', 'remote-revision-cleanup-closing.json']) {
    try { await lstat(join(task.directory, name)); fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function withoutOutcomes(checks) {
  return checks.map(({ index, journal, artifacts }) => ({ index, journal, artifacts }));
}
async function capture(runtime, state, binding, idle) {
  const { task, preparation } = state, allowedAttempts = [null, binding.attempt];
  const current = await captureCheckedAttempt(runtime, task, binding, idle, { allowedAttempts });
  const original = await captureCheckedAttempt(runtime, task, previousBinding(binding), idle, { allowedAttempts });
  // Retained INITIAL source is historical; only its unchanged control/evidence
  // bytes are compared here. Never recompute that predecessor from FIRST source,
  // and never borrow its outcomes/artifacts for the FIRST result.
  if (!same(original.artifacts, preparation.predecessor.artifacts)
    || !same(withoutOutcomes(original.checks), withoutOutcomes(preparation.predecessor.checks))
    || current.verificationFingerprint !== original.verificationFingerprint || current.source.fingerprint !== original.source.fingerprint) fail();
  return current;
}
export async function collectCheckedFirstResult(runtimePath, input, { observe, observeScopes, fs, stopped = assertStopped, guard = () => {} } = {}) {
  if (!keys(input, ['task', 'attempt', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.attempt)
    || !validHost(input.expectedHost) || !isUUID(input.expectedNonce) || typeof observe !== 'function') fail();
  const request = structuredClone(input), runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, request.task, false, () => collectCheckedFirstResultLocked(runtimePath, runtime, request, { observe, observeScopes, fs, stopped, guard }));
}
// Caller MUST retain the exclusive task lock. This is not a cleanup API.
export async function collectCheckedFirstResultLocked(runtimePath, configuredRuntime, input,
  { observe, observeScopes, fs, stopped = assertStopped, guard = () => {} } = {}) {
  if (!keys(input, ['task', 'attempt', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.attempt)
    || !validHost(input.expectedHost) || !isUUID(input.expectedNonce) || typeof observe !== 'function') fail();
  const request = structuredClone(input), runtime = structuredClone(configuredRuntime), runtimeBytes = await readFile(runtimePath), runtimeHash = digest(runtimeBytes);
  if (!same(runtime, JSON.parse(runtimeBytes))) fail();
  const state = await loadRemoteRevisionAdmission(runtimePath, runtime, request), { task, candidate, preparation, admission } = state;
  await validateRemoteCheckedTask(runtimePath, runtime, task); await noClosing(task);
  const binding = checkedFirstBinding(state, runtimePath, runtimeHash);
  workerProof(await checkedWorkerArtifacts(task.directory), previousBinding(binding));
  workerProof(await checkedWorkerArtifacts(preparation.directory), binding);
  const scopes = observeScopes ?? (() => observeSystemdChecks(runtime));
  const idle = async () => {
    await noClosing(task);
    const revisions = join(task.directory, 'revisions'); await revisionDirectory(revisions);
    const attempts = await readdir(revisions);
    if (attempts.length !== 1 || attempts[0] !== candidate.attempt) fail();
    await revisionDirectory(preparation.directory); await assertRegisteredAdmissionWorktree(task, runtime);
    const current = await observe(task.id);
    if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
    const jobs = [{ attempt: null, nonce: task.nonce, receipt: preparation.initial.receipt },
      { attempt: candidate.attempt, nonce: admission.claim.nonce, receipt: admission.receipt }];
    const labels = jobs.map(job => `pi:${task.namespace}:${job.nonce}`);
    if (current.tasks.some(row => row.references?.includes(task.id) && !labels.includes(row.label))) fail();
    const statuses = jobs.map((job, index) => {
      const rows = current.tasks.filter(row => row.label === labels[index]);
      if (rows.length > 1 || rows.some(row => row.id !== job.receipt.id || row.created !== job.receipt.created
        || !Array.isArray(row.references) || !row.references.includes(task.id) || !['EXITED', 'KILLED'].includes(row.phase))) fail();
      const row = rows[0];
      return { task: task.id, attempt: job.attempt, nonce: job.nonce, phase: row?.phase ?? 'ABSENT',
        ...(row ? { id: row.id } : {}), ...(row?.phase === 'EXITED' && row.exitCode !== undefined ? { exitCode: row.exitCode } : {}) };
    });
    // These are mandatory CURRENT observations, never a historical proof copy.
    await stopped(task, undefined); await stopped(task, candidate.attempt);
    const journal = await assertCheckJournalIdle(runtime, { observeScopes: scopes, fs });
    return { ...journal, statuses };
  };
  const before = await idle(); guard();
  const first = await capture(runtime, state, binding, before);
  if (!same(before, await idle()) || !same(first, await capture(runtime, state, binding, before))) fail();
  if (!same(state, await loadRemoteRevisionAdmission(runtimePath, runtime, request)) || !same(before, await idle())) fail();
  guard();
  // All source/control/admission checks follow final async backend/scope calls.
  if (!same(first, await capture(runtime, state, binding, before)) || !same(state, await loadRemoteRevisionAdmission(runtimePath, runtime, request))
    || digest(await readFile(runtimePath)) !== runtimeHash) fail();
  await validateRemoteCheckedTask(runtimePath, runtime, task); await noClosing(task);
  if (digest(await readFile(runtimePath)) !== runtimeHash) fail();
  const body = canonicalCheckedAttemptResult({ version: 1, kind: KIND, binding, ...first, status: before.statuses[1],
    accepted: false, reviewRequired: true, fingerprint: '0'.repeat(64) }, binding, KIND);
  return { ...body, fingerprint: fingerprint(body) };
}
