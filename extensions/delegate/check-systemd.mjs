// Trusted local user-manager inventory for the future check supervisor. Literal
// argv only; no SSH/proxy, model call, signalling or inferred worker completion.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import { currentExecutionHost } from './execution-host.mjs';
import { checkScopeName } from './check-containment.mjs';
import { validHost, sameHost } from './host-protocol.mjs';

const exec = promisify(execFile), limit = 1024 * 1024;
const fail = () => { throw new Error('Current check-unit inventory unavailable or invalid; no launch/replay/cleanup'); };
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const unit = new RegExp(`^pi-delegate-check-(${uuid})-(${uuid})\\.scope$`);
export function checkScopeInventory(input, executionHost) {
  if (!validHost(executionHost) || !Array.isArray(input) || input.length > 4096) fail();
  const scopes = [];
  for (const row of input) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.unit !== 'string') fail();
    const match = unit.exec(row.unit);
    if (!match || row.load !== 'loaded' || !['active', 'inactive', 'activating', 'deactivating', 'failed'].includes(row.active)
      || typeof row.sub !== 'string' || row.sub.length > 64 || /[\x00-\x20\x7f]/.test(row.sub)) fail();
    // Reuse the exact identity/name validator; the attempt/index are bound by
    // the journal, never learned from a systemd description or numeric PID.
    if (row.unit !== checkScopeName({ version: 1, task: match[1], attempt: null, index: 0, nonce: match[2], executionHost })) fail();
    scopes.push(row.unit);
  }
  if (new Set(scopes).size !== scopes.length) fail();
  return { executionHost: structuredClone(executionHost), scopes: scopes.sort() };
}
export async function observeSystemdChecks(configuredRuntime) {
  const runtime = structuredClone(configuredRuntime);
  if (runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1 || runtime.workerSlice !== 'pi-delegates.slice'
    || typeof runtime.executionHostId !== 'string' || typeof runtime.systemctl !== 'string' || !isAbsolute(runtime.systemctl)
    || /[\x00-\x1f\x7f]/.test(runtime.systemctl)) fail();
  const executionHost = await currentExecutionHost(runtime), userRuntime = `/run/user/${process.getuid()}`;
  let result;
  try {
    const response = await exec(runtime.systemctl, ['--user', 'list-units', '--all', '--type=scope', '--no-pager', '--full',
      '--output=json', 'pi-delegate-check-*.scope'], {
      env: { HOME: '/nonexistent', LANG: 'C.UTF-8', XDG_RUNTIME_DIR: userRuntime,
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${userRuntime}/bus`, SYSTEMD_PAGER: 'cat', SYSTEMD_COLORS: '0' },
      maxBuffer: limit,
    });
    if (Buffer.byteLength(response.stdout) > limit) fail();
    result = JSON.parse(response.stdout);
  } catch { fail(); }
  if (!sameHost(executionHost, await currentExecutionHost(runtime))) fail();
  return checkScopeInventory(result, executionHost);
}
