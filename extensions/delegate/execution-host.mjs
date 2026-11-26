// Execution locality is independent of the selected model/provider. These
// checks run in trusted host adapters, not inside worker/check namespaces.
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export function validateExecutionHostId(id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid execution host ID');
  return id;
}
async function machineDigest() {
  const value = (await readFile('/etc/machine-id', 'utf8')).trim();
  if (!/^[a-f0-9]{32}$/.test(value) || /^0+$/.test(value)) throw new Error('Execution machine identity unavailable');
  return createHash('sha256').update(value).digest('hex');
}
export async function currentExecutionHost(runtime = {}) {
  return { version: 1, id: validateExecutionHostId(runtime.executionHostId ?? hostname()), machineIdSha256: await machineDigest() };
}
export async function assertExecutionHost(task, runtime = {}) {
  // Existing immutable tasks remain local legacy tasks. Never manufacture host
  // metadata for them or treat them as transferable remote workspaces.
  if (task.executionHost === undefined) return;
  const host = task.executionHost;
  if (!host || host.version !== 1 || typeof host.machineIdSha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(host.machineIdSha256)) throw new Error('Invalid task execution host');
  validateExecutionHostId(host.id);
  if (host.machineIdSha256 !== await machineDigest()
    || (runtime.executionHostId !== undefined && host.id !== validateExecutionHostId(runtime.executionHostId))) {
    throw new Error(`Task belongs to execution host ${host.id}; query or continue it there. No local fallback or implicit migration`);
  }
}
