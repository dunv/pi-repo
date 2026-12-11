// Internal FIRST remote revision admission. No SSH/tool endpoint or live opt-in.
// Initial task/preparation/admission bytes stay immutable. Current worker authority
// is derived from the one permanent candidate + separate admission, not task.json.
import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { runtimeFrom, digest, snapshot, privateJSON, workerBackend } from './core.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { loadWorkspace } from './workspace.mjs';
import { withTaskLock, withAdmissionLock } from './lock.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { admissionRecords, admissionPlanHash, admissionBriefHash, admissionGroup, durableRecord, recordHash, validateReceipt,
  reserveAdmissionNonce, assertNonceReservation, assertRegisteredAdmissionWorktree, INTENT, RECEIPT, COMPLETE } from './admission-records.mjs';
import { revisionClaim, revisionHash, revisionRecord, revisionAdmissionClaimName, assertRevisionAttempt, REVISION_CLEANUP_PLAN, REVISION_CLEANUP_CLOSING } from './remote-revision-records.mjs';
import { remoteRevisionEvidence, originalRevisionIdle } from './remote-revision.mjs';
import { assertTaskEnvironment, validateEnvironmentRoute } from './environments.mjs';
import { validatePolicy } from './prepared.mjs';
import { exportSourceSnapshot } from './source-transfer.mjs';
import { taskSourceOptions } from './inert-source-lifecycle.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { checkedInitialBinding, validateRetainedCheckedInitialResult } from './checked-result.mjs';

