// Trusted OUTER operator primitive. Validate one FIRST attempt through the same
// host admission guards, then project only its route and exact RO evidence paths.
// Not a worker tool, SSH operation, queue action or recovery path.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runtimeFrom } from './core.mjs';
import { loadWorkspace } from './workspace.mjs';
import { withTaskLock } from './lock.mjs';
import { isUUID } from './host-protocol.mjs';
import { assertRemoteRevisionLaunch, remoteRevisionAdmissionClaim } from './remote-revision-admission.mjs';
import { revisionClaim, revisionClaimDirectory, revisionAdmissionClaimName } from './remote-revision-records.mjs';
import { assertPreparationReady, preparationClaimName } from './preparation-records.mjs';

export async function remoteWorkerContext(runtimePath, id, attempt) {
  if (!isUUID(id) || !isUUID(attempt) || id === attempt) throw new Error('Exact FIRST worker identity required');
  const runtime = await runtimeFrom(runtimePath);
  if (runtime.remoteExecutionProtocol !== 3 || JSON.stringify(runtime.environmentPurposes) !== '["source-review","implementation"]') throw new Error('Explicit FIRST runtime required');
  return withTaskLock(runtime, id, true, async () => {
    const task = await loadWorkspace(runtime, id);
    const selected = await assertRemoteRevisionLaunch(task, runtimePath, runtime, attempt);
    const candidate = await revisionClaim(runtime, id), admission = await remoteRevisionAdmissionClaim(runtime, candidate);
    const initial = await assertPreparationReady(task, runtime, runtimePath);
    if (!candidate || candidate.attempt !== attempt || !admission || admission.nonce !== selected.nonce) throw new Error('Changed FIRST binding');
    const locks = join(runtime.state, '.locks');
    return { version: 1, task: id, attempt, nonce: selected.nonce,
      plan: { backend: selected.plan.backend, model: selected.plan.model, thinking: selected.plan.thinking },
      controlFiles: [join(locks, preparationClaimName(id)), join(revisionClaimDirectory(runtime, id), attempt + '.json'),
        join(locks, revisionAdmissionClaimName(attempt)), join(locks, 'revision-attempt-' + attempt),
        ...[initial.claim.nonce, task.nonce, candidate.nonce, selected.nonce].map(nonce => join(locks, 'nonce-' + nonce))] };
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 5) process.exitCode = 77;
  else remoteWorkerContext(...process.argv.slice(2)).then(value => process.stdout.write(JSON.stringify(value) + '\n')).catch(() => {
    console.error('Remote FIRST worker context refused; retain evidence, no retry or fallback.'); process.exitCode = 77;
  });
}
