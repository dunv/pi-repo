// Host-only per-check cgroup evidence foundation. No launch, admission, locks,
// signalling or cleanup. A future adapter must bind/persist this evidence under
// its one-shot check claim BEFORE starting untrusted code, and inspect every
// admitted check scope before admitting more heavy work or deleting task roots.
import { readFile, lstat, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { assertExecutionHost } from './execution-host.mjs';

const io = { readFile, lstat, realpath };
const root = '/sys/fs/cgroup', bootPath = '/proc/sys/kernel/random/boot_id';
const slice = 'pi-delegates.slice';
const fail = () => { throw new Error('Check scope active, changed or unverified; retain evidence, no replay or unsafe cleanup'); };

export function checkScopeBinding(input) {
  const value = structuredClone(input);
  if (!keys(value, ['version', 'task', 'attempt', 'index', 'nonce', 'executionHost']) || value.version !== 1
    || !isUUID(value.task) || !(value.attempt === null || isUUID(value.attempt))
    || !Number.isInteger(value.index) || value.index < 0 || value.index > 7 || !isUUID(value.nonce)
    || new Set([value.task, value.nonce, ...(value.attempt === null ? [] : [value.attempt])]).size !== (value.attempt === null ? 2 : 3)
    || !validHost(value.executionHost)) fail();
  return { version: 1, task: value.task, attempt: value.attempt, index: value.index, nonce: value.nonce,
    executionHost: { version: value.executionHost.version, id: value.executionHost.id, machineIdSha256: value.executionHost.machineIdSha256 } };
}
export function checkScopeName(input) {
  const binding = checkScopeBinding(input);
  return `pi-delegate-check-${binding.task}-${binding.nonce}.scope`;
}
function validPath(path, scope, uid = process.getuid()) {
  return typeof path === 'string' && path.length <= 4096 && !/[\x00-\x20\x7f]/.test(path)
    && posix.normalize(path) === path
    && Number.isInteger(uid) && uid >= 0 && uid < 4294967295
    && path === `/user.slice/user-${uid}.slice/user@${uid}.service/pi.slice/${slice}/${scope}`;
}
function identity(stat) {
  if (!stat.isDirectory() || stat.isSymbolicLink() || !Number.isSafeInteger(stat.ino) || stat.ino <= 0
    || !Number.isSafeInteger(stat.dev) || stat.dev < 0) fail();
  return { inode: stat.ino, device: stat.dev };
}
async function currentBoot(fs) {
  const value = (await fs.readFile(bootPath, 'utf8')).trim();
  if (!isUUID(value)) fail();
  return value;
}
async function host(binding, runtime) {
  // New checked contexts require an explicit host ID; unlike legacy local
  // worker evidence, a renamed or unspecified runtime is not accepted here.
  if (runtime?.executionHostId !== binding.executionHost.id || runtime.workerSlice !== slice) fail();
  await assertExecutionHost({ executionHost: binding.executionHost }, runtime);
}

export function validateCheckContainment(input, value, { uid = process.getuid() } = {}) {
  const binding = checkScopeBinding(input), evidence = structuredClone(value), scope = checkScopeName(binding);
  if (!keys(evidence, ['version', 'kind', 'binding', 'workerSlice', 'scope', 'cgroup', 'bootId', 'inode', 'device', 'recordedAt'])
    || evidence.version !== 1 || evidence.kind !== 'remote-check-scope' || evidence.workerSlice !== slice
    || JSON.stringify(checkScopeBinding(evidence.binding)) !== JSON.stringify(binding)
    || !sameHost(evidence.binding.executionHost, binding.executionHost) || evidence.scope !== scope || !validPath(evidence.cgroup, scope, uid)
    || !isUUID(evidence.bootId) || !Number.isSafeInteger(evidence.inode) || evidence.inode <= 0
    || !Number.isSafeInteger(evidence.device) || evidence.device < 0 || typeof evidence.recordedAt !== 'string'
    || !Number.isFinite(Date.parse(evidence.recordedAt)) || new Date(evidence.recordedAt).toISOString() !== evidence.recordedAt) fail();
  return evidence;
}

// Called by the trusted helper INSIDE the exact new check scope, not the model
// worker scope. Returning evidence is not persistence, admission or completion.
export async function observeCheckContainment(input, configuredRuntime, fs = io) {
  const binding = checkScopeBinding(input), runtime = structuredClone(configuredRuntime);
  await host(binding, runtime);
  const rows = (await fs.readFile('/proc/self/cgroup', 'utf8')).trim().split('\n');
  if (rows.length !== 1 || !rows[0].startsWith('0::')) fail();
  const cgroup = rows[0].slice(3), scope = checkScopeName(binding);
  if (!validPath(cgroup, scope)) fail();
  const path = root + cgroup, bootId = await currentBoot(fs);
  if (await fs.realpath(path) !== path) fail();
  const before = identity(await fs.lstat(path));
  if (JSON.stringify(identity(await fs.lstat(path))) !== JSON.stringify(before) || await currentBoot(fs) !== bootId) fail();
  return validateCheckContainment(binding, { version: 1, kind: 'remote-check-scope', binding, workerSlice: slice, scope, cgroup,
    bootId, ...before, recordedAt: new Date().toISOString() });
}
function emptyEvents(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 4096) fail();
  const lines = text.trim().split('\n'), seen = new Set(); let populated;
  for (const line of lines) {
    const match = /^([a-z_]+) ([0-9]+)$/.exec(line);
    if (!match || seen.has(match[1])) fail();
    seen.add(match[1]);
    if (match[1] === 'populated') populated = match[2];
  }
  if (populated !== '0') fail(); // subtree-wide, not just direct cgroup.procs
}

// A fresh current observation only. The caller must independently retain the
// original trusted one-shot startup record and the check admission/claim binding.
// A missing/invalid evidence file, worker exit, released flock or missing job is
// NOT an alternative proof. No replay or fabricated check outcome follows.
export async function assertCheckStopped(input, value, configuredRuntime, fs = io) {
  const binding = checkScopeBinding(input), evidence = validateCheckContainment(binding, value), runtime = structuredClone(configuredRuntime);
  await host(binding, runtime);
  const bootId = await currentBoot(fs), sameBoot = bootId === evidence.bootId, path = root + evidence.cgroup;
  let observed;
  try {
    if (await fs.realpath(path) !== path) fail();
    const before = identity(await fs.lstat(path));
    if (sameBoot && (before.inode !== evidence.inode || before.device !== evidence.device)) fail();
    emptyEvents(await fs.readFile(posix.join(path, 'cgroup.events'), 'utf8'));
    if (JSON.stringify(identity(await fs.lstat(path))) !== JSON.stringify(before) || await fs.realpath(path) !== path) fail();
    observed = sameBoot ? 'empty-check-scope' : 'empty-current-check-scope-after-reboot';
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Missing events/other inputs must never masquerade as an absent cgroup.
    try { await fs.lstat(path); fail(); }
    catch (missing) { if (missing.code !== 'ENOENT') throw missing; }
    observed = sameBoot ? 'removed-check-scope' : 'previous-boot-check-scope-absent';
  }
  if (await currentBoot(fs) !== bootId) fail();
  return { binding, stopped: true, observed, checkedAt: new Date().toISOString() };
}
