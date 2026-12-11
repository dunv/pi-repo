// Trusted OUTER operator primitive. Validate one FIRST attempt through the same
// host admission guards, then project only its route and exact RO evidence paths.
// Not a worker tool, SSH operation, queue action or recovery path.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { runtimeFrom, privateJSON, assertWorktree, attemptDirectory } from './core.mjs';
import { loadWorkspace } from './workspace.mjs';
import { withTaskLock } from './lock.mjs';
import { isUUID } from './host-protocol.mjs';
import { assertRemoteRevisionLaunch, remoteRevisionAdmissionClaim } from './remote-revision-admission.mjs';
import { revisionClaim, revisionClaimDirectory, revisionAdmissionClaimName } from './remote-revision-records.mjs';
import { assertPreparationReady, preparationClaimName } from './preparation-records.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { validateCheckBrokerView } from './check-broker-view.mjs';
import { assertAdmissionLaunch } from './admission-records.mjs';
import { assertContained } from './containment.mjs';

// INITIAL/ONE FIRST checked projection. All dependency/approval/source/scope checks
// happen OUTSIDE the namespace; none of those host assets is mounted into Pi.
export async function remoteCheckedWorkerContext(runtimePath, id, { environment = process.env, fs, socketRoot, attempt } = {}) {
  if (!isUUID(id) || attempt !== undefined && (!isUUID(attempt) || attempt === id)) throw new Error('Exact checked worker identity required');
  const runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, id, true, async () => {
    const task = await loadWorkspace(runtime, id);
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    const selected = await assertAdmissionLaunch(task, runtimePath, runtime, attempt);
    const plan = attempt === undefined ? task : selected.plan, workerNonce = attempt === undefined ? task.nonce : selected.nonce;
    const directory = attemptDirectory(task, attempt);
    await assertWorktree(task, runtime, attempt === undefined);
    await assertContained(task, attempt, fs);
    const contained = await privateJSON(join(directory, 'containment.json'));
    if (contained.cgroup !== `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${contained.scope}`) {
      throw new Error('Checked worker outside shared delegate slice');
    }
    const started = await privateJSON(join(directory, 'started.json'));
    if (Object.keys(started).join() !== 'started' || typeof started.started !== 'string' || !Number.isFinite(Date.parse(started.started))) throw new Error('Checked worker startup proof missing');
    for (const name of ['remote-cleanup.json', 'remote-cleanup-closing.json', 'remote-revision-cleanup.json', 'remote-revision-cleanup-closing.json']) {
      try { await lstat(join(task.directory, name)); throw new Error('Cleanup blocks worker launch'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const role = { socketRoot, attempt: attempt ?? null, workerNonce };
    const broker = await validateCheckBrokerView(task, runtimePath, environment, role);
    let controlFiles;
    if (attempt !== undefined) {
      const candidate = await revisionClaim(runtime, id), admission = await remoteRevisionAdmissionClaim(runtime, candidate);
      const initial = await assertPreparationReady(task, runtime, runtimePath), locks = join(runtime.state, '.locks');
      if (!candidate || candidate.attempt !== attempt || !admission || admission.nonce !== workerNonce) throw new Error('Changed checked FIRST binding');
      controlFiles = [join(locks, preparationClaimName(id)), join(revisionClaimDirectory(runtime, id), attempt + '.json'),
        join(locks, revisionAdmissionClaimName(attempt)), join(locks, 'revision-attempt-' + attempt),
        ...[initial.claim.nonce, task.nonce, candidate.nonce, workerNonce].map(nonce => join(locks, 'nonce-' + nonce))];
    }
    // Recheck the approved task/source after socket and current-scope inspection.
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    const latest = await assertAdmissionLaunch(task, runtimePath, runtime, attempt);
    await assertContained(task, attempt, fs);
    if (JSON.stringify(latest) !== JSON.stringify(selected)
      || JSON.stringify(contained) !== JSON.stringify(await privateJSON(join(directory, 'containment.json')))
      || JSON.stringify(task) !== JSON.stringify(await loadWorkspace(runtime, id))
      || JSON.stringify(broker) !== JSON.stringify(await validateCheckBrokerView(task, runtimePath, environment, role))) throw new Error('Checked worker context changed');
    return { version: 2, kind: 'remote-checked-worker-context', task: id, attempt: attempt ?? null, nonce: workerNonce,
      plan: { backend: plan.backend, model: plan.model, thinking: plan.thinking }, broker, ...(controlFiles ? { controlFiles } : {}) };
  });
}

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
  else Promise.resolve().then(async () => {
      const runtime = await runtimeFrom(process.argv[2]);
      return runtime.remoteExecutionProtocol === 4 ? remoteCheckedWorkerContext(process.argv[2], process.argv[3], { attempt: process.argv[4] === '-' ? undefined : process.argv[4] })
        : remoteWorkerContext(...process.argv.slice(2));
    })
    .then(value => process.stdout.write(JSON.stringify(value) + '\n')).catch(() => {
    console.error('Remote FIRST worker context refused; retain evidence, no retry or fallback.'); process.exitCode = 77;
  });
}
