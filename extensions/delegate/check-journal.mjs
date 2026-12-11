// Internal host-only one-shot check journal. No configured endpoint/tool/launcher
// consumes it yet. Callers must independently approve the task/profile/source
// before claiming a request; these records are NOT that approval or a result.
import { constants } from 'node:fs';
import { open, mkdir, lstat, realpath, readFile, readdir } from 'node:fs/promises';
import { join, isAbsolute, normalize } from 'node:path';
import { digest } from './core.mjs';
import { keys, isUUID, sameHost } from './host-protocol.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { withCheckAdmissionLock } from './lock.mjs';
import { reserveAdmissionNonce, assertNonceReservation } from './admission-records.mjs';
import { checkScopeBinding, checkScopeName, validateCheckContainment, observeCheckContainment, assertCheckStopped } from './check-containment.mjs';
import { assertNoPayloadMounts } from './repository.mjs';

const limit = 64 * 1024, entryLimit = 4096;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const absolute = value => typeof value === 'string' && value !== '/' && isAbsolute(value) && normalize(value) === value
  && !value.endsWith('/') && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);
const fail = () => { throw new Error('Check journal incomplete, busy or changed; retain evidence, no replay or cleanup'); };
const now = () => new Date().toISOString();
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const stamp = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
const rootIdentity = stat => [stat.dev, stat.ino, stat.uid, stat.mode].map(String).join(':');
const name = (role, nonce) => `${role}-${nonce}.json`;
const slot = binding => `slot-${binding.task}-${binding.attempt ?? 'initial'}-${binding.index}.json`;
function sealed(value) {
  if (!keys(value, ['path', 'sha256']) || !absolute(value.path) || !hash(value.sha256)) fail();
  return { path: value.path, sha256: value.sha256 };
}
export function checkJournalRequest(input) {
  const value = structuredClone(input);
  if (!keys(value, ['version', 'binding', 'workerNonce', 'taskPlanHash', 'runtime', 'prepared', 'policySha256', 'verificationFingerprint', 'profile', 'check'])
    || value.version !== 1 || !isUUID(value.workerNonce) || !hash(value.taskPlanHash) || !hash(value.policySha256) || !hash(value.verificationFingerprint)
    || typeof value.profile !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.profile)
    || !keys(value.check, ['kind', 'targets']) || !['test', 'build'].includes(value.check.kind)
    || !Array.isArray(value.check.targets) || !value.check.targets.length || value.check.targets.length > 32
    || new Set(value.check.targets).size !== value.check.targets.length
    || value.check.targets.some(target => typeof target !== 'string' || !/^[a-zA-Z0-9_/.:+@=][a-zA-Z0-9_/.:+@=-]{0,1023}$/.test(target))) fail();
  const binding = checkScopeBinding(value.binding);
  if ([binding.task, binding.attempt, binding.nonce].includes(value.workerNonce)) fail();
  return { version: 1, binding, workerNonce: value.workerNonce, taskPlanHash: value.taskPlanHash, runtime: sealed(value.runtime), prepared: sealed(value.prepared),
    policySha256: value.policySha256, verificationFingerprint: value.verificationFingerprint, profile: value.profile,
    check: { kind: value.check.kind, targets: [...value.check.targets] } };
}
function claimShape(value) {
  if (!keys(value, ['version', 'request', 'fingerprint', 'recordedAt']) || value.version !== 1 || !time(value.recordedAt)) fail();
  const request = checkJournalRequest(value.request);
  if (value.fingerprint !== digest(JSON.stringify(request))) fail();
  return { version: 1, request, fingerprint: value.fingerprint, recordedAt: value.recordedAt };
}
async function privateDirectory(path) {
  if (!absolute(path) || await realpath(path) !== path) fail();
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o700n) fail();
  return rootIdentity(stat);
}
async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function writeExclusive(directory, file, value) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n'); if (bytes.length > limit) fail();
  const fd = await open(`/proc/self/fd/${directory.fd}/${file}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
  await directory.sync();
}
async function context(runtime, operation, initialize = false) {
  runtime = structuredClone(runtime);
  if (runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1 || runtime.workerSlice !== 'pi-delegates.slice'
    || typeof runtime.executionHostId !== 'string' || !absolute(runtime.flock)) fail();
  const stateIdentity = await privateDirectory(runtime.state), parent = join(runtime.state, '.locks');
  const parentIdentity = await privateDirectory(parent);
  // Only short journal transitions hold this host gate, never a launch callback
  // or heavy execution. The pre-existing state/lock roots are not provisioned.
  return withCheckAdmissionLock(runtime, async () => {
    const path = join(parent, 'checks'), parentDirectory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const ctx = { runtime, path, parent, parentDirectory, directory: null, identity: null,
      stateIdentity, parentIdentity, host: await currentExecutionHost(runtime) };
    try {
      let marker = await read({ directory: parentDirectory, path: parent }, 'check-registry.json', true);
      const fencePath = join(parent, 'check-registry-created');
      if (!marker) {
        if (await exists(path) || await exists(fencePath)) fail(); // interrupted/lost creation is not adoption
        if (initialize) {
          const fence = await open(`/proc/self/fd/${parentDirectory.fd}/check-registry-created`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { await fence.sync(); } finally { await fence.close(); }
          await parentDirectory.sync();
          await mkdir(path, { mode: 0o700 }); await parentDirectory.sync();
          ctx.identity = await privateDirectory(path);
          marker = { version: 1, executionHost: ctx.host, path, identity: ctx.identity };
          await writeExclusive(parentDirectory, 'check-registry.json', marker);
        }
      }
      if (marker) {
        const fence = await open(fencePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await fence.stat({ bigint: true });
          if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o600n || stat.nlink !== 1n || stat.size !== 0n) fail();
        } finally { await fence.close(); }
        if (!keys(marker, ['version', 'executionHost', 'path', 'identity']) || marker.version !== 1
          || !sameHost(marker.executionHost, ctx.host) || marker.path !== path || marker.identity !== await privateDirectory(path)) fail();
        ctx.identity = marker.identity;
        ctx.directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      }
      await unchanged(ctx); const result = await operation(ctx); await unchanged(ctx); return result;
    } finally { await ctx.directory?.close(); await parentDirectory.close(); }
  });
}
async function unchanged(ctx) {
  if (await privateDirectory(ctx.runtime.state) !== ctx.stateIdentity || await privateDirectory(ctx.parent) !== ctx.parentIdentity
    || rootIdentity(await ctx.parentDirectory.stat({ bigint: true })) !== ctx.parentIdentity) fail();
  if (ctx.directory) {
    if (await privateDirectory(ctx.path) !== ctx.identity || rootIdentity(await ctx.directory.stat({ bigint: true })) !== ctx.identity) fail();
    const marker = await read({ directory: ctx.parentDirectory, path: ctx.parent }, 'check-registry.json');
    if (!same(marker, { version: 1, executionHost: ctx.host, path: ctx.path, identity: ctx.identity })) fail();
  } else if (await exists(ctx.path) || await exists(join(ctx.parent, 'check-registry.json'))) fail();
  assertNoPayloadMounts(ctx.runtime.state, [ctx.path], await readFile('/proc/self/mountinfo', 'utf8'));
}
async function record(ctx, file, value) {
  await unchanged(ctx); if (!ctx.directory) fail();
  await writeExclusive(ctx.directory, file, value); await unchanged(ctx);
}
async function read(ctx, file, optional = false) {
  let fd;
  try { fd = await open(`/proc/self/fd/${ctx.directory.fd}/${file}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size > BigInt(limit)) fail();
    const bytes = Buffer.alloc(Number(before.size) + 1), result = await fd.read(bytes, 0, bytes.length, 0);
    if (result.bytesRead !== Number(before.size) || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(join(ctx.path, file), { bigint: true }))) fail();
    const value = JSON.parse(bytes.subarray(0, result.bytesRead).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
    return value;
  } finally { await fd.close(); }
}
async function inventory(ctx) {
  if (!ctx.directory) return [];
  const files = await readdir(`/proc/self/fd/${ctx.directory.fd}`);
  if (files.length > entryLimit) fail();
  const allowed = new Set(), rows = [];
  for (const file of files) {
    if (!/^claim-[a-f0-9-]{36}\.json$/.test(file)) continue;
    const claim = claimShape(await read(ctx, file)), binding = claim.request.binding;
    if (file !== name('claim', binding.nonce) || !sameHost(binding.executionHost, ctx.host)) fail();
    const expectedSlot = { version: 1, binding, fingerprint: claim.fingerprint };
    if (!same(await read(ctx, slot(binding)), expectedSlot)) fail();
    await assertNonceReservation(ctx.runtime, binding.nonce);
    const dispatch = await read(ctx, name('dispatch', binding.nonce), true), started = await read(ctx, name('started', binding.nonce), true);
    if (dispatch && (!keys(dispatch, ['version', 'fingerprint', 'recordedAt']) || dispatch.version !== 1 || dispatch.fingerprint !== claim.fingerprint || !time(dispatch.recordedAt))) fail();
    if (started && (!dispatch || !keys(started, ['version', 'fingerprint', 'containment', 'recordedAt']) || started.version !== 1
      || started.fingerprint !== claim.fingerprint || !time(started.recordedAt))) fail();
    if (started) validateCheckContainment(binding, started.containment);
    for (const file of [name('claim', binding.nonce), slot(binding), ...(dispatch ? [name('dispatch', binding.nonce)] : []), ...(started ? [name('started', binding.nonce)] : [])]) allowed.add(file);
    rows.push({ claim, dispatch, started });
  }
  if (files.some(file => !allowed.has(file))) fail(); // includes orphan slots/markers
  return rows.sort((a, b) => a.claim.request.binding.nonce.localeCompare(b.claim.request.binding.nonce));
}
async function scopes(ctx, observe) {
  if (typeof observe !== 'function') fail();
  const value = await observe();
  if (!keys(value, ['executionHost', 'scopes']) || !sameHost(value.executionHost, ctx.host) || !Array.isArray(value.scopes)
    || value.scopes.length > entryLimit || new Set(value.scopes).size !== value.scopes.length
    || value.scopes.some(scope => typeof scope !== 'string' || !/^pi-delegate-check-[a-f0-9-]{36}-[a-f0-9-]{36}\.scope$/.test(scope))) fail();
  return [...value.scopes].sort();
}
async function idle(ctx, observe, fs, exceptNonce) {
  const before = await inventory(ctx), units = await scopes(ctx, observe), known = new Set();
  for (const row of before) {
    if (row.claim.request.binding.nonce === exceptNonce) continue;
    if (!row.started) fail(); // even a definitely unsent/pending request blocks
    known.add(checkScopeName(row.claim.request.binding));
    await assertCheckStopped(row.claim.request.binding, row.started.containment, ctx.runtime, fs);
  }
  if (units.some(scope => !known.has(scope)) || !same(units, await scopes(ctx, observe)) || !same(before, await inventory(ctx))) fail();
  return before;
}

