// Internal, opt-in initial-attempt admission API. Not a tool or SSH operation.
// This cannot prepare/recreate a task, retry an attempt or enqueue a second time.
import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { runtimeFrom, snapshot, assertWorktree, workerBackend, writeTask, digest } from './core.mjs';
import { assertTaskEnvironment } from './environments.mjs';
import { validatePolicy } from './prepared.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { loadWorkspace, assertWorkspaceIdle } from './workspace.mjs';
import { withTaskLock, withAdmissionLock } from './lock.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { verifyCleanSourceHead } from './source-transfer.mjs';
import { taskSourceOptions } from './inert-source-lifecycle.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { INTENT, RECEIPT, COMPLETE, admissionGroup, admissionPlanHash, admissionRecords,
  durableRecord, syncTask, recordHash, reserveAdmissionNonce, assertNonceReservation, admissionBriefHash, assertRegisteredAdmissionWorktree } from './admission-records.mjs';

export class AdmissionError extends Error {
  constructor(code) { super(`Delegate admission: ${code}. Inspect retained evidence; no automatic retry or fallback.`); this.code = code; }
}
async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
const now = () => new Date().toISOString();
function inputShape(input, fields) {
  if (!keys(input, fields, fields.filter(k => k !== 'nonce')) || !isUUID(input.task) || !validHost(input.expectedHost)
    || (input.nonce !== undefined && !isUUID(input.nonce))) throw new AdmissionError('INVALID_INPUT');
}
function assertBackend(runtime, backend, task) {
  if (!isUUID(backend.config.namespace) || backend.config.namespace !== task.namespace || backend.config.home !== runtime.home) throw new AdmissionError('UNAVAILABLE');
}
async function matching(backend, task, nonce) {
  const rows = await backend.tasks(task.id), label = `pi:${task.namespace}:${nonce}`;
  const matches = rows.filter(row => row.label === label);
  if (matches.length > 1 || matches.some(row => !row.references?.includes(task.id))) throw new AdmissionError('UNAVAILABLE');
  return matches[0];
}
export async function admitPreparedTask(runtimePath, input, { backend, guard = () => {} }) {
  inputShape(input, ['task', 'attempt', 'nonce', 'expectedHost', 'expectedFingerprint']);
  if (input.attempt !== null || !isUUID(input.nonce) || typeof input.expectedFingerprint !== 'string'
    || !/^[a-f0-9]{64}$/.test(input.expectedFingerprint)) throw new AdmissionError('INVALID_INPUT');
  try {
    const bytes = await readFile(runtimePath), runtime = await runtimeFrom(runtimePath);
    if (runtime.remoteAdmissionProtocol !== 1 || runtime.environmentProtocol !== 2 || !runtime.workerSlice
      || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1) throw new AdmissionError('UNAVAILABLE');
    return await withAdmissionLock(runtime, releaseAdmission => withTaskLock(runtime, input.task, false, async () => {
      const task = await loadWorkspace(runtime, input.task), host = await currentExecutionHost(runtime);
      if (!sameHost(input.expectedHost, host) || !sameHost(task.executionHost, host)) throw new AdmissionError('HOST_MISMATCH');
      assertBackend(runtime, backend, task);
      await assertPreparationReady(task, runtime, runtimePath);
      if (await admissionRecords(task) || task.nonce !== undefined || task.remoteAdmission !== undefined || task.attempt !== undefined) throw new AdmissionError('ALREADY_CLAIMED');
      for (const name of ['submission.json', 'started.json', 'containment.json', 'result.json']) {
        if (await exists(join(task.directory, name))) throw new AdmissionError('ALREADY_CLAIMED');
      }
      if (task.environment === 'implementation-checked') {
        await validateRemoteCheckedTask(runtimePath, runtime, task);
      } else if (!['source-review', 'implementation'].includes(task.environment) || task.profile !== undefined || task.checks.length) throw new AdmissionError('UNAVAILABLE');
      workerBackend(task, runtime); assertTaskEnvironment(task, runtime); await validatePolicy(task.execution);
      await backend.check();
      await assertWorkspaceIdle(task, runtime, async id => ({ namespace: backend.config.namespace, tasks: await backend.tasks(id) }));
      await assertRegisteredAdmissionWorktree(task, runtime);
      await assertWorktree(task, runtime, true);
      // Git diff/status can hide bytes behind skip-worktree/assume-unchanged.
      // Remote initial source must still equal the raw imported base/index tree.
      if (task.remotePreparation === 1) await verifyCleanSourceHead(task.worktree, runtime, task.base, taskSourceOptions(task));
      if (await snapshot(task, runtime) !== input.expectedFingerprint) throw new AdmissionError('STALE_SOURCE');
      const rows = await backend.tasks(task.id), label = `pi:${task.namespace}:${input.nonce}`;
      if (rows.some(row => row.label === label || row.references?.includes(task.id))) throw new AdmissionError('ALREADY_CLAIMED');
      const briefHash = await admissionBriefHash(task), group = admissionGroup(task.namespace);
      await backend.delegateGroup(group); // No mutation of an existing group/limit.
      if (digest(await readFile(runtimePath)) !== digest(bytes) || await snapshot(task, runtime) !== input.expectedFingerprint
        || await admissionBriefHash(task) !== briefHash) throw new AdmissionError('STALE_SOURCE');
      guard(); // Cancellation only before intent. An admitted transaction finishes its records.
      try { await reserveAdmissionNonce(runtime, input.nonce); }
      catch (error) { throw new AdmissionError(error.code === 'EEXIST' ? 'ALREADY_CLAIMED' : 'UNAVAILABLE'); }
      const intent = { version: 1, task: task.id, attempt: null, nonce: input.nonce, host, namespace: task.namespace,
        runtime: { path: runtimePath, sha256: digest(bytes) }, fingerprint: input.expectedFingerprint,
        planHash: admissionPlanHash(task), briefHash, argv: [runtime.launcher, runtimePath, task.id], group, recordedAt: now() };
      // A failed/partial claim is still a burned attempt. No code path removes
      // this file, creates a new nonce for it or repeats either queue mutation.
      try {
        await durableRecord(task.directory, INTENT, intent);
        const bound = { ...task, remoteAdmission: 1, nonce: input.nonce };
        await writeTask(bound); await syncTask(bound);
        await durableRecord(task.directory, 'submission.json', { nonce: input.nonce });
        await releaseAdmission(); // Durable nonce/intent fence; keep only the task lock across CLI work.
        const id = await backend.add(intent.argv, task.worktree, label, group);
        const row = await matching(backend, task, input.nonce);
        if (!row || row.id !== id || row.phase !== 'STASHED') throw new AdmissionError('ADMISSION_UNKNOWN');
        const receipt = { version: 1, task: task.id, attempt: null, nonce: input.nonce,
          intentHash: recordHash(intent), id, created: row.created, recordedAt: now() };
        await durableRecord(task.directory, RECEIPT, receipt);
        if (digest(await readFile(runtimePath)) !== intent.runtime.sha256 || await snapshot(bound, runtime) !== input.expectedFingerprint
          || await admissionBriefHash(bound) !== briefHash) throw new AdmissionError('ADMISSION_UNKNOWN');
        if (bound.remotePreparation === 1) await verifyCleanSourceHead(bound.worktree, runtime, bound.base, taskSourceOptions(bound));
        await backend.enqueue(id);
        const after = await matching(backend, task, input.nonce);
        if (!after || after.id !== id || after.created !== row.created || !['QUEUED', 'RUNNING', 'PAUSED', 'EXITED'].includes(after.phase)) throw new AdmissionError('ADMISSION_UNKNOWN');
        await durableRecord(task.directory, COMPLETE, { version: 1, task: task.id, nonce: input.nonce, receiptHash: recordHash(receipt), recordedAt: now() });
        return { task: task.id, attempt: null, nonce: input.nonce, executionHost: host, admission: 'CONFIRMED',
          phase: after.phase, id, ...(after.exitCode === undefined ? {} : { exitCode: after.exitCode }), accepted: false, reviewRequired: true };
      } catch { throw new AdmissionError('ADMISSION_UNKNOWN'); }
    }));
  } catch (error) { throw error instanceof AdmissionError ? error : new AdmissionError('UNAVAILABLE'); }
}
export async function inspectAdmission(runtimePath, input, { backend }) {
  inputShape(input, ['task', 'expectedHost', 'nonce']);
  try {
    const runtime = await runtimeFrom(runtimePath);
    return await withTaskLock(runtime, input.task, true, async () => {
      const task = await loadWorkspace(runtime, input.task), host = await currentExecutionHost(runtime);
      if (!sameHost(input.expectedHost, host) || !sameHost(task.executionHost, host)) throw new AdmissionError('HOST_MISMATCH');
      assertBackend(runtime, backend, task);
      const records = await admissionRecords(task);
      if (!records || (input.nonce !== undefined && input.nonce !== records.intent.nonce)) throw new AdmissionError('INVALID_INPUT');
      await assertNonceReservation(runtime, records.intent.nonce);
      await backend.check();
      const row = await matching(backend, task, records.intent.nonce), receipt = records.receipt;
      if (row && receipt && (row.id !== receipt.id || row.created !== receipt.created)) throw new AdmissionError('UNAVAILABLE');
      return { task: task.id, attempt: null, nonce: records.intent.nonce, executionHost: host,
        admission: records.complete ? 'CONFIRMED' : 'UNCERTAIN', phase: row?.phase ?? (records.complete ? 'ABSENT' : 'ADMISSION_UNKNOWN'),
        ...(row ? { id: row.id } : {}), ...(row?.exitCode === undefined ? {} : { exitCode: row.exitCode }),
        recordStage: records.complete ? 'ADMISSION_RECORDED' : receipt ? 'RECEIPT_RECORDED' : 'INTENT_RECORDED',
        manifestBound: task.remoteAdmission === 1 && task.nonce === records.intent.nonce, submissionBound: !!records.submission,
        receiptVerified: !!receipt && !!row, runtimeMatches: records.intent.runtime.path === runtimePath
          && records.intent.runtime.sha256 === digest(await readFile(runtimePath)), accepted: false, recovery: 'INSPECT_ONLY' };
    });
  } catch (error) { throw error instanceof AdmissionError ? error : new AdmissionError('UNAVAILABLE'); }
}
