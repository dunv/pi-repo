// Trusted OUTER host check execution. The broker owns the heavy mutex; the
// independent check scope owns its task lock/descendants. Lost broker locks are
// not idle proof: every new claim still verifies the journal/current scopes.
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeFrom, runToFiles } from './core.mjs';
import { withTaskLock, withHeavyCheckExecutionLock } from './lock.mjs';
import { loadWorkspace } from './workspace.mjs';
import { prepareCheckRequest } from './check-context.mjs';
import { claimCheckRequest, dispatchCheckRequest, readCheckRequest } from './check-journal.mjs';
import { observeSystemdChecks } from './check-systemd.mjs';
import { checkScopeName, assertCheckStopped } from './check-containment.mjs';
import { checkRunDirectory, saveCheckRecord, readCheckRecord, readCheckLog } from './check-records.mjs';
import { keys } from './host-protocol.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = () => { throw new Error('Remote check incomplete or evidence changed; retain evidence, no retry/fallback'); };
export function validateCheckExecution(value, claim) {
  const request = claim.request;
  if (!keys(value, ['version', 'binding', 'claimFingerprint', 'before', 'after', 'code', 'signal', 'elapsedMs']) || value.version !== 1
    || !same(value.binding, request.binding) || value.claimFingerprint !== claim.fingerprint || value.before !== request.verificationFingerprint
    || typeof value.after !== 'string' || !/^[a-f0-9]{64}$/.test(value.after) || !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0
    || !(value.code === null && typeof value.signal === 'string' && /^SIG[A-Z0-9]+$/.test(value.signal)
      || Number.isInteger(value.code) && value.code >= 0 && value.code <= 255 && value.signal === null)) fail();
  return value;
}
export async function runRemoteCheck(runtimePath, input, { observeScopes, fs, guard = () => {} } = {}) {
  const runtime = await runtimeFrom(runtimePath), selected = structuredClone(input);
  return withHeavyCheckExecutionLock(runtime, () => withTaskLock(runtime, selected.task, true, async () => {
    const startedAt = performance.now(), request = await prepareCheckRequest(runtimePath, selected), task = await loadWorkspace(runtime, selected.task);
    const observe = observeScopes ?? (() => observeSystemdChecks(runtime));
    const claim = await claimCheckRequest(runtime, request, { observeScopes: observe, fs, guard });
    const directory = await checkRunDirectory(task, request.binding, true), scope = checkScopeName(request.binding);
    await saveCheckRecord(directory, 'intent.json', { version: 1, request, claimFingerprint: claim.fingerprint, scope });
    const query = { nonce: selected.nonce, expectedFingerprint: claim.fingerprint }, userRuntime = `/run/user/${process.getuid()}`;
    // Transport exit is diagnostic only. An independently written trusted
    // execution record and current stopped scope are required for an outcome.
    let transport;
    try {
      transport = await dispatchCheckRequest(runtime, query, { observeScopes: observe, fs, guard, send: async () => {
        return runToFiles(runtime.systemdRun, ['--user', '--scope', '--quiet', '--collect', '--unit', scope, '--slice', 'pi-delegates.slice', '--',
          runtime.node, join(dirname(fileURLToPath(import.meta.url)), 'check-scope.mjs'), runtimePath, selected.task,
          selected.attempt === null ? '-' : selected.attempt, String(selected.index), selected.nonce, claim.fingerprint], {
          cwd: task.worktree, env: { HOME: '/nonexistent', PATH: runtime.path, LANG: 'C.UTF-8', XDG_RUNTIME_DIR: userRuntime,
            DBUS_SESSION_BUS_ADDRESS: `unix:path=${userRuntime}/bus` },
        }, join(directory, 'output.log'));
      } });
    } catch { transport = { code: null, signal: null }; }
    let result;
    try {
      const current = await readCheckRequest(runtime, query);
      if (!current.started) fail();
      await assertCheckStopped(request.binding, current.started.containment, runtime, fs);
      const intent = await readCheckRecord(directory, 'intent.json');
      if (!same(intent.value, { version: 1, request, claimFingerprint: claim.fingerprint, scope })) fail();
      const raw = await readCheckRecord(directory, 'execution.json'), execution = validateCheckExecution(raw.value, claim), log = await readCheckLog(directory);
      const after = await prepareCheckRequest(runtimePath, selected, { createOutput: false });
      if (!same({ ...after, verificationFingerprint: request.verificationFingerprint }, request)) fail();
      const stable = execution.before === execution.after && execution.after === after.verificationFingerprint;
      result = { version: 1, binding: request.binding, claimFingerprint: claim.fingerprint,
        state: stable ? 'COMPLETE' : 'STALE', passed: stable && execution.code === 0 && execution.signal === null,
        code: execution.code, signal: execution.signal, before: execution.before, after: execution.after,
        currentFingerprint: after.verificationFingerprint, stable, execution: { sha256: raw.sha256, bytes: raw.bytes }, log,
        transport, elapsedMs: Math.round(performance.now() - startedAt) };
      // Host observers may be asynchronous. Recheck authoritative stage/source
      // and artifact bytes after the final liveness observation too.
      await assertCheckStopped(request.binding, current.started.containment, runtime, fs);
      if (!same(current, await readCheckRequest(runtime, query)) || !same(raw, await readCheckRecord(directory, 'execution.json'))
        || !same(intent, await readCheckRecord(directory, 'intent.json')) || !same(log, await readCheckLog(directory))
        || !same(after, await prepareCheckRequest(runtimePath, selected, { createOutput: false }))) fail();
    } catch {
      result = { version: 1, binding: request.binding, claimFingerprint: claim.fingerprint,
        state: 'INCOMPLETE', passed: false, transport, elapsedMs: Math.round(performance.now() - startedAt) };
    }
    await saveCheckRecord(directory, 'result.json', result);
    return { ...result, artifacts: directory, replayAllowed: false };
  }));
}
