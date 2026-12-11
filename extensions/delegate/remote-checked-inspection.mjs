// Read-only checked status/log observations. No collection, claim or repair.
import { readFile } from 'node:fs/promises';
import { digest, snapshot } from './core.mjs';
import { keys, sameHost, validateLogSlice } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { inspectCheckJournal, readCheckRequestForIndex } from './check-journal.mjs';
import { assertCheckStopped } from './check-containment.mjs';
import { checkRunDirectory } from './check-records.mjs';
import { checkedInitialBinding, readCheckedArtifact } from './checked-result.mjs';
import { checkedFirstBinding } from './checked-first-result.mjs';
import { loadRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { CHECK_ARTIFACT_NAMES, checkedArtifactBytes, sealCheckedEvidence } from './checked-evidence.mjs';
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const fail = () => { throw new Error('Remote check observation unavailable; retain evidence, no replay'); };
export async function inspectRemoteChecks(ctx, task, input, log = false) {
  const req = structuredClone(input), runtime = structuredClone(ctx.runtime), runtimeHash = digest(await readFile(ctx.runtimePath));
  return withTaskLock(runtime, task.id, true, async () => {
    await validateRemoteCheckedTask(ctx.runtimePath, runtime, task);
    const binding = req.attempt === null ? checkedInitialBinding(task, ctx.runtimePath, runtimeHash)
      : checkedFirstBinding(await loadRemoteRevisionAdmission(ctx.runtimePath, runtime, {
        task: req.task, attempt: req.attempt, expectedHost: req.expectedHost, expectedNonce: req.nonce }), ctx.runtimePath, runtimeHash);
    if (binding.nonce !== req.nonce || !sameHost(binding.host, req.expectedHost)) fail();
    const inventory = await inspectCheckJournal(runtime), rows = inventory.checks.filter(r => r.binding.task === task.id && r.binding.attempt === req.attempt);
    if (rows.some(r => r.binding.index >= task.checks.length) || new Set(rows.map(r => r.binding.index)).size !== rows.length) fail();
    const before = await snapshot(task, runtime), checks = []; let slice;
    for (let index = 0; index < task.checks.length; index++) {
      if (log && index !== req.index) continue;
      const selected = rows.find(r => r.binding.index === index);
      if (!selected) {
        if (log) fail();
        checks.push({ index, stage: 'NOT_CLAIMED', currentLiveness: 'UNVERIFIED', outcome: { state: 'NOT_RUN', passed: false, current: false, code: null, signal: null } });
        continue;
      }
      const row = await readCheckRequestForIndex(runtime, { task: task.id, attempt: req.attempt, index });
      if (row.claim.fingerprint !== selected.fingerprint || row.claim.request.workerNonce !== req.nonce) fail();
      let liveness = 'UNKNOWN', outcome = null, files;
      if (row.started) {
        try { await assertCheckStopped(row.claim.request.binding, row.started.containment, runtime); liveness = 'STOPPED'; } catch { /* unknown is never idle */ }
      }
      try {
        const directory = await checkRunDirectory(task, row.claim.request.binding);
        files = await Promise.all(CHECK_ARTIFACT_NAMES.map(name => readCheckedArtifact(directory, name)));
        outcome = sealCheckedEvidence(index, row, files, binding, before).outcome;
      } catch { if (log) fail(); }
      if (!same(row, await readCheckRequestForIndex(runtime, { task: task.id, attempt: req.attempt, index }))) fail();
      checks.push({ index, stage: selected.stage, currentLiveness: liveness, outcome });
      if (log) {
        const bytes = checkedArtifactBytes(files[3], 'output.log'); if (bytes === null) fail();
        const limit = req.limit ?? 4096, start = req.offset ?? Math.max(0, bytes.length - limit), end = Math.max(start, Math.min(bytes.length, start + limit));
        slice = { start, end, size: bytes.length, text: bytes.subarray(start, end).toString('utf8'),
          ...(start > 0 ? { omittedBefore: true } : {}), ...(end < bytes.length ? { omittedAfter: true } : {}) };
        if (!validateLogSlice(slice, req)) fail();
      }
    }
    const freshRows = (await inspectCheckJournal(runtime)).checks.filter(r => r.binding.task === task.id && r.binding.attempt === req.attempt);
    if (!same(rows, freshRows) || log && !slice || before !== await snapshot(task, runtime) || runtimeHash !== digest(await readFile(ctx.runtimePath))) fail();
    await validateRemoteCheckedTask(ctx.runtimePath, runtime, task);
    return { task: task.id, attempt: req.attempt, nonce: req.nonce, checks, accepted: false, recovery: 'INSPECT_ONLY',
      ...(log ? { index: req.index, log: slice } : {}) };
  });
}
export function validRemoteChecks(value, request, log = false) {
  if (!keys(value, ['task', 'attempt', 'nonce', 'checks', 'accepted', 'recovery', ...(log ? ['index','log'] : [])])
    || value.task !== request.task || value.attempt !== request.attempt || value.nonce !== request.nonce
    || value.accepted !== false || value.recovery !== 'INSPECT_ONLY' || !Array.isArray(value.checks) || !value.checks.length || value.checks.length > 8
    || new Set(value.checks.map(c => c.index)).size !== value.checks.length) return false;
  for (const c of value.checks) {
    if (!keys(c, ['index','stage','currentLiveness','outcome']) || !Number.isInteger(c.index) || c.index < 0 || c.index > 7
      || !['NOT_CLAIMED','CLAIM_RECORDED','DISPATCH_RECORDED','START_RECORDED'].includes(c.stage)
      || !['UNKNOWN','UNVERIFIED','STOPPED'].includes(c.currentLiveness)
      || c.currentLiveness === 'STOPPED' && c.stage !== 'START_RECORDED') return false;
    const o = c.outcome;
    if (o !== null && (!keys(o, ['state','passed','current','code','signal']) || !['NOT_RUN','INCOMPLETE','COMPLETE','STALE'].includes(o.state)
      || typeof o.passed !== 'boolean' || typeof o.current !== 'boolean' || !(o.code === null || Number.isInteger(o.code) && o.code >= 0 && o.code <= 255)
      || !(o.signal === null || typeof o.signal === 'string' && /^SIG[A-Z0-9]+$/.test(o.signal))
      || o.passed !== (o.state === 'COMPLETE' && o.current && o.code === 0 && o.signal === null)
      || o.state === 'NOT_RUN' && (c.stage !== 'NOT_CLAIMED' || o.current || o.code !== null || o.signal !== null))) return false;
    if (c.stage === 'NOT_CLAIMED' && (c.currentLiveness !== 'UNVERIFIED' || o?.state !== 'NOT_RUN')
      || o !== null && c.stage !== 'NOT_CLAIMED' && c.stage !== 'START_RECORDED') return false;
  }
  return !log || value.index === request.index && value.checks.length === 1 && value.checks[0].index === request.index
    && value.checks[0].stage === 'START_RECORDED' && value.checks[0].outcome !== null && validateLogSlice(value.log, request);
}
