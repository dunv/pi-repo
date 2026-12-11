// Trusted check-scope entry, never a worker tool. Owns an independent shared
// task lock while the standard v2 check launcher executes. Python/context helper
// independently validates/persists its one-shot actual-scope startup.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { runtimeFrom } from './core.mjs';
import { withTaskLock } from './lock.mjs';
import { loadWorkspace } from './workspace.mjs';
import { readCheckRequest } from './check-journal.mjs';
import { observeCheckContainment, checkScopeName } from './check-containment.mjs';
import { prepareCheckRequest } from './check-context.mjs';
import { environmentCommand } from './environments.mjs';
import { verificationProfile } from './core.mjs';
import { checkRunDirectory, readCheckRecord, saveCheckRecord } from './check-records.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = () => { throw new Error('Remote check scope refused/incomplete; retain evidence, no replay'); };
export async function insideCheckScope(runtimePath, input, fingerprint, { fs } = {}) {
  const runtime = await runtimeFrom(runtimePath), selected = structuredClone(input);
  return withTaskLock(runtime, selected.task, true, async () => {
    const retained = await readCheckRequest(runtime, { nonce: selected.nonce, expectedFingerprint: fingerprint });
    if (!retained.dispatch || retained.started) fail();
    const request = retained.claim.request;
    if (!same(request.binding, { version: 1, task: selected.task, attempt: selected.attempt, index: selected.index,
      nonce: selected.nonce, executionHost: request.binding.executionHost })) fail();
    await observeCheckContainment(request.binding, runtime, fs);
    const current = await prepareCheckRequest(runtimePath, selected, { createOutput: false });
    if (!same(current, request)) fail();
    const task = await loadWorkspace(runtime, selected.task), directory = await checkRunDirectory(task, request.binding);
    const intent = (await readCheckRecord(directory, 'intent.json')).value;
    if (!same(intent, { version: 1, request, claimFingerprint: fingerprint, scope: checkScopeName(request.binding) })) fail();
    const profile = verificationProfile(task.verification), planned = request.check;
    const values = { worktree: task.worktree, outputBase: task.directory + '/build-output', kind: planned.kind };
    const args = profile.args.flatMap(arg => arg === '{targets}' ? planned.targets
      : [arg.replace(/\{(worktree|outputBase|kind)\}/g, (_token, name) => values[name])]);
    const launch = environmentCommand(task, runtime, profile.command, args,
      { purpose: 'check', runtimePath, attempt: selected.attempt === null ? undefined : selected.attempt, index: selected.index });
    const start = performance.now();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(launch.command, launch.args, { cwd: task.worktree, stdio: ['ignore', 'inherit', 'inherit'],
        env: { HOME: '/nonexistent', PATH: runtime.path, LANG: 'C.UTF-8' } });
      child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const after = await prepareCheckRequest(runtimePath, selected, { createOutput: false });
    if (!same({ ...after, verificationFingerprint: request.verificationFingerprint }, request)) fail();
    const started = await readCheckRequest(runtime, { nonce: selected.nonce, expectedFingerprint: fingerprint });
    if (!started.started) fail();
    await saveCheckRecord(directory, 'execution.json', { version: 1, binding: request.binding, claimFingerprint: fingerprint,
      before: request.verificationFingerprint, after: after.verificationFingerprint, ...result,
      elapsedMs: Math.round(performance.now() - start) });
    // This is a raw command outcome, NOT stopped-descendant or collection proof.
    return result.signal || result.code === null ? 1 : result.code;
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runtimePath, task, attempt, index, nonce, fingerprint, ...extra] = process.argv.slice(2);
  if (extra.length || !runtimePath?.startsWith('/nix/store/') || !/^[0-7]$/.test(index ?? '')) process.exitCode = 77;
  else insideCheckScope(runtimePath, { task, attempt: attempt === '-' ? null : attempt, index: Number(index), nonce }, fingerprint)
    .then(code => { process.exitCode = code; }).catch(() => {
      console.error('Remote check scope refused/incomplete; retain evidence, no retry/fallback.'); process.exitCode = 77;
    });
}
