// Internal dedicated remote cleanup, not SSH/model tools or local migration.
// Initial and FIRST-revision APIs share deletion mechanics, never authority:
// separate plan files/versions and exact original/current attempt bindings.
import { constants } from 'node:fs';
import { open, readFile, lstat, realpath, unlink, rmdir, readdir } from 'node:fs/promises';
import { join, isAbsolute, dirname } from 'node:path';
import { digest, runtimeFrom, privateJSON, writeTask, initiatorLabel, workerBackend } from './core.mjs';
import { withTaskLock } from './lock.mjs';
import { assertNoRemoteRevision, revisionClaim, validateRevisionClaim, assertRevisionAttempt,
  REVISION_CLEANUP_PLAN, REVISION_CLEANUP_CLOSING } from './remote-revision-records.mjs';
import { validateRemoteRevisionEvidence } from './remote-revision.mjs';
import { loadRemoteRevisionAdmission, validateRevisionAdmissionRecords, remoteRevisionAdmissionClaim } from './remote-revision-admission.mjs';
import { loadWorkspace } from './workspace.mjs';
import { collectRemoteResultLocked } from './result-transfer.mjs';
import { collectRemoteRevisionResultLocked } from './remote-revision-result.mjs';
import { transportGit, verifyCleanSourceHead } from './source-transfer.mjs';
import { assertNoPayloadMounts } from './repository.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { assertStoppedEvidence, validateContainment } from './containment.mjs';
import { admissionRecords, validateAdmissionRecords, admissionPlanHash, assertNonceReservation, syncTask } from './admission-records.mjs';
import { assertPreparationReady, validatePreparationRecords, preparationClaim } from './preparation-records.mjs';
import { assertTaskEnvironment, validateEnvironmentRoute } from './environments.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { validRemoteOwner } from './owner.mjs';
import { CLEANUP_LIMITS, captureCleanupTree, removeCleanupTree, validateCleanupTree, validCleanupIdentity } from './cleanup-tree.mjs';

export const REMOTE_CLEANUP_PLAN = 'remote-cleanup.json', REMOTE_CLEANUP_CLOSING = 'remote-cleanup-closing.json';
const controls = revision => revision ? { plan: REVISION_CLEANUP_PLAN, closing: REVISION_CLEANUP_CLOSING }
  : { plan: REMOTE_CLEANUP_PLAN, closing: REMOTE_CLEANUP_CLOSING };