// Persists a permanent per-attempt/index slot and global nonce fence BEFORE any
// launch dispatch. Failed/incomplete records block; no rollback or new identity.
export async function claimCheckRequest(runtime, input, { observeScopes, fs, guard = () => {} } = {}) {
  const request = checkJournalRequest(input);
  return context(runtime, async ctx => {
    if (!sameHost(request.binding.executionHost, ctx.host)) fail();
    await idle(ctx, observeScopes, fs); guard();
    const fingerprint = digest(JSON.stringify(request)), claim = { version: 1, request, fingerprint, recordedAt: now() };
    await record(ctx, slot(request.binding), { version: 1, binding: request.binding, fingerprint });
    await reserveAdmissionNonce(ctx.runtime, request.binding.nonce);
    await record(ctx, name('claim', request.binding.nonce), claim);
    return claim;
  }, true);
}
async function selected(ctx, input) {
  if (!keys(input, ['nonce', 'expectedFingerprint']) || !isUUID(input.nonce) || !hash(input.expectedFingerprint)) fail();
  const rows = await inventory(ctx), row = rows.find(row => row.claim.request.binding.nonce === input.nonce);
  if (!row || row.claim.fingerprint !== input.expectedFingerprint) fail();
  return row;
}
// Returns a launch ticket after fencing dispatch, NOT permission to dispatch it
// again. The only invocation of send is below, outside the host gate. Reply loss
// leaves dispatch present. No status/read function repairs or resends it.
export async function dispatchCheckRequest(runtime, input, { send, observeScopes, fs, guard = () => {} } = {}) {
  const query = structuredClone(input);
  if (typeof send !== 'function') fail();
  const claim = await context(runtime, async ctx => {
    const row = await selected(ctx, query);
    if (row.dispatch || row.started) fail();
    await idle(ctx, observeScopes, fs, query.nonce);
    guard(); await record(ctx, name('dispatch', query.nonce), { version: 1, fingerprint: row.claim.fingerprint, recordedAt: now() });
    return row.claim;
  });
  // The trusted callback must validate/freeze the runtime/task/attempt/approved
  // command again, start exactly this scope and await its own supervision. It is
  // never supplied by a model or serialized in the journal.
  return send(structuredClone(claim));
}
// Called by the trusted helper INSIDE its exact scope, before untrusted launch.
export async function startCheckRequest(runtime, input, { fs } = {}) {
  const query = structuredClone(input);
  return context(runtime, async ctx => {
    const row = await selected(ctx, query);
    if (!row.dispatch || row.started) fail();
    const containment = await observeCheckContainment(row.claim.request.binding, ctx.runtime, fs);
    await record(ctx, name('started', query.nonce), { version: 1, fingerprint: row.claim.fingerprint, containment, recordedAt: now() });
    return containment;
  });
}
// Historical claim/stage lookup for a trusted helper; no startup, liveness or
// replay authority is created by reading it.
export async function readCheckRequest(runtime, input) {
  const query = structuredClone(input);
  return context(runtime, async ctx => structuredClone(await selected(ctx, query)));
}
// Exact immutable per-attempt/index slot, never newest-directory/attempt
// selection. Used by the standard v2 check-launcher bridge; the check helper
// still verifies the selected nonce against its actual dedicated scope.
export async function readCheckRequestForIndex(runtime, input) {
  const query = structuredClone(input);
  if (!keys(query, ['task', 'attempt', 'index']) || !isUUID(query.task) || !(query.attempt === null || isUUID(query.attempt))
    || query.attempt === query.task || !Number.isInteger(query.index) || query.index < 0 || query.index > 7) fail();
  return context(runtime, async ctx => {
    const rows = await inventory(ctx), matches = rows.filter(row => {
      const binding = row.claim.request.binding;
      return binding.task === query.task && binding.attempt === query.attempt && binding.index === query.index;
    });
    if (matches.length !== 1) fail();
    return structuredClone(matches[0]);
  });
}
export async function inspectCheckJournal(runtime) {
  return context(runtime, async ctx => ({ executionHost: ctx.host,
    checks: (await inventory(ctx)).map(row => ({ binding: row.claim.request.binding, fingerprint: row.claim.fingerprint,
      stage: row.started ? 'START_RECORDED' : row.dispatch ? 'DISPATCH_RECORDED' : 'CLAIM_RECORDED' })),
    currentLiveness: 'UNVERIFIED', completionVerified: false, replayAllowed: false }));
}
export async function assertCheckJournalIdle(runtime, { observeScopes, fs } = {}) {
  return context(runtime, async ctx => {
    const rows = await idle(ctx, observeScopes, fs);
    return { idle: true, checks: rows.map(row => ({ binding: row.claim.request.binding, fingerprint: row.claim.fingerprint })),
      completionVerified: false, replayAllowed: false };
  });
}
