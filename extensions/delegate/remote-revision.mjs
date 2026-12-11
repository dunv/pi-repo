// Internal FIRST-follow-up preparation only. Never submits/enqueues a worker.
import { constants } from 'node:fs';
import { open, mkdir, lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runtimeFrom, digest, snapshot, validateInput, workerBackend, privateJSON } from './core.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { loadWorkspace, assertWorkspaceIdle } from './workspace.mjs';
import { withAdmissionLock, withTaskLock } from './lock.mjs';
import { admissionRecords, admissionPlanHash, reserveAdmissionNonce, assertNonceReservation, assertRegisteredAdmissionWorktree, INTENT, RECEIPT, COMPLETE } from './admission-records.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { assertTaskEnvironment, validateEnvironmentRoute } from './environments.mjs';
import { validatePolicy } from './prepared.mjs';
import { collectRemoteResultLocked } from './result-transfer.mjs';
import { collectCheckedInitialResultLocked } from './checked-result.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { CHECKED_PREDECESSOR, checkedPredecessorSeal, validateCheckedPredecessorSeal, readCheckedPredecessor, writeCheckedPredecessor } from './checked-predecessor.mjs';
import { assertCheckJournalIdle } from './check-journal.mjs';
import { observeSystemdChecks } from './check-systemd.mjs';
import { exportSourceSnapshot } from './source-transfer.mjs';
import { taskSourceOptions } from './inert-source-lifecycle.mjs';
import { assertStopped } from './containment.mjs';
import { REMOTE_CLEANUP_PLAN, REMOTE_CLEANUP_CLOSING } from './remote-cleanup.mjs';
import { REVISION_INTENT, REVISION_COMPLETE, revisionClaimDirectory, revisionDirectory, revisionClaim, revisionRecord,
  revisionHash, revisionAdmissionClaimName, REVISION_CLEANUP_PLAN, REVISION_CLEANUP_CLOSING, assertNoRemoteRevision, reserveRevisionAttempt, assertRevisionAttempt, validateRevisionIntent, validateRevisionComplete } from './remote-revision-records.mjs';

