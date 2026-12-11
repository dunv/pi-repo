// Internal FIRST revision results only. No transport, submission, revision chain
// or remote cleanup. Initial collectors continue to refuse candidate claims.
import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { runtimeFrom, snapshot } from './core.mjs';
import { keys, isUUID, validHost } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { assertStopped } from './containment.mjs';
import { revisionDirectory } from './remote-revision-records.mjs';
import { loadRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { remoteResultArtifacts, sealRemoteResult } from './result-transfer.mjs';
import { exportSourceSnapshot } from './source-transfer.mjs';

const fail = () => { throw new Error('Remote revision result unavailable; retain evidence, no replay, integration or remote cleanup'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function exists(path) {
  try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
// Caller retains the exclusive task lock. Only the initial and FIRST revision
// are understood: unknown attempt state or task-related queue rows refuse.
async function idle(state, runtime, observe) {
  const { task, candidate, preparation, admission } = state;
  const revisions = join(task.directory, 'revisions'); await revisionDirectory(revisions);
  const attempts = await readdir(revisions);
  if (attempts.length !== 1 || attempts[0] !== candidate.attempt) fail();
  await revisionDirectory(preparation.directory);
  if ((await readdir(task.directory)).some(name => name.startsWith('check-'))) fail();
  const current = await observe(task.id);
  if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
  const known = [
    { attempt: undefined, nonce: task.nonce, receipt: preparation.initial.receipt, directory: task.directory },
    { attempt: candidate.attempt, nonce: admission.claim.nonce, receipt: admission.receipt, directory: preparation.directory },
  ];
  const labels = known.map(job => `pi:${task.namespace}:${job.nonce}`);
  if (current.tasks.some(row => row.references?.includes(task.id) && !labels.includes(row.label))) fail();
  let status;
  for (const [index, job] of known.entries()) {
    const matching = current.tasks.filter(row => row.label === labels[index]);
    if (matching.length > 1 || matching.some(row => row.id !== job.receipt.id || row.created !== job.receipt.created
      || !row.references?.includes(task.id) || !['EXITED', 'KILLED'].includes(row.phase))) fail();
    if (await exists(join(job.directory, 'containment.json'))) await assertStopped(task, job.attempt);
    else if (await exists(join(job.directory, 'started.json'))) fail();
    if (index === 1) {
      const row = matching[0];
      status = { task: task.id, attempt: candidate.attempt, nonce: admission.claim.nonce, phase: row?.phase ?? 'ABSENT',
        ...(row ? { id: row.id } : {}), ...(row?.phase === 'EXITED' && row.exitCode !== undefined ? { exitCode: row.exitCode } : {}) };
    }
  }
  return status;
}
export async function exportRemoteRevisionResult(runtimePath, input, { observe, guard = () => {} } = {}) {
  if (!keys(input, ['task', 'attempt', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.attempt)
    || !validHost(input.expectedHost) || !isUUID(input.expectedNonce) || typeof observe !== 'function') fail();
  const req = structuredClone(input), runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, req.task, false, () => collectRemoteRevisionResultLocked(runtimePath, runtime, req, { observe, guard }));
}
// Trusted cleanup/collection primitive; caller MUST retain the exclusive task
// lock through its entire result/source/registration and deletion transaction.
export async function collectRemoteRevisionResultLocked(runtimePath, runtime, input, { observe, guard = () => {} } = {}) {
  if (!keys(input, ['task', 'attempt', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.attempt)
    || !validHost(input.expectedHost) || !isUUID(input.expectedNonce) || typeof observe !== 'function') fail();
  const req = structuredClone(input);
    const state = await loadRemoteRevisionAdmission(runtimePath, runtime, req), { task, candidate, preparation, admission } = state;
    // Checked FIRST now has an internal admission path, but this OLD envelope
    // cannot carry its check/predecessor evidence. Never silently omit it.
    if (task.profile !== undefined || task.checks.length || task.remoteCheck !== undefined || preparation.plan.checkedInitialResult !== undefined) fail();
    await idle(state, runtime, observe); guard();
    const source = await exportSourceSnapshot(task.worktree, runtime), verificationFingerprint = await snapshot(task, runtime);
    const artifacts = await remoteResultArtifacts(preparation.directory), status = await idle(state, runtime, observe);
    if (!same(state, await loadRemoteRevisionAdmission(runtimePath, runtime, req)) || verificationFingerprint !== await snapshot(task, runtime)
      || source.fingerprint !== (await exportSourceSnapshot(task.worktree, runtime)).fingerprint
      || !same(artifacts, await remoteResultArtifacts(preparation.directory))) fail();
    if (!same(status, await idle(state, runtime, observe))) fail();
    // Observe callbacks can be asynchronous. Recheck immutable bindings/runtime
    // once more after the last current liveness query, without repairing records.
    if (!same(state, await loadRemoteRevisionAdmission(runtimePath, runtime, req))
      || source.fingerprint !== (await exportSourceSnapshot(task.worktree, runtime)).fingerprint
      || verificationFingerprint !== await snapshot(task, runtime)
      || !same(artifacts, await remoteResultArtifacts(preparation.directory))) fail();
    guard();
    return sealRemoteResult({ task: task.id, attempt: candidate.attempt, nonce: admission.claim.nonce, host: task.executionHost,
      sourceFingerprint: task.sourceFingerprint, sourceHead: task.sourceHead, sourceTree: task.sourceTree, base: task.base,
      revision: { preparationNonce: candidate.nonce, previousNonce: task.nonce, previousFingerprint: preparation.intent.resultFingerprint } },
    verificationFingerprint, source, status, artifacts);
}