export class RevisionAdmissionError extends Error {
  constructor(code) { super(`Remote revision admission: ${code}. Inspect retained evidence; no replay, repair or fallback.`); this.code = code; }
}
const fail = () => { throw new RevisionAdmissionError('UNAVAILABLE'); };
const now = () => new Date().toISOString();
const time = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function optional(path) {
  try { const value = await privateJSON(path); if (!value || typeof value !== 'object' || Array.isArray(value)) fail(); return value; }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function exists(path) {
  try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
function request(input, admission) {
  const fields = admission ? ['task', 'attempt', 'nonce', 'expectedHost', 'expectedPreparationNonce', 'expectedFingerprint'] : ['task', 'attempt', 'expectedHost', 'nonce'];
  if (!keys(input, fields, admission ? fields : ['task', 'attempt', 'expectedHost']) || !isUUID(input.task) || !isUUID(input.attempt)
    || input.task === input.attempt || !validHost(input.expectedHost) || (input.nonce !== undefined && !isUUID(input.nonce))
    || admission && (!isUUID(input.expectedPreparationNonce) || !hash(input.expectedFingerprint) || input.nonce === input.expectedPreparationNonce)) {
    throw new RevisionAdmissionError('INVALID_INPUT');
  }
  return structuredClone(input);
}
async function permanent(runtime, candidate) {
  const claim = await optional(join(runtime.state, '.locks', revisionAdmissionClaimName(candidate.attempt)));
  if (claim) validateRevisionAdmissionClaim(claim, candidate);
  return claim;
}
export function validateRevisionAdmissionClaim(claim, candidate) {
  if (!keys(claim, ['version', 'task', 'attempt', 'nonce', 'preparationClaimHash', 'recordedAt']) || claim.version !== 1
    || claim.task !== candidate.task || claim.attempt !== candidate.attempt || !isUUID(claim.nonce)
    || claim.nonce === candidate.nonce || claim.nonce === candidate.previousNonce || claim.preparationClaimHash !== revisionHash(candidate) || !time(claim.recordedAt)) fail();
  return claim;
}
export async function remoteRevisionAdmissionClaim(runtime, candidate) { return permanent(runtime, candidate); }
async function candidateFor(runtime, input) {
  const candidate = await revisionClaim(runtime, input.task);
  if (!candidate || candidate.attempt !== input.attempt || !sameHost(candidate.host, input.expectedHost)) fail();
  return candidate;
}
async function prepared(task, runtime, runtimePath, candidate) {
  const runtimeBytes = await readFile(runtimePath);
  if (!same(runtime, JSON.parse(runtimeBytes))) fail();
  if (!same(task, await loadWorkspace(runtime, task.id)) || !same(candidate, await revisionClaim(runtime, task.id))) fail();
  const checked = task.environment === 'implementation-checked';
  if (runtime.remoteRevisionAdmissionProtocol !== 1 || runtime.remoteRevisionPreparationProtocol !== 1 || runtime.remotePreparationProtocol !== 1
    || runtime.remoteAdmissionProtocol !== 1 || runtime.environmentProtocol !== 2 || runtime.disposableProtocol !== 1
    || runtime.containmentProtocol !== 1 || runtime.revisionProtocol !== 1 || !runtime.workerSlice
    || task.remotePreparation !== 1 || task.remoteAdmission !== 1 || task.attempt !== undefined || task.closing !== undefined
    || task.nonce !== candidate.previousNonce || admissionPlanHash(task) !== candidate.taskHash
    || !sameHost(task.executionHost, candidate.host) || (checked ? runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1
      : !['source-review', 'implementation'].includes(task.environment) || task.profile !== undefined || task.checks.length)) fail();
  await assertPreparationReady(task, runtime, runtimePath);
  const initial = await admissionRecords(task); if (!initial?.complete || await admissionBriefHash(task) !== initial.intent.briefHash) fail();
  await assertNonceReservation(runtime, initial.intent.nonce);
  await assertRevisionAttempt(runtime, candidate.attempt); await assertNonceReservation(runtime, candidate.nonce);
  const evidence = await remoteRevisionEvidence(runtime, task.id, candidate);
  if (!evidence.complete || evidence.intent.runtime.path !== runtimePath || digest(runtimeBytes) !== evidence.intent.runtime.sha256) fail();
  if (checked) {
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    if (!evidence.plan.checkedInitialResult || !evidence.predecessor || evidence.plan.backend !== 'pi') fail();
    const predecessor = validateRetainedCheckedInitialResult(evidence.predecessor, checkedInitialBinding(task, runtimePath, digest(runtimeBytes)));
    if (predecessor.fingerprint !== evidence.intent.resultFingerprint || predecessor.verificationFingerprint !== evidence.intent.verificationFingerprint
      || predecessor.source.fingerprint !== evidence.intent.sourceFingerprint || predecessor.checks.some(check => check.outcome.state === 'INCOMPLETE')) fail();
  } else if (evidence.plan.checkedInitialResult !== undefined || evidence.predecessor !== undefined) fail();
  workerBackend(evidence.plan, runtime); assertTaskEnvironment(task, runtime); validateEnvironmentRoute(evidence.plan, task.execution);
  await validatePolicy(task.execution); await assertRegisteredAdmissionWorktree(task, runtime);
  for (const name of ['remote-cleanup.json', 'remote-cleanup-closing.json']) if (await exists(join(task.directory, name))) fail();
  return { ...evidence, initial };
}
async function fresh(task, runtime, evidence) {
  if (await snapshot(task, runtime) !== evidence.intent.verificationFingerprint
    || (await exportSourceSnapshot(task.worktree, runtime, taskSourceOptions(task))).fingerprint !== evidence.intent.sourceFingerprint) throw new RevisionAdmissionError('STALE_SOURCE');
}
async function records(runtime, candidate, evidence, claim) {
  const directory = evidence.directory;
  const intent = await optional(join(directory, INTENT)), receipt = await optional(join(directory, RECEIPT));
  const complete = await optional(join(directory, COMPLETE)), submission = await optional(join(directory, 'submission.json'));
  const result = validateRevisionAdmissionRecords(candidate, evidence, { claim, intent, receipt, complete, submission });
  if (result?.intent) await assertNonceReservation(runtime, claim.nonce);
  return result;
}
// Pure binding validation for authorized cleanup copies; never current queue or
// scope evidence, and never permission to repair/replay an incomplete attempt.
export function validateRevisionAdmissionRecords(candidate, evidence, records) {
  if (!keys(records, ['claim', 'intent', 'receipt', 'complete', 'submission'])) fail();
  for (const value of Object.values(records)) if (value !== null && (!value || typeof value !== 'object' || Array.isArray(value))) fail();
  const { claim, intent, receipt, complete, submission } = records;
  if (!claim) { if (intent || receipt || complete || submission) fail(); return null; }
  validateRevisionAdmissionClaim(claim, candidate);
  if (!intent) { if (receipt || complete || submission) fail(); return { claim, intent, receipt, complete, submission }; }
  if (!evidence.complete || !keys(intent, ['version', 'task', 'attempt', 'nonce', 'claimHash', 'preparationHash', 'namespace', 'runtime', 'argv', 'group', 'recordedAt'])
    || intent.version !== 1 || intent.task !== candidate.task || intent.attempt !== candidate.attempt || intent.nonce !== claim.nonce
    || intent.claimHash !== revisionHash(claim) || intent.preparationHash !== revisionHash(evidence.complete)
    || !isUUID(intent.namespace) || !same(intent.runtime, evidence.intent.runtime) || !time(intent.recordedAt)
    || intent.group !== admissionGroup(intent.namespace) || !Array.isArray(intent.argv) || intent.argv.length !== 4
    || typeof intent.argv[0] !== 'string' || !intent.argv[0].startsWith('/') || intent.argv[1] !== intent.runtime.path
    || intent.argv[2] !== candidate.task || intent.argv[3] !== candidate.attempt) fail();
  if (submission && (!keys(submission, ['nonce']) || submission.nonce !== claim.nonce)) fail();
  if (receipt) { validateReceipt(intent, receipt); if (!submission) fail(); }
  if (complete && (!receipt || !keys(complete, ['version', 'task', 'nonce', 'receiptHash', 'recordedAt']) || complete.version !== 1
    || complete.task !== candidate.task || complete.nonce !== claim.nonce || complete.receiptHash !== recordHash(receipt) || !time(complete.recordedAt))) fail();
  return { claim, intent, receipt, complete, submission };
}
function backendFor(backend, runtime, task) {
  if (backend?.config?.namespace !== task.namespace || backend.config.home !== runtime.home) fail();
}
async function matching(backend, task, nonce) {
  const rows = await backend.tasks(task.id), matches = rows.filter(row => row.label === `pi:${task.namespace}:${nonce}`);
  if (matches.length > 1 || matches.some(row => !row.references?.includes(task.id))) fail();
  return matches[0];
}
async function initialIdle(task, runtime, initial, backend, allowed, checkOptions) {
  await originalRevisionIdle(task, runtime, initial, async () => {
    const rows = await backend.tasks(task.id);
    if (!allowed) return { namespace: backend.config.namespace, tasks: rows };
    const matching = rows.filter(row => row.label === allowed.label);
    if (matching.length !== 1 || matching[0].id !== allowed.id || matching[0].created !== allowed.created
      || matching[0].phase !== 'STASHED' || !matching[0].references?.includes(task.id)) fail();
    return { namespace: backend.config.namespace, tasks: rows.filter(row => row !== matching[0]) };
  }, checkOptions);
}
export async function admitRemoteRevision(runtimePath, input, { backend, observeScopes, fs, guard = () => {} } = {}) {
  const req = request(input, true);
  try {
    const runtime = await runtimeFrom(runtimePath), host = await currentExecutionHost(runtime);
    if (!sameHost(req.expectedHost, host)) fail();
    return await withAdmissionLock(runtime, release => withTaskLock(runtime, req.task, false, async () => {
      const task = await loadWorkspace(runtime, req.task), candidate = await candidateFor(runtime, req);
      if (await permanent(runtime, candidate)) throw new RevisionAdmissionError('ALREADY_CLAIMED');
      const evidence = await prepared(task, runtime, runtimePath, candidate);
      if (req.expectedPreparationNonce !== candidate.nonce || req.expectedFingerprint !== evidence.intent.resultFingerprint
        || req.nonce === task.nonce) fail();
      if (task.remoteCheck !== undefined) {
        const originalPreparation = await assertPreparationReady(task, runtime, runtimePath);
        if ([task.id, candidate.attempt, candidate.nonce, candidate.previousNonce, originalPreparation.claim.nonce].includes(req.nonce)) fail();
      }
      await records(runtime, candidate, evidence, null);
      for (const name of ['started.json', 'containment.json', 'result.json']) if (await exists(join(evidence.directory, name))) fail();
      backendFor(backend, runtime, task); await backend.check();
      const checkOptions = { observeScopes, fs };
      await initialIdle(task, runtime, evidence.initial, backend, undefined, checkOptions); await fresh(task, runtime, evidence);
      if (await matching(backend, task, req.nonce)) throw new RevisionAdmissionError('ALREADY_CLAIMED');
      const group = admissionGroup(task.namespace); await backend.delegateGroup(group);
      await prepared(task, runtime, runtimePath, candidate); await fresh(task, runtime, evidence);
      await initialIdle(task, runtime, evidence.initial, backend, undefined, checkOptions); guard();
      const claim = { version: 1, task: task.id, attempt: candidate.attempt, nonce: req.nonce,
        preparationClaimHash: revisionHash(candidate), recordedAt: now() };
      try {
        // Permanent claim BEFORE nonce/intent: scratch loss or a fence collision
        // must never permit a second admission with a new nonce.
        await revisionRecord(join(runtime.state, '.locks'), revisionAdmissionClaimName(candidate.attempt), claim);
        await reserveAdmissionNonce(runtime, req.nonce);
        const intent = { version: 1, task: task.id, attempt: candidate.attempt, nonce: req.nonce, claimHash: revisionHash(claim),
          preparationHash: revisionHash(evidence.complete), namespace: task.namespace, runtime: evidence.intent.runtime,
          argv: [runtime.launcher, runtimePath, task.id, candidate.attempt], group, recordedAt: now() };
        await durableRecord(evidence.directory, INTENT, intent);
        await durableRecord(evidence.directory, 'submission.json', { nonce: req.nonce }); await release();
        const label = `pi:${task.namespace}:${req.nonce}`, id = await backend.add(intent.argv, task.worktree, label, group);
        const row = await matching(backend, task, req.nonce);
        if (!row || row.id !== id || row.phase !== 'STASHED') fail();
        const receipt = { version: 1, task: task.id, attempt: candidate.attempt, nonce: req.nonce, intentHash: recordHash(intent),
          id, created: row.created, recordedAt: now() };
        validateReceipt(intent, receipt); await durableRecord(evidence.directory, RECEIPT, receipt);
        await initialIdle(task, runtime, evidence.initial, backend, { id: receipt.id, created: receipt.created, label }, checkOptions);
        const latest = await prepared(task, runtime, runtimePath, candidate);
        const recorded = await records(runtime, candidate, latest, await permanent(runtime, candidate));
        if (!recorded || !same(recorded.intent, intent) || !same(recorded.receipt, receipt) || recorded.complete) fail();
        await fresh(task, runtime, latest);
        await backend.enqueue(id);
        const after = await matching(backend, task, req.nonce);
        if (!after || after.id !== id || after.created !== receipt.created || !['QUEUED', 'RUNNING', 'PAUSED', 'EXITED'].includes(after.phase)) fail();
        await durableRecord(evidence.directory, COMPLETE, { version: 1, task: task.id, nonce: req.nonce, receiptHash: recordHash(receipt), recordedAt: now() });
        return { task: task.id, attempt: candidate.attempt, nonce: req.nonce, executionHost: host, admission: 'CONFIRMED',
          phase: after.phase, id, ...(after.exitCode === undefined ? {} : { exitCode: after.exitCode }), accepted: false, reviewRequired: true };
      } catch { throw new RevisionAdmissionError('ADMISSION_UNKNOWN'); }
    }));
  } catch (e) { throw e instanceof RevisionAdmissionError ? e : new RevisionAdmissionError('UNAVAILABLE'); }
}
// Caller holds a shared task lock. Only this exact candidate can launch; the
// initial entry point always refuses a revision claim. No mutable task pointer.
export async function assertRemoteRevisionLaunch(task, runtimePath, runtime, attempt) {
  if (await exists(join(task.directory, REVISION_CLEANUP_PLAN)) || await exists(join(task.directory, REVISION_CLEANUP_CLOSING))) fail();
  const candidate = await candidateFor(runtime, { task: task.id, attempt, expectedHost: task.executionHost });
  const evidence = await prepared(task, runtime, runtimePath, candidate), claim = await permanent(runtime, candidate);
  const current = await records(runtime, candidate, evidence, claim);
  if (!current?.receipt || current.intent.namespace !== task.namespace
    || !same(current.intent.argv, [runtime.launcher, runtimePath, task.id, attempt])) fail();
  await fresh(task, runtime, evidence);
  return { attempt, nonce: claim.nonce, plan: evidence.plan };
}
// Trusted collection primitive: caller MUST retain the exclusive task lock.
// This validates identity/complete admission, not source freshness (workers edit
// source) or stopped descendants. Those need independent current idle guards.
export async function loadRemoteRevisionAdmission(runtimePath, runtime, input) {
  if (!keys(input, ['task', 'attempt', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.attempt)
    || !validHost(input.expectedHost) || !isUUID(input.expectedNonce)) fail();
  const req = structuredClone(input), task = await loadWorkspace(runtime, req.task), candidate = await candidateFor(runtime, req);
  const preparation = await prepared(task, runtime, runtimePath, candidate), claim = await permanent(runtime, candidate);
  const admission = await records(runtime, candidate, preparation, claim);
  if (!admission?.complete || claim.nonce !== req.expectedNonce || admission.intent.namespace !== task.namespace
    || !same(admission.intent.argv, [runtime.launcher, runtimePath, task.id, req.attempt])) fail();
  return { task, candidate, preparation, admission };
}

export async function inspectRemoteRevisionAdmission(runtimePath, input, { backend } = {}) {
  const req = request(input, false);
  try {
    const runtime = await runtimeFrom(runtimePath), host = await currentExecutionHost(runtime);
    if (!sameHost(req.expectedHost, host)) fail();
    return await withTaskLock(runtime, req.task, true, async () => {
      const candidate = await candidateFor(runtime, req), claim = await permanent(runtime, candidate);
      if (!claim || req.nonce !== undefined && req.nonce !== claim.nonce) fail();
      const evidence = await remoteRevisionEvidence(runtime, req.task, candidate), current = await records(runtime, candidate, evidence, claim);
      let row, runtimeMatches = null;
      if (current.intent) {
        const task = await loadWorkspace(runtime, req.task);
        if (admissionPlanHash(task) !== candidate.taskHash || task.nonce !== candidate.previousNonce || task.namespace !== current.intent.namespace
          || !(await admissionRecords(task))?.complete) fail();
        backendFor(backend, runtime, task); await backend.check(); row = await matching(backend, task, claim.nonce);
        if (row && current.receipt && (row.id !== current.receipt.id || row.created !== current.receipt.created)) fail();
        runtimeMatches = current.intent.runtime.path === runtimePath && digest(await readFile(runtimePath)) === current.intent.runtime.sha256;
      }
      return { task: req.task, attempt: req.attempt, nonce: claim.nonce, executionHost: host,
        admission: current.complete ? 'CONFIRMED' : 'UNCERTAIN', phase: row?.phase ?? (current.complete ? 'ABSENT' : 'ADMISSION_UNKNOWN'),
        ...(row ? { id: row.id } : {}), ...(row?.exitCode === undefined ? {} : { exitCode: row.exitCode }),
        recordStage: current.complete ? 'ADMISSION_RECORDED' : current.receipt ? 'RECEIPT_RECORDED' : current.intent ? 'INTENT_RECORDED' : 'CLAIM_RECORDED',
        submissionBound: !!current.submission, receiptVerified: !!row && !!current.receipt, runtimeMatches, accepted: false, recovery: 'INSPECT_ONLY' };
    });
  } catch (e) { throw e instanceof RevisionAdmissionError ? e : new RevisionAdmissionError('UNAVAILABLE'); }
}
