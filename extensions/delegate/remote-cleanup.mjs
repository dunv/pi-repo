// Internal dedicated remote cleanup, not SSH/model tools or local migration.
import { constants } from 'node:fs';
import { open, readFile, lstat, realpath, unlink, rmdir, readdir } from 'node:fs/promises';
import { join, isAbsolute, dirname } from 'node:path';
import { digest, runtimeFrom, privateJSON, writeTask, initiatorLabel } from './core.mjs';
import { withTaskLock } from './lock.mjs';
import { assertNoRemoteRevision } from './remote-revision-records.mjs';
import { loadWorkspace } from './workspace.mjs';
import { collectRemoteResultLocked } from './result-transfer.mjs';
import { transportGit, verifyCleanSourceHead } from './source-transfer.mjs';
import { assertNoPayloadMounts } from './repository.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { assertStoppedEvidence, validateContainment } from './containment.mjs';
import { admissionRecords, validateAdmissionRecords, assertNonceReservation, syncTask } from './admission-records.mjs';
import { assertPreparationReady, validatePreparationRecords, preparationClaim } from './preparation-records.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { CLEANUP_LIMITS, captureCleanupTree, removeCleanupTree, validateCleanupTree, validCleanupIdentity } from './cleanup-tree.mjs';

export const REMOTE_CLEANUP_PLAN = 'remote-cleanup.json', REMOTE_CLEANUP_CLOSING = 'remote-cleanup-closing.json';
const skip = ['task.json', REMOTE_CLEANUP_PLAN, REMOTE_CLEANUP_CLOSING];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const inside = (p, root) => p === root || p.startsWith(root + '/');
const identity = st => ({ device: st.dev, inode: st.ino });
const fail = () => { throw new Error('Remote cleanup refused; inspect retained evidence, no automatic retry, repair or fallback'); };
async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function optional(path) {
  try {
    const value = await privateJSON(path);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
    return value;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function privateRoot(path) {
  if (!isAbsolute(path) || await realpath(path) !== path) fail();
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) fail();
  return identity(st);
}
function paths(runtime, id) {
  return { worktrees: join(runtime.remoteSourceRoot, id) + '.worktrees', repo: join(runtime.remoteSourceRoot, id), scratch: join(runtime.state, id) };
}
async function configuration(runtimePath, expectedHost) {
  const runtime = await runtimeFrom(runtimePath), bytes = await readFile(runtimePath);
  if (!sameHost(expectedHost, await currentExecutionHost(runtime)) || !same(runtime, JSON.parse(bytes))
    || runtime.remotePreparationProtocol !== 1 || runtime.remoteAdmissionProtocol !== 1 || runtime.environmentProtocol !== 2
    || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1 || !runtime.workerSlice
    || !isAbsolute(runtime.remoteSourceRoot ?? '') || runtime.remoteSourceRoot === runtime.home
    || inside(runtime.remoteSourceRoot, runtime.state) || inside(runtime.state, runtime.remoteSourceRoot)) fail();
  const parents = { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) };
  if (same(parents.state, parents.source)) fail();
  return { runtime, seal: { path: runtimePath, sha256: digest(bytes) }, parents };
}
function request(input, deleting) {
  const fields = ['task', 'expectedHost', 'expectedNonce', 'expectedFingerprint', ...(deleting ? ['disposition', 'summary'] : [])];
  if (!keys(input, fields) || !isUUID(input.task) || !isUUID(input.expectedNonce) || !validHost(input.expectedHost) || !hash(input.expectedFingerprint)
    || (deleting && (!['used', 'discarded'].includes(input.disposition) || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000))) fail();
  return structuredClone(input);
}
function planHash(plan) { const { fingerprint: _fingerprint, ...body } = plan; return digest(JSON.stringify(body)); }
async function readPlan(path) {
  let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n
      || before.size > BigInt(CLEANUP_LIMITS.metadata)) fail();
    const data = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await fd.read(data, 0, data.length, 0);
    const after = await fd.stat({ bigint: true });
    if (bytesRead !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail();
    const value = JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
    return value;
  } finally { await fd.close(); }
}
async function writeControl(directory, name, value) {
  if (![REMOTE_CLEANUP_PLAN, REMOTE_CLEANUP_CLOSING].includes(name)) fail();
  const text = JSON.stringify(value) + '\n'; if (Buffer.byteLength(text) > CLEANUP_LIMITS.metadata) fail();
  const root = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const fd = await open(`/proc/self/fd/${root.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(text); await fd.sync(); } finally { await fd.close(); }
    await root.sync();
  } finally { await root.close(); }
}
function validatePlan(plan, context, req) {
  const { runtime, seal, parents } = context, target = paths(runtime, req.task), task = plan.task;
  if (!keys(plan, ['version', 'task', 'runtime', 'parents', 'resultFingerprint', 'preparation', 'admission', 'started', 'containment', 'trees', 'fingerprint'])
    || plan.version !== 1 || !hash(plan.fingerprint) || planHash(plan) !== plan.fingerprint || !same(plan.runtime, seal) || !same(plan.parents, parents)
    || !keys(plan.parents, ['state', 'source']) || !validCleanupIdentity(plan.parents.state) || !validCleanupIdentity(plan.parents.source)
    || plan.resultFingerprint !== req.expectedFingerprint || !task || task.version !== 2 || task.id !== req.task
    || task.nonce !== req.expectedNonce || !sameHost(task.executionHost, req.expectedHost) || task.closing !== undefined
    || task.remotePreparation !== 1 || task.remoteAdmission !== 1 || task.attempt !== undefined || task.profile !== undefined
    || !Array.isArray(task.checks) || task.checks.length || !isUUID(task.namespace) || !isUUID(task.owner?.session)
    || task.repo !== target.repo || task.directory !== target.scratch || task.repository?.main !== task.repo || task.repository?.common !== join(task.repo, '.git')
    || task.branch !== `delegate/${task.id}` || task.initiatorLabel !== initiatorLabel(task.owner)
    || task.worktree !== join(target.worktrees, `delegate-${task.initiatorLabel}-${task.id}`)
    || typeof plan.started !== 'boolean' || !keys(plan.trees, ['worktrees', 'repo', 'scratch'])) fail();
  validatePreparationRecords(task, plan.preparation);
  const admission = validateAdmissionRecords(task, plan.admission);
  if (!admission?.complete || !same(admission.intent.runtime, seal) || !same(plan.preparation.intent.runtime, seal)
    || !same(plan.trees.repo.identity, task.repository.mainIdentity)) fail();
  let count = 0, size = 0;
  for (const tree of Object.values(plan.trees)) {
    validateCleanupTree(tree); count += tree.entries.length;
    size += tree.entries.reduce((n, e) => n + e.size, 0);
  }
  if (count > CLEANUP_LIMITS.entries || size > CLEANUP_LIMITS.bytes) fail();
  if (plan.containment !== null) validateContainment(task, undefined, plan.containment);
  else if (plan.started) fail();
  return target;
}
async function currentGates(plan, context, req, observe) {
  const { runtime, seal, parents } = context, target = validatePlan(plan, context, req);
  await assertNoRemoteRevision(plan.task, runtime);
  if (!sameHost(req.expectedHost, await currentExecutionHost(runtime)) || digest(await readFile(seal.path)) !== seal.sha256
    || !same(parents, { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) })
    || !same(await preparationClaim(runtime, req.task), plan.preparation.claim)) fail();
  await assertNonceReservation(runtime, plan.preparation.claim.nonce); await assertNonceReservation(runtime, req.expectedNonce);
  const current = await observe(req.task), task = plan.task;
  if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
  const label = `pi:${task.namespace}:${task.nonce}`, matching = current.tasks.filter(row => row.label === label);
  if (matching.length > 1 || matching.some(row => row.id !== plan.admission.receipt.id || row.created !== plan.admission.receipt.created
    || !row.references?.includes(task.id))) fail();
  for (const row of current.tasks) if ((row.label === label || row.references?.includes(task.id)) && !['EXITED', 'KILLED'].includes(row.phase)) fail();
  if (plan.containment !== null) await assertStoppedEvidence(task, plan.containment);
  const mountinfo = await readFile('/proc/self/mountinfo', 'utf8');
  for (const path of Object.values(target)) assertNoPayloadMounts(path, [path], mountinfo);
  return target;
}
async function protectedPaths(target, sessionFiles) {
  if (!Array.isArray(sessionFiles) || sessionFiles.some(path => typeof path !== 'string' || !isAbsolute(path))) fail();
  for (const path of sessionFiles) {
    const actual = await realpath(path).catch(error => { if (error.code === 'ENOENT') return path; throw error; });
    if (Object.values(target).some(root => inside(path, root) || inside(actual, root))) fail();
  }
}
async function inventories(target, expected, partial) {
  const budget = { entries: 0, bytes: 0 }, trees = {};
  for (const name of ['worktrees', 'repo', 'scratch']) trees[name] = await captureCleanupTree(target[name], {
    expected: expected?.[name] ?? null, allowMissing: partial && name !== 'scratch', skipRoot: name === 'scratch' ? skip : [], budget });
  if (!partial && expected && !same(trees, expected)) fail();
  return trees;
}
async function privateRepository(task, runtime, result) {
  const registrations = (await transportGit(runtime, task.repo, ['worktree', 'list', '--porcelain', '-z'])).toString('utf8').split('\0\0').filter(Boolean).map(r => r.split('\0'));
  if (registrations.length !== 2 || !registrations.some(r => r[0] === `worktree ${task.repo}` && r.includes('branch refs/heads/source'))
    || !registrations.some(r => r[0] === `worktree ${task.worktree}` && r.includes(`branch refs/heads/${task.branch}`))
    || registrations.some(r => r.some(s => /^(?:locked|prunable)(?: |$)/.test(s)))) fail();
  const refs = (await transportGit(runtime, task.repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toString('utf8').trim().split('\n').sort();
  if (!same(refs, [`refs/heads/${task.branch} ${result.source.head.oid}`, `refs/heads/source ${task.sourceHead}`].sort())) fail();
  if ((await readdir(task.repo + '.worktrees')).length !== 1 || dirname(task.worktree) !== task.repo + '.worktrees') fail();
  await verifyCleanSourceHead(task.repo, runtime, task.sourceHead);
}
async function closingRecord(plan) {
  const value = await optional(join(plan.task.directory, REMOTE_CLEANUP_CLOSING));
  if (value !== null) {
    const st = await lstat(join(plan.task.directory, REMOTE_CLEANUP_CLOSING));
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600
      || !keys(value, ['version', 'task', 'nonce', 'planHash']) || value.version !== 1 || value.task !== plan.task.id
      || value.nonce !== plan.task.nonce || value.planHash !== plan.fingerprint) fail();
  }
  return value;
}
async function manifest(plan, partial) {
  const marker = await closingRecord(plan), current = await optional(join(plan.task.directory, 'task.json'));
  // Missing metadata is not evidence that closing ever happened. Only the
  // durable post-closing binding can permit absence after deletion started.
  if (current === null) { if (!partial || !marker) fail(); return 'CLOSING'; }
  const st = await lstat(join(plan.task.directory, 'task.json'));
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) fail();
  if (same(current, { ...plan.task, closing: true })) return 'CLOSING';
  if (same(current, plan.task) && marker === null) return 'PLANNED';
  fail();
}
async function begin(context, req, observe, guard) {
  const { runtime, seal, parents } = context, target = paths(runtime, req.task), collectRequest = { task: req.task, expectedHost: req.expectedHost, expectedNonce: req.expectedNonce };
  const result = await collectRemoteResultLocked(seal.path, runtime, collectRequest, { observe, guard });
  if (result.fingerprint !== req.expectedFingerprint) fail();
  const task = await loadWorkspace(runtime, req.task);
  await privateRepository(task, runtime, result);
  const plan = { version: 1, task, runtime: seal, parents, resultFingerprint: result.fingerprint,
    preparation: await assertPreparationReady(task, runtime, seal.path), admission: await admissionRecords(task),
    started: await exists(join(task.directory, 'started.json')), containment: await optional(join(task.directory, 'containment.json')),
    trees: await inventories(target, null, false) };
  plan.fingerprint = planHash(plan); validatePlan(plan, context, req); await manifest(plan, false);
  const fresh = await collectRemoteResultLocked(seal.path, runtime, collectRequest, { observe, guard });
  if (fresh.fingerprint !== req.expectedFingerprint) fail();
  await privateRepository(task, runtime, fresh);
  await currentGates(plan, context, req, observe); await inventories(target, plan.trees, false);
  guard(); await writeControl(task.directory, REMOTE_CLEANUP_PLAN, plan);
  return plan;
}

export async function inspectRemoteCleanup(runtimePath, input, { observe } = {}) {
  const req = request(input, false);
  if (typeof observe !== 'function') fail();
  const context = await configuration(runtimePath, req.expectedHost), { runtime } = context;
  return withTaskLock(runtime, req.task, false, async () => {
    const target = paths(runtime, req.task), plan = await readPlan(join(target.scratch, REMOTE_CLEANUP_PLAN));
    if (!plan) {
      const claim = await preparationClaim(runtime, req.task); if (!sameHost(claim.host, req.expectedHost)) fail();
      return { task: req.task, cleanup: 'NO_PLAN', pathsPresent: Object.fromEntries(await Promise.all(Object.entries(target).map(async ([name, path]) => [name, await exists(path)]))),
        accepted: false, recovery: 'INSPECT_ONLY', historicalCompletion: false };
    }
    await currentGates(plan, context, req, observe);
    const stage = await manifest(plan, true), trees = await inventories(target, plan.trees, stage === 'CLOSING' && await closingRecord(plan) !== null);
    return { task: req.task, cleanup: stage, closingSealed: await closingRecord(plan) !== null, fingerprint: plan.fingerprint,
      pathsPresent: Object.fromEntries(Object.entries(trees).map(([name, tree]) => [name, tree !== null])),
      accepted: false, recovery: 'EXPLICIT_CLEANUP_ONLY', historicalCompletion: false };
  });
}
export async function cleanupRemoteWorkspace(runtimePath, input, { observe, guard = () => {}, sessionFiles = [] } = {}) {
  const req = request(input, true), protectedFiles = structuredClone(sessionFiles);
  if (typeof observe !== 'function') fail();
  const context = await configuration(runtimePath, req.expectedHost), { runtime } = context;
  return withTaskLock(runtime, req.task, false, async () => {
    const target = paths(runtime, req.task);
    await protectedPaths(target, protectedFiles);
    let plan = await readPlan(join(target.scratch, REMOTE_CLEANUP_PLAN));
    if (!plan) plan = await begin(context, req, observe, guard);
    await currentGates(plan, context, req, observe);
    const stage = await manifest(plan, true);
    if (stage === 'PLANNED') {
      // A crash after plan creation but before closing must repeat the complete
      // initial result/registration/inventory gates, never skip them by a flag.
      const result = await collectRemoteResultLocked(runtimePath, runtime,
        { task: req.task, expectedHost: req.expectedHost, expectedNonce: req.expectedNonce }, { observe, guard });
      if (result.fingerprint !== req.expectedFingerprint) fail();
      await privateRepository(plan.task, runtime, result); await inventories(target, plan.trees, false);
      guard(); await writeTask({ ...plan.task, closing: true }); await syncTask(plan.task);
    }
    if (await closingRecord(plan) === null) {
      // A closing flag without this seal is still pre-deletion: all original
      // roots/files must remain intact. Never invent a seal from partial data.
      await inventories(target, plan.trees, false); await currentGates(plan, context, req, observe);
      guard();
      await writeControl(target.scratch, REMOTE_CLEANUP_CLOSING,
        { version: 1, task: req.task, nonce: req.expectedNonce, planHash: plan.fingerprint });
    }
    await inventories(target, plan.trees, true); await currentGates(plan, context, req, observe);
    guard(); // Disconnect here retains a closing plan; no automatic continuation.
    for (const name of ['worktrees', 'repo', 'scratch']) {
      if (!same(await readPlan(join(target.scratch, REMOTE_CLEANUP_PLAN)), plan) || await closingRecord(plan) === null) fail();
      await manifest(plan, true);
      await currentGates(plan, context, req, observe); await protectedPaths(target, protectedFiles);
      await removeCleanupTree(target[name], plan.trees[name], { skipRoot: name === 'scratch' ? skip : [], keepRoot: name === 'scratch' });
    }
    // No source or gate-file recreation. Copied evidence is binding provenance;
    // actual backend/boot/scope liveness is queried again before the final unlink.
    await currentGates(plan, context, req, observe); await inventories(target, plan.trees, true); await manifest(plan, true);
    if (!same(await readPlan(join(target.scratch, REMOTE_CLEANUP_PLAN)), plan)) fail();
    const root = await open(target.scratch, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!same(identity(await root.stat()), plan.trees.scratch.identity)) fail();
      if (await exists(join(target.scratch, 'task.json'))) await unlink(`/proc/self/fd/${root.fd}/task.json`);
      await root.sync();
      if (await closingRecord(plan) === null) fail();
      await unlink(`/proc/self/fd/${root.fd}/${REMOTE_CLEANUP_CLOSING}`); await root.sync();
      await unlink(`/proc/self/fd/${root.fd}/${REMOTE_CLEANUP_PLAN}`); await root.sync();
      if (!same(identity(await lstat(target.scratch)), plan.trees.scratch.identity)) fail();
      await rmdir(target.scratch);
    } finally { await root.close(); }
    const parent = await open(runtime.state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
    return { task: req.task, executionHost: req.expectedHost, disposition: req.disposition, summary: req.summary,
      removed: Object.values(target), localMirrorCleanup: false, archived: false };
  });
}