export class RevisionPreparationError extends Error {
  constructor(code) { super(`Remote revision preparation: ${code}. Inspect retained evidence; no admission, replay, repair or local fallback.`); this.code = code; }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const now = () => new Date().toISOString();
const fail = () => { throw new RevisionPreparationError('UNAVAILABLE'); };
async function exists(path) {
  try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
async function optional(path) {
  try {
    const value = await privateJSON(path); if (!value || typeof value !== 'object' || Array.isArray(value)) fail(); return value;
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function syncDirectory(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}
async function newDirectory(path) {
  await mkdir(path, { mode: 0o700 }); await syncDirectory(dirname(path)); await revisionDirectory(path);
}
function prepareInput(input) {
  if (!keys(input, ['task', 'attempt', 'nonce', 'expectedHost', 'expectedNonce', 'expectedFingerprint', 'plan'])
    || !isUUID(input.task) || !isUUID(input.attempt) || input.attempt === input.task || !isUUID(input.nonce)
    || !validHost(input.expectedHost) || !isUUID(input.expectedNonce) || input.nonce === input.expectedNonce || !hash(input.expectedFingerprint)
    || !keys(input.plan, ['backend', 'model', 'thinking', 'brief']) || !['pi', 'claude'].includes(input.plan.backend)
    || typeof input.plan.model !== 'string' || input.plan.model.length > 256 || typeof input.plan.thinking !== 'string' || input.plan.thinking.length > 16
    || typeof input.plan.brief !== 'string' || !input.plan.brief.trim() || input.plan.brief.length > 32000) {
    throw new RevisionPreparationError('INVALID_INPUT');
  }
  return structuredClone(input);
}
async function readBrief(path) {
  let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size > 128000n) fail();
    const data = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await fd.read(data, 0, data.length, 0), after = await fd.stat({ bigint: true });
    if (bytesRead !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail();
    return digest(data.subarray(0, bytesRead));
  } finally { await fd.close(); }
}
function validateAttempt(plan, claim, intent) {
  const checked = plan?.checkedInitialResult !== undefined;
  if (!keys(plan, ['task', 'attempt', 'previousNonce', 'expectedFingerprint', 'backend', 'route', 'model', 'thinking', 'remoteRevisionPreparation', ...(checked ? ['checkedInitialResult'] : [])])
    || plan.task !== claim.task || plan.attempt !== claim.attempt || plan.previousNonce !== claim.previousNonce || plan.remoteRevisionPreparation !== 1
    || plan.expectedFingerprint !== intent.verificationFingerprint || plan.route !== null || !['pi', 'claude'].includes(plan.backend)
    || typeof plan.model !== 'string' || plan.model.length > 256 || typeof plan.thinking !== 'string' || plan.thinking.length > 16 || revisionHash(plan) !== intent.planHash) fail();
  if (checked && (validateCheckedPredecessorSeal(plan.checkedInitialResult).fingerprint !== intent.resultFingerprint || plan.backend !== 'pi')) fail();
  workerBackend(plan); return plan;
}
// Trusted host evidence primitive; caller retains the task lock. It grants no
// queue or worker authority by itself.
export async function remoteRevisionEvidence(runtime, task, claim) {
  const root = join(runtime.state, task), revisions = join(root, 'revisions'), directory = join(revisions, claim.attempt);
  let present = await revisionDirectory(root, true);
  if (present) present = await revisionDirectory(revisions, true);
  if (present) present = await revisionDirectory(directory, true);
  if (!present) return { intent: null, complete: null, plan: null, briefHash: null, directory };
  const intent = await optional(join(directory, REVISION_INTENT)), complete = await optional(join(directory, REVISION_COMPLETE));
  const plan = await optional(join(directory, 'attempt.json')), briefHash = await readBrief(join(directory, 'brief.md'));
  const checked = plan?.checkedInitialResult !== undefined;
  let predecessor = null;
  if (await exists(join(directory, CHECKED_PREDECESSOR))) {
    if (!checked) fail();
    predecessor = await readCheckedPredecessor(directory, plan.checkedInitialResult);
  }
  return validateRemoteRevisionEvidence({ intent, complete, plan, briefHash, directory, ...(checked ? { predecessor } : {}) }, claim);
}
// Pure copied-evidence validation used after a sealed cleanup has removed
// scratch. No current source, backend, scope or preparation readiness is inferred.
export function validateRemoteRevisionEvidence(records, claim) {
  if (!keys(records, ['intent', 'complete', 'plan', 'briefHash', 'directory', 'predecessor'], ['intent', 'complete', 'plan', 'briefHash', 'directory']) || typeof records.directory !== 'string') fail();
  if (Object.hasOwn(records, 'predecessor') && records.plan?.checkedInitialResult === undefined) fail();
  for (const name of ['intent', 'complete', 'plan']) {
    const value = records[name]; if (value !== null && (!value || typeof value !== 'object' || Array.isArray(value))) fail();
  }
  const { intent, complete, plan, briefHash } = records;
  if (intent === null) { if (complete !== null || plan !== null || briefHash !== null) fail(); }
  else {
    validateRevisionIntent(intent, claim);
    if (claim.requestHash !== revisionHash({ task: claim.task, attempt: claim.attempt, nonce: claim.nonce, previousNonce: claim.previousNonce,
      host: claim.host, runtime: intent.runtime, resultFingerprint: intent.resultFingerprint, planHash: intent.planHash, briefHash: intent.briefHash })) fail();
    if (plan !== null) validateAttempt(plan, claim, intent);
    if (briefHash !== null && briefHash !== intent.briefHash) fail();
    if (plan?.checkedInitialResult !== undefined && records.predecessor !== null && records.predecessor !== undefined
      && (!same(checkedPredecessorSeal(records.predecessor), plan.checkedInitialResult)
        || records.predecessor.kind !== 'remote-checked-initial-result' || records.predecessor.version !== 1)) fail();
    if (complete !== null) {
      validateRevisionComplete(complete, claim, intent);
      if (plan === null || briefHash === null || plan.checkedInitialResult !== undefined && !records.predecessor) fail();
    }
  }
  return records;
}
// After claiming, ordinary idle/launch adapters deliberately refuse this task.
// Trusted preparation/admission callers recheck only the ORIGINAL current
// job/scope under the exclusive task lock, without queue actions here.
export async function originalRevisionIdle(task, runtime, records, observe, { observeScopes, fs } = {}) {
  const current = await observe(task.id), label = `pi:${task.namespace}:${task.nonce}`;
  if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
  const matching = current.tasks.filter(row => row.label === label);
  if (matching.length > 1 || matching.some(row => row.id !== records.receipt.id || row.created !== records.receipt.created || !row.references?.includes(task.id))) fail();
  for (const row of current.tasks) if ((row.label === label || row.references?.includes(task.id)) && !['EXITED', 'KILLED'].includes(row.phase)) fail();
  if (await exists(join(task.directory, 'containment.json'))) await assertStopped(task, undefined);
  else if (await exists(join(task.directory, 'started.json'))) fail();
  if (task.remoteCheck !== undefined) await assertCheckJournalIdle(runtime, { observeScopes: observeScopes ?? (() => observeSystemdChecks(runtime)), fs });
}
export async function prepareRemoteRevision(runtimePath, input, { observe, observeScopes, fs, guard = () => {} } = {}) {
  const req = prepareInput(input);
  try {
    const runtime = await runtimeFrom(runtimePath), bytes = await readFile(runtimePath), host = await currentExecutionHost(runtime);
    if (typeof observe !== 'function' || !sameHost(req.expectedHost, host) || !same(runtime, JSON.parse(bytes))
      || runtime.remoteRevisionPreparationProtocol !== 1 || runtime.remotePreparationProtocol !== 1 || runtime.remoteAdmissionProtocol !== 1
      || runtime.environmentProtocol !== 2 || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1 || !runtime.workerSlice) fail();
    return await withAdmissionLock(runtime, release => withTaskLock(runtime, req.task, false, async () => {
      const task = await loadWorkspace(runtime, req.task);
      if (await revisionClaim(runtime, req.task)) throw new RevisionPreparationError('ALREADY_CLAIMED');
      await assertNoRemoteRevision(task, runtime);
      const checked = task.environment === 'implementation-checked';
      if (task.remotePreparation !== 1 || task.remoteAdmission !== 1 || task.attempt !== undefined || task.nonce !== req.expectedNonce
        || !sameHost(task.executionHost, host) || (checked ? runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1 || runtime.revisionProtocol !== 1
          || runtime.remoteRevisionAdmissionProtocol !== 1 || req.plan.backend !== 'pi'
          : !['source-review', 'implementation'].includes(task.environment) || task.profile !== undefined || task.checks.length)
        || await exists(join(task.directory, 'revisions')) || await exists(join(task.directory, REMOTE_CLEANUP_PLAN)) || await exists(join(task.directory, REMOTE_CLEANUP_CLOSING))
        || await exists(join(task.directory, REVISION_CLEANUP_PLAN)) || await exists(join(task.directory, REVISION_CLEANUP_CLOSING))) fail();
      const originalPreparation = await assertPreparationReady(task, runtime, runtimePath);
      if (checked && new Set([task.id, task.nonce, originalPreparation.claim.nonce, req.attempt, req.nonce]).size !== 5) fail();
      const admission = await admissionRecords(task); if (!admission?.complete) fail();
      if (checked) await validateRemoteCheckedTask(runtimePath, runtime, task);
      validateInput({ ...req.plan, repo: task.repo, namespace: task.namespace, environment: task.environment, checks: task.checks,
        ...(checked ? { profile: task.profile } : {}) });
      workerBackend(req.plan, runtime); assertTaskEnvironment(task, runtime); validateEnvironmentRoute(req.plan, task.execution); await validatePolicy(task.execution);
      await assertWorkspaceIdle(task, runtime, observe); await assertRegisteredAdmissionWorktree(task, runtime);
      const collectReq = { task: req.task, expectedHost: req.expectedHost, expectedNonce: req.expectedNonce };
      const collect = checked ? collectCheckedInitialResultLocked : collectRemoteResultLocked;
      const before = await collect(runtimePath, runtime, collectReq, { observe, observeScopes, fs, guard });
      if (before.fingerprint !== req.expectedFingerprint) throw new RevisionPreparationError('STALE_RESULT');
      // This bounded FIRST approval covers failed/stale/not-run checks, not
      // recovery of missing trusted heavy-check outcome evidence.
      if (checked && before.checks.some(check => check.outcome.state === 'INCOMPLETE')) fail();
      const plan = { task: task.id, attempt: req.attempt, previousNonce: task.nonce, expectedFingerprint: before.verificationFingerprint,
        backend: req.plan.backend, route: null, model: req.plan.model, thinking: req.plan.thinking, remoteRevisionPreparation: 1,
        ...(checked ? { checkedInitialResult: checkedPredecessorSeal(before) } : {}) };
      const taskHash = admissionPlanHash(task), briefHash = digest(Buffer.from(req.plan.brief));
      const seal = { path: runtimePath, sha256: digest(bytes) }, claimRoot = revisionClaimDirectory(runtime, req.task);
      if (!await revisionDirectory(claimRoot, true)) await newDirectory(claimRoot);
      const fresh = await collect(runtimePath, runtime, collectReq, { observe, observeScopes, fs, guard });
      if (fresh.fingerprint !== before.fingerprint || digest(await readFile(runtimePath)) !== seal.sha256) throw new RevisionPreparationError('STALE_RESULT');
      guard();
      const claim = { version: 1, task: task.id, attempt: req.attempt, nonce: req.nonce, previousAttempt: null, previousNonce: task.nonce,
        host, taskHash, requestHash: revisionHash({ task: task.id, attempt: req.attempt, nonce: req.nonce, previousNonce: task.nonce,
          host, runtime: seal, resultFingerprint: before.fingerprint, planHash: revisionHash(plan), briefHash }), recordedAt: now() };
      try {
        // Claim first: any following fence/metadata failure blocks old launch,
        // handoff, cleanup and another candidate, even if scratch disappears.
        await revisionRecord(claimRoot, req.attempt + '.json', claim);
        await reserveRevisionAttempt(runtime, req.attempt); await reserveAdmissionNonce(runtime, req.nonce);
        const revisions = join(task.directory, 'revisions'), directory = join(revisions, req.attempt);
        await newDirectory(revisions); await newDirectory(directory);
        const intent = { version: 1, task: task.id, attempt: req.attempt, nonce: req.nonce, claimHash: revisionHash(claim), runtime: seal,
          resultFingerprint: before.fingerprint, verificationFingerprint: before.verificationFingerprint, sourceFingerprint: before.source.fingerprint,
          planHash: revisionHash(plan), briefHash, recordedAt: now() };
        await revisionRecord(directory, REVISION_INTENT, intent); await release();
        await revisionRecord(directory, 'brief.md', req.plan.brief); await revisionRecord(directory, 'attempt.json', plan);
        if (checked) await writeCheckedPredecessor(directory, before, plan.checkedInitialResult);
        if (!same(task, await loadWorkspace(runtime, task.id)) || digest(await readFile(runtimePath)) !== seal.sha256
          || await snapshot(task, runtime) !== before.verificationFingerprint || (await exportSourceSnapshot(task.worktree, runtime, taskSourceOptions(task))).fingerprint !== before.source.fingerprint) fail();
        await assertPreparationReady(task, runtime, runtimePath); await assertRegisteredAdmissionWorktree(task, runtime);
        await originalRevisionIdle(task, runtime, admission, observe, { observeScopes, fs });
        const prepared = await remoteRevisionEvidence(runtime, task.id, claim);
        if (!prepared.intent || prepared.complete || !same(prepared.plan, plan) || prepared.briefHash !== briefHash) fail();
        await assertRevisionAttempt(runtime, req.attempt); await assertNonceReservation(runtime, req.nonce);
        if (!same(await revisionClaim(runtime, task.id), claim) || !same(task, await loadWorkspace(runtime, task.id))
          || digest(await readFile(runtimePath)) !== seal.sha256 || await snapshot(task, runtime) !== before.verificationFingerprint
          || (await exportSourceSnapshot(task.worktree, runtime, taskSourceOptions(task))).fingerprint !== before.source.fingerprint) fail();
        if (checked) await validateRemoteCheckedTask(runtimePath, runtime, task);
        await revisionRecord(directory, REVISION_COMPLETE,
          { version: 1, task: task.id, attempt: req.attempt, nonce: req.nonce, intentHash: revisionHash(intent), recordedAt: now() });
        return { task: task.id, attempt: req.attempt, nonce: req.nonce, previousNonce: task.nonce, executionHost: host,
          revisionPreparation: 'PREPARED', accepted: false, admissionRequired: true, workerAdmitted: false };
      } catch { throw new RevisionPreparationError('PREPARATION_UNKNOWN'); }
    }));
  } catch (e) { throw e instanceof RevisionPreparationError ? e : new RevisionPreparationError('UNAVAILABLE'); }
}
export async function inspectRemoteRevision(runtimePath, input) {
  if (!keys(input, ['task', 'expectedHost', 'attempt', 'nonce'], ['task', 'expectedHost']) || !isUUID(input.task) || !validHost(input.expectedHost)
    || (input.attempt !== undefined && !isUUID(input.attempt)) || (input.nonce !== undefined && !isUUID(input.nonce))) throw new RevisionPreparationError('INVALID_INPUT');
  const req = structuredClone(input);
  try {
    const runtime = await runtimeFrom(runtimePath), host = await currentExecutionHost(runtime);
    if (!sameHost(req.expectedHost, host)) fail();
    return await withTaskLock(runtime, req.task, true, async () => {
      const claim = await revisionClaim(runtime, req.task);
      if (!claim || !sameHost(claim.host, host) || (req.attempt !== undefined && req.attempt !== claim.attempt) || (req.nonce !== undefined && req.nonce !== claim.nonce)) fail();
      let attemptReserved = false, nonceReserved = false;
      try { await assertRevisionAttempt(runtime, claim.attempt); attemptReserved = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      try { await assertNonceReservation(runtime, claim.nonce); nonceReserved = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const records = await remoteRevisionEvidence(runtime, req.task, claim);
      if (records.complete) {
        const task = await loadWorkspace(runtime, req.task, true);
        if (!attemptReserved || !nonceReserved || admissionPlanHash(task) !== claim.taskHash || task.nonce !== claim.previousNonce
          || task.remotePreparation !== 1 || task.remoteAdmission !== 1 || !sameHost(task.executionHost, host)) fail();
        const original = await admissionRecords(task); if (!original?.complete) fail();
      }
      const admissionEvidence = (await Promise.all([
        join(runtime.state, '.locks', revisionAdmissionClaimName(claim.attempt)),
        ...[INTENT, RECEIPT, COMPLETE, 'submission.json', 'started.json', 'containment.json', 'result.json'].map(name => join(records.directory, name)),
      ].map(exists))).some(Boolean);
      return { task: req.task, attempt: claim.attempt, nonce: claim.nonce, previousNonce: claim.previousNonce, executionHost: host,
        revisionPreparation: records.complete ? 'PREPARED' : 'UNCERTAIN', recordStage: records.complete ? 'PREPARATION_RECORDED' : records.intent ? 'INTENT_RECORDED' : 'CLAIM_RECORDED',
        attemptReserved, nonceReserved, runtimeMatches: records.intent ? records.intent.runtime.path === runtimePath && records.intent.runtime.sha256 === digest(await readFile(runtimePath)) : null,
        accepted: false, workerAdmitted: admissionEvidence ? null : false,
        recovery: 'INSPECT_ONLY' };
    });
  } catch (e) { throw e instanceof RevisionPreparationError ? e : new RevisionPreparationError('UNAVAILABLE'); }
}