const skipped = context => ['task.json', context.control.plan, context.control.closing];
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
async function configuration(runtimePath, expectedHost, revision) {
  const runtime = await runtimeFrom(runtimePath), bytes = await readFile(runtimePath);
  if (!sameHost(expectedHost, await currentExecutionHost(runtime)) || !same(runtime, JSON.parse(bytes))
    || runtime.remotePreparationProtocol !== 1 || runtime.remoteAdmissionProtocol !== 1 || runtime.environmentProtocol !== 2
    || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1 || !runtime.workerSlice
    || revision && (runtime.remoteRevisionPreparationProtocol !== 1 || runtime.remoteRevisionAdmissionProtocol !== 1 || runtime.revisionProtocol !== 1)
    || !isAbsolute(runtime.remoteSourceRoot ?? '') || runtime.remoteSourceRoot === runtime.home
    || inside(runtime.remoteSourceRoot, runtime.state) || inside(runtime.state, runtime.remoteSourceRoot)) fail();
  const parents = { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) };
  if (same(parents.state, parents.source)) fail();
  return { runtime, seal: { path: runtimePath, sha256: digest(bytes) }, parents, revision, control: controls(revision) };
}
function request(input, deleting, revision) {
  const fields = ['task', ...(revision ? ['attempt'] : []), 'expectedHost', 'expectedNonce', 'expectedFingerprint', ...(deleting ? ['disposition', 'summary'] : [])];
  if (!keys(input, fields) || !isUUID(input.task) || !isUUID(input.expectedNonce) || !validHost(input.expectedHost) || !hash(input.expectedFingerprint)
    || revision && (!isUUID(input.attempt) || input.attempt === input.task)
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
  if (![REMOTE_CLEANUP_PLAN, REMOTE_CLEANUP_CLOSING, REVISION_CLEANUP_PLAN, REVISION_CLEANUP_CLOSING].includes(name)) fail();
  const text = JSON.stringify(value) + '\n'; if (Buffer.byteLength(text) > CLEANUP_LIMITS.metadata) fail();
  const root = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const fd = await open(`/proc/self/fd/${root.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(text); await fd.sync(); } finally { await fd.close(); }
    await root.sync();
  } finally { await root.close(); }
}
function validateRevision(plan, context, req) {
  const proof = plan.revision, task = plan.task, { runtime, seal } = context;
  if (!keys(proof, ['candidate', 'preparation', 'admission', 'started', 'containment']) || typeof proof.started !== 'boolean') fail();
  const candidate = validateRevisionClaim(proof.candidate, task.id);
  if (!same(plan.admission.intent.argv, [runtime.launcher, seal.path, task.id])) fail();
  if (candidate.attempt !== req.attempt || candidate.previousNonce !== task.nonce || candidate.taskHash !== admissionPlanHash(task)
    || !sameHost(candidate.host, task.executionHost)) fail();
  const preparation = validateRemoteRevisionEvidence(proof.preparation, candidate);
  if (!preparation.complete || preparation.directory !== join(task.directory, 'revisions', candidate.attempt) || !same(preparation.intent.runtime, seal)
    || preparation.plan.checkedInitialResult !== undefined || Object.hasOwn(preparation, 'predecessor')) fail();
  const admission = validateRevisionAdmissionRecords(candidate, preparation, proof.admission);
  if (!admission?.complete || admission.claim.nonce !== req.expectedNonce || admission.intent.namespace !== task.namespace
    || !same(admission.intent.runtime, seal) || !same(admission.intent.argv, [runtime.launcher, seal.path, task.id, candidate.attempt])) fail();
  workerBackend(preparation.plan, runtime); assertTaskEnvironment(task, runtime); validateEnvironmentRoute(preparation.plan, task.execution);
  if (proof.containment !== null) validateContainment(task, candidate.attempt, proof.containment);
  else if (proof.started) fail();
}
function validatePlan(plan, context, req) {
  const { runtime, seal, parents, revision } = context, target = paths(runtime, req.task), task = plan.task;
  if (!keys(plan, ['version', 'task', 'runtime', 'parents', 'resultFingerprint', 'preparation', 'admission', 'started', 'containment', 'trees', 'fingerprint', ...(revision ? ['revision'] : [])])
    || plan.version !== (revision ? 2 : 1) || !hash(plan.fingerprint) || planHash(plan) !== plan.fingerprint || !same(plan.runtime, seal) || !same(plan.parents, parents)
    || !keys(plan.parents, ['state', 'source']) || !validCleanupIdentity(plan.parents.state) || !validCleanupIdentity(plan.parents.source)
    || plan.resultFingerprint !== req.expectedFingerprint || !task || task.version !== 2 || task.id !== req.task
    || (!revision && task.nonce !== req.expectedNonce) || !sameHost(task.executionHost, req.expectedHost) || task.closing !== undefined
    || task.remotePreparation !== 1 || task.remoteAdmission !== 1 || task.attempt !== undefined || task.profile !== undefined
    || !Array.isArray(task.checks) || task.checks.length || !isUUID(task.namespace) || !validRemoteOwner(task.owner)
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
  if (revision) validateRevision(plan, context, req);
  return target;
}
async function currentGates(plan, context, req, observe) {
  const { runtime, seal, parents, revision } = context, target = validatePlan(plan, context, req), task = plan.task;
  if (revision) {
    const proof = plan.revision;
    if (!same(await revisionClaim(runtime, req.task), proof.candidate)
      || !same(await remoteRevisionAdmissionClaim(runtime, proof.candidate), proof.admission.claim)) fail();
    await assertRevisionAttempt(runtime, proof.candidate.attempt); await assertNonceReservation(runtime, proof.candidate.nonce);
    await assertNonceReservation(runtime, proof.admission.claim.nonce);
  } else await assertNoRemoteRevision(task, runtime);
  if (!sameHost(req.expectedHost, await currentExecutionHost(runtime)) || digest(await readFile(seal.path)) !== seal.sha256
    || !same(parents, { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) })
    || !same(await preparationClaim(runtime, req.task), plan.preparation.claim)) fail();
  await assertNonceReservation(runtime, plan.preparation.claim.nonce); await assertNonceReservation(runtime, task.nonce);
  const current = await observe(req.task);
  if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
  const jobs = [{ nonce: task.nonce, receipt: plan.admission.receipt }];
  if (revision) jobs.push({ nonce: plan.revision.admission.claim.nonce, receipt: plan.revision.admission.receipt });
  const labels = jobs.map(job => `pi:${task.namespace}:${job.nonce}`);
  if (revision && current.tasks.some(row => row.references?.includes(task.id) && !labels.includes(row.label))) fail();
  for (const [index, job] of jobs.entries()) {
    const matching = current.tasks.filter(row => row.label === labels[index]);
    if (matching.length > 1 || matching.some(row => row.id !== job.receipt.id || row.created !== job.receipt.created || !row.references?.includes(task.id))) fail();
  }
  for (const row of current.tasks) if ((labels.includes(row.label) || row.references?.includes(task.id)) && !['EXITED', 'KILLED'].includes(row.phase)) fail();
  if (plan.containment !== null) await assertStoppedEvidence(task, plan.containment, undefined);
  if (revision && plan.revision.containment !== null) await assertStoppedEvidence(task, plan.revision.containment, req.attempt);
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
async function inventories(context, target, expected, partial) {
  const budget = { entries: 0, bytes: 0 }, trees = {};
  for (const name of ['worktrees', 'repo', 'scratch']) trees[name] = await captureCleanupTree(target[name], {
    expected: expected?.[name] ?? null, allowMissing: partial && name !== 'scratch', skipRoot: name === 'scratch' ? skipped(context) : [], budget });
  if (!partial && expected && !same(trees, expected)) fail();
  return trees;
}
async function privateRepository(task, runtime, result, sourceOptions = {}) {
  const registrations = (await transportGit(runtime, task.repo, ['worktree', 'list', '--porcelain', '-z'])).toString('utf8').split('\0\0').filter(Boolean).map(r => r.split('\0'));
  if (registrations.length !== 2 || !registrations.some(r => r[0] === `worktree ${task.repo}` && r.includes('branch refs/heads/source'))
    || !registrations.some(r => r[0] === `worktree ${task.worktree}` && r.includes(`branch refs/heads/${task.branch}`))
    || registrations.some(r => r.some(s => /^(?:locked|prunable)(?: |$)/.test(s)))) fail();
  const refs = (await transportGit(runtime, task.repo, ['for-each-ref', '--format=%(refname) %(objectname)'])).toString('utf8').trim().split('\n').sort();
  if (!same(refs, [`refs/heads/${task.branch} ${result.source.head.oid}`, `refs/heads/source ${task.sourceHead}`].sort())) fail();
  if ((await readdir(task.repo + '.worktrees')).length !== 1 || dirname(task.worktree) !== task.repo + '.worktrees') fail();
  await verifyCleanSourceHead(task.repo, runtime, task.sourceHead, sourceOptions);
}
async function closingRecord(plan, context, req) {
  const value = await optional(join(plan.task.directory, context.control.closing));
  if (value !== null) {
    const st = await lstat(join(plan.task.directory, context.control.closing));
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600
      || !keys(value, ['version', 'task', 'nonce', 'planHash', ...(context.revision ? ['attempt'] : [])]) || value.version !== plan.version || value.task !== plan.task.id
      || value.nonce !== req.expectedNonce || value.planHash !== plan.fingerprint || context.revision && value.attempt !== req.attempt) fail();
  }
  return value;
}
async function manifest(plan, context, req, partial) {
  const marker = await closingRecord(plan, context, req), current = await optional(join(plan.task.directory, 'task.json'));
  if (current === null) { if (!partial || !marker) fail(); return 'CLOSING'; }
  const st = await lstat(join(plan.task.directory, 'task.json'));
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) fail();
  if (same(current, { ...plan.task, closing: true })) return 'CLOSING';
  if (same(current, plan.task) && marker === null) return 'PLANNED';
  fail();
}
function collectRequest(context, req) {
  return { task: req.task, expectedHost: req.expectedHost, expectedNonce: req.expectedNonce, ...(context.revision ? { attempt: req.attempt } : {}) };
}
async function collect(context, req, observe, guard) {
  return (context.revision ? collectRemoteRevisionResultLocked : collectRemoteResultLocked)(context.seal.path, context.runtime, collectRequest(context, req), { observe, guard });
}
async function begin(context, req, observe, guard) {
  const { runtime, seal, parents, revision } = context, target = paths(runtime, req.task);
  const result = await collect(context, req, observe, guard);
  if (result.fingerprint !== req.expectedFingerprint) fail();
  const task = await loadWorkspace(runtime, req.task); await privateRepository(task, runtime, result);
  let proof;
  if (revision) {
    const state = await loadRemoteRevisionAdmission(seal.path, runtime, collectRequest(context, req)), { initial: _initial, ...preparation } = state.preparation;
    proof = { candidate: state.candidate, preparation, admission: state.admission,
      started: await exists(join(preparation.directory, 'started.json')), containment: await optional(join(preparation.directory, 'containment.json')) };
  }
  const plan = { version: revision ? 2 : 1, task, runtime: seal, parents, resultFingerprint: result.fingerprint,
    preparation: await assertPreparationReady(task, runtime, seal.path), admission: await admissionRecords(task),
    started: await exists(join(task.directory, 'started.json')), containment: await optional(join(task.directory, 'containment.json')),
    trees: await inventories(context, target, null, false), ...(revision ? { revision: proof } : {}) };
  plan.fingerprint = planHash(plan); validatePlan(plan, context, req); await manifest(plan, context, req, false);
  const fresh = await collect(context, req, observe, guard); if (fresh.fingerprint !== req.expectedFingerprint) fail();
  await privateRepository(task, runtime, fresh);
  await currentGates(plan, context, req, observe); await inventories(context, target, plan.trees, false);
  guard(); await writeControl(task.directory, context.control.plan, plan);
  return plan;
}
async function inspectCleanup(runtimePath, input, { observe } = {}, revision) {
  const req = request(input, false, revision); if (typeof observe !== 'function') fail();
  const context = await configuration(runtimePath, req.expectedHost, revision), { runtime, control } = context;
  return withTaskLock(runtime, req.task, false, async () => {
    const target = paths(runtime, req.task), plan = await readPlan(join(target.scratch, control.plan));
    if (!plan) {
      const claim = await preparationClaim(runtime, req.task); if (!sameHost(claim.host, req.expectedHost)) fail();
      if (revision) {
        const candidate = await revisionClaim(runtime, req.task), admission = candidate && await remoteRevisionAdmissionClaim(runtime, candidate);
        if (!candidate || candidate.attempt !== req.attempt || !sameHost(candidate.host, req.expectedHost) || admission?.nonce !== req.expectedNonce) fail();
      }
      return { task: req.task, ...(revision ? { attempt: req.attempt } : {}), cleanup: 'NO_PLAN', pathsPresent: Object.fromEntries(await Promise.all(Object.entries(target).map(async ([name, path]) => [name, await exists(path)]))),
        accepted: false, recovery: 'INSPECT_ONLY', historicalCompletion: false };
    }
    await currentGates(plan, context, req, observe);
    const stage = await manifest(plan, context, req, true), sealed = await closingRecord(plan, context, req) !== null;
    const trees = await inventories(context, target, plan.trees, stage === 'CLOSING' && sealed);
    return { task: req.task, ...(revision ? { attempt: req.attempt } : {}), cleanup: stage, closingSealed: sealed, fingerprint: plan.fingerprint,
      pathsPresent: Object.fromEntries(Object.entries(trees).map(([name, tree]) => [name, tree !== null])),
      accepted: false, recovery: 'EXPLICIT_CLEANUP_ONLY', historicalCompletion: false };
  });
}
async function cleanup(runtimePath, input, { observe, guard = () => {}, sessionFiles = [] } = {}, revision) {
  const req = request(input, true, revision), protectedFiles = structuredClone(sessionFiles); if (typeof observe !== 'function') fail();
  const context = await configuration(runtimePath, req.expectedHost, revision), { runtime, control } = context;
  return withTaskLock(runtime, req.task, false, async () => {
    const target = paths(runtime, req.task); await protectedPaths(target, protectedFiles);
    let plan = await readPlan(join(target.scratch, control.plan)); if (!plan) plan = await begin(context, req, observe, guard);
    await currentGates(plan, context, req, observe);
    const stage = await manifest(plan, context, req, true);
    if (stage === 'PLANNED') {
      const result = await collect(context, req, observe, guard); if (result.fingerprint !== req.expectedFingerprint) fail();
      await privateRepository(plan.task, runtime, result); await inventories(context, target, plan.trees, false);
      guard(); await writeTask({ ...plan.task, closing: true }); await syncTask(plan.task);
    }
    if (await closingRecord(plan, context, req) === null) {
      // Without the post-closing seal ALL original data must still exist. Missing
      // metadata is never evidence that deletion was authorized or completed.
      await inventories(context, target, plan.trees, false); await currentGates(plan, context, req, observe); guard();
      await writeControl(target.scratch, control.closing, { version: plan.version, task: req.task, nonce: req.expectedNonce, planHash: plan.fingerprint,
        ...(revision ? { attempt: req.attempt } : {}) });
    }
    await inventories(context, target, plan.trees, true); await currentGates(plan, context, req, observe); guard();
    for (const name of ['worktrees', 'repo', 'scratch']) {
      if (!same(await readPlan(join(target.scratch, control.plan)), plan) || await closingRecord(plan, context, req) === null) fail();
      await manifest(plan, context, req, true);
      await currentGates(plan, context, req, observe); await protectedPaths(target, protectedFiles);
      await removeCleanupTree(target[name], plan.trees[name], { skipRoot: name === 'scratch' ? skipped(context) : [], keepRoot: name === 'scratch' });
    }
    // Copied records preserve bindings, never historical stopped=true proof.
    // Actual backend/boot/scope/claims/fences still apply after source is gone.
    await currentGates(plan, context, req, observe); await inventories(context, target, plan.trees, true); await manifest(plan, context, req, true);
    if (!same(await readPlan(join(target.scratch, control.plan)), plan)) fail();
    const root = await open(target.scratch, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!same(identity(await root.stat()), plan.trees.scratch.identity)) fail();
      if (await exists(join(target.scratch, 'task.json'))) await unlink(`/proc/self/fd/${root.fd}/task.json`);
      await root.sync(); if (await closingRecord(plan, context, req) === null) fail();
      await unlink(`/proc/self/fd/${root.fd}/${control.closing}`); await root.sync();
      await unlink(`/proc/self/fd/${root.fd}/${control.plan}`); await root.sync();
      if (!same(identity(await lstat(target.scratch)), plan.trees.scratch.identity)) fail(); await rmdir(target.scratch);
    } finally { await root.close(); }
    const parent = await open(runtime.state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
    return { task: req.task, ...(revision ? { attempt: req.attempt } : {}), executionHost: req.expectedHost, disposition: req.disposition, summary: req.summary,
      removed: Object.values(target), localMirrorCleanup: false, archived: false };
  });
}
// Storage/registration verification only, shared by the separate checked API.
// This grants no task/result/cleanup authority and performs no deletion.
export { privateRepository as verifyPrivateCleanupRepository };
export const inspectRemoteCleanup = (runtimePath, input, options) => inspectCleanup(runtimePath, input, options, false);
export const cleanupRemoteWorkspace = (runtimePath, input, options) => cleanup(runtimePath, input, options, false);
export const inspectRemoteRevisionCleanup = (runtimePath, input, options) => inspectCleanup(runtimePath, input, options, true);
export const cleanupRemoteRevisionWorkspace = (runtimePath, input, options) => cleanup(runtimePath, input, options, true);
