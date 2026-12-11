// Host-only checked task/profile approval, separate from worker launch/source
// freshness and check journal dispatch. No command, setup or credential action.
import { join } from 'node:path';
import { verificationProfile } from './core.mjs';
import { keys, isUUID, sameHost } from './host-protocol.mjs';
import { assertTaskEnvironment } from './environments.mjs';
import { validatePolicy } from './prepared.mjs';
import { validateRemotePreparedTemplate } from './remote-check-prepared.mjs';
import { inertSourcePolicy } from './inert-source-policy.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { assertTaskInertSource } from './inert-source-lifecycle.mjs';

export async function validateRemoteCheckedTask(runtimePath, runtime, task) {
  if (runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1 || runtime.workerSlice !== 'pi-delegates.slice'
    || runtime.remotePreparationProtocol !== 1 || runtime.remoteAdmissionProtocol !== 1 || runtime.environmentProtocol !== 2
    || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1 || task.execution?.interfaceVersion !== 2
    || task.version !== 2 || !isUUID(task.id) || task.repo !== join(runtime.remoteSourceRoot, task.id)
    || task.remotePreparation !== 1 || (task.remoteAdmission !== undefined && task.remoteAdmission !== 1) || task.environment !== 'implementation-checked'
    || !keys(task.remoteCheck, ['version', 'repository', 'sourcePolicy']) || task.remoteCheck.version !== 1
    || !Array.isArray(task.checks) || !task.checks.length || !task.profile || task.closing !== undefined) {
    throw new Error('Remote checked task is not independently approved; no launch/fallback');
  }
  assertTaskEnvironment(task, runtime);
  const policy = await validatePolicy(task.execution);
  if (policy.operator !== 'nixos-remote-checked-v4' || policy.settings.entrypoint !== task.execution.launcher
    || policy.settings.checkEntrypoint !== task.execution.checkLauncher
    || ['node', 'git', 'pi'].some(key => policy.settings[key] !== runtime[key])
    || JSON.stringify(task.verification) !== JSON.stringify(verificationProfile(runtime.profiles[task.profile]))) {
    throw new Error('Remote checked policy/profile drift; explicit re-approval required');
  }
  const host = await currentExecutionHost(runtime);
  if (!sameHost(task.executionHost, host)) throw new Error('Remote checked host changed; no local fallback');
  await validateRemotePreparedTemplate(task.verification.prepared, { executionHost: host, policySha256: task.execution.policy.sha256,
    repository: task.remoteCheck.repository, checks: task.checks, sourcePolicy: inertSourcePolicy(task.remoteCheck.sourcePolicy), source: task.worktree });
  await assertPreparationReady(task, runtime, runtimePath);
  await assertTaskInertSource(task, runtime);
}
