// Internal checked INITIAL/ONE FIRST cleanup. No native endpoint or live opt-in.
// Complete independently retained result envelopes are required on EVERY call;
// compact scratch plans are not an archive, source acceptance or replay authority.
import { constants } from 'node:fs';
import { open, readFile, lstat, realpath, unlink, rmdir, readdir } from 'node:fs/promises';
import { join, dirname, basename, isAbsolute, normalize } from 'node:path';
import { runtimeFrom, digest, writeTask, initiatorLabel, verificationProfile, workerBackend } from './core.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { loadWorkspace } from './workspace.mjs';
import { assertStopped, assertStoppedEvidence } from './containment.mjs';
import { assertTaskEnvironment, validateEnvironmentRoute } from './environments.mjs';
import { validatePolicy, sealedJSON } from './prepared.mjs';
import { matchRemotePreparedTemplate } from './remote-check-prepared.mjs';
import { taskSourceOptions } from './inert-source-lifecycle.mjs';
import { assertPreparationReady, validatePreparationRecords, preparationClaim } from './preparation-records.mjs';
import { admissionRecords, validateAdmissionRecords, admissionPlanHash, assertNonceReservation, syncTask } from './admission-records.mjs';
import { assertNoRemoteRevision, revisionClaim, validateRevisionClaim, assertRevisionAttempt } from './remote-revision-records.mjs';
import { validateRemoteRevisionEvidence } from './remote-revision.mjs';
import { loadRemoteRevisionAdmission, validateRevisionAdmissionRecords, remoteRevisionAdmissionClaim } from './remote-revision-admission.mjs';
import { checkedInitialBinding, validateRetainedCheckedInitialResult, collectCheckedInitialResultLocked } from './checked-result.mjs';
import { checkedFirstBinding, validateRetainedCheckedFirstResult, collectCheckedFirstResultLocked } from './checked-first-result.mjs';
import { checkedArtifactBytes } from './checked-evidence.mjs';
import { assertCheckJournalIdle, readCheckRequest } from './check-journal.mjs';
import { observeSystemdChecks } from './check-systemd.mjs';
import { assertNoPayloadMounts } from './repository.mjs';
// Pure Linux mount-coordinate validator; these are all EXECUTION-host paths.
import { assertControllerStorageDisjoint as assertCleanupStorageDisjoint } from './controller-intent.mjs';
import { verifyPrivateCleanupRepository } from './remote-cleanup.mjs';
import { CLEANUP_LIMITS, CHECKED_OUTPUT_BYTES, validateCleanupTree, captureCleanupTree, removeCleanupTree } from './cleanup-tree.mjs';

// Reuse existing recognized launch-blocking filenames, NEVER legacy formats or
// automatic mode detection. Legacy validators refuse the distinct kind/keys.
const names = first => first ? { plan: 'remote-revision-cleanup.json', seal: 'remote-revision-cleanup-closing.json' }
  : { plan: 'remote-cleanup.json', seal: 'remote-cleanup-closing.json' };
const ALL_CONTROLS = ['remote-cleanup.json', 'remote-cleanup-closing.json', 'remote-revision-cleanup.json', 'remote-revision-cleanup-closing.json'];
const KIND = 'remote-checked-cleanup', same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const inside = (p, root) => p === root || p.startsWith(root + '/');
const identity = st => ({ device: Number(st.dev), inode: Number(st.ino) });
const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String).join(':');
const fail = () => { throw new Error('Checked remote cleanup refused; retain evidence, no automatic continuation, repair or replay'); };
const limits = Object.freeze({ entries: CLEANUP_LIMITS.entries, bytes: CLEANUP_LIMITS.bytes, outputBytes: CHECKED_OUTPUT_BYTES });
function request(input, first, deleting) {
  const fields = ['task', ...(first ? ['attempt'] : []), 'expectedHost', 'expectedNonce', 'expectedFingerprint', ...(deleting ? ['disposition', 'summary'] : [])];
  if (!keys(input, fields) || !isUUID(input.task) || !isUUID(input.expectedNonce) || !validHost(input.expectedHost) || !hash(input.expectedFingerprint)
    || first && (!isUUID(input.attempt) || input.attempt === input.task)
    || deleting && (!['used', 'discarded'].includes(input.disposition) || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000)) fail();
  return structuredClone(input);
}
async function exists(path) { try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
async function privateRoot(path) {
  const st = await lstat(path);
  if (!isAbsolute(path) || normalize(path) !== path || await realpath(path) !== path || !st.isDirectory() || st.isSymbolicLink()
    || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) fail();
  return identity(st);
}
function paths(runtime, task) {
  return { worktrees: join(runtime.remoteSourceRoot, task) + '.worktrees', repo: join(runtime.remoteSourceRoot, task), scratch: join(runtime.state, task) };
}
async function configuration(runtimePath, req, options, first) {
  // Capture callback refs AND all caller-owned data before the first await.
  const { observe, observeScopes, fs, guard = () => {}, sessionFiles = [], result, previous = null } = options ?? {};
  if (typeof observe !== 'function' || typeof guard !== 'function') fail();
  const retained = structuredClone({ result, previous, sessionFiles });
  const bytes = await readFile(runtimePath), runtime = await runtimeFrom(runtimePath);
  if (!same(runtime, JSON.parse(bytes)) || !sameHost(req.expectedHost, await currentExecutionHost(runtime))
    || runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1 || runtime.workerSlice !== 'pi-delegates.slice'
    || runtime.environmentProtocol !== 2 || runtime.remotePreparationProtocol !== 1 || runtime.remoteAdmissionProtocol !== 1
    || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1
    || first && (runtime.revisionProtocol !== 1 || runtime.remoteRevisionPreparationProtocol !== 1 || runtime.remoteRevisionAdmissionProtocol !== 1)
    || !isAbsolute(runtime.remoteSourceRoot ?? '') || runtime.remoteSourceRoot === runtime.home
    || inside(runtime.remoteSourceRoot, runtime.state) || inside(runtime.state, runtime.remoteSourceRoot)) fail();
  const parents = { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) };
  if (same(parents.state, parents.source)) fail();
  return { runtime, runtimeSeal: { path: runtimePath, sha256: digest(bytes) }, parents, first, control: names(first), ...retained,
    observe, observeScopes: observeScopes ?? (() => observeSystemdChecks(runtime)), fs, guard };
}
function planHash(plan) { const { fingerprint: _fingerprint, ...body } = plan; return digest(JSON.stringify(body)); }
async function readControl(path) {
  let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    const st = await fd.stat({ bigint: true });
    if (!st.isFile() || st.uid !== BigInt(process.getuid()) || (st.mode & 0o7777n) !== 0o600n || st.nlink !== 1n || st.size > BigInt(CLEANUP_LIMITS.metadata)) fail();
    const data = Buffer.alloc(Number(st.size) + 1), { bytesRead } = await fd.read(data, 0, data.length, 0);
    if (bytesRead !== Number(st.size) || stamp(st) !== stamp(await fd.stat({ bigint: true })) || stamp(st) !== stamp(await lstat(path, { bigint: true }))) fail();
    const value = JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
    return value;
  } finally { await fd.close(); }
}
async function writeControl(root, name, value, expectedRoot) {
  if (!ALL_CONTROLS.includes(name)) fail();
  const bytes = JSON.stringify(value) + '\n'; if (Buffer.byteLength(bytes) > CLEANUP_LIMITS.metadata) fail();
  const parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!same(identity(await parent.stat()), expectedRoot) || !same(await privateRoot(root), expectedRoot)) fail();
    const fd = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
    await parent.sync();
    if (!same(await privateRoot(root), expectedRoot)) fail();
  } finally { await parent.close(); }
}
function validatePlan(plan, ctx, req, deleting) {
  const { runtime, runtimeSeal, parents, first } = ctx, task = plan.task, target = paths(runtime, req.task);
  if (!keys(plan, ['version', 'kind', 'first', 'task', 'runtime', 'parents', 'limits', 'preparation', 'admission', 'revision', 'resultFingerprint',
    'previousFingerprint', 'disposition', 'summary', 'trees', 'fingerprint']) || plan.version !== 1 || plan.kind !== KIND || plan.first !== first
    || !hash(plan.fingerprint) || planHash(plan) !== plan.fingerprint || !same(plan.runtime, runtimeSeal) || !same(plan.parents, parents) || !same(plan.limits, limits)
    || plan.resultFingerprint !== req.expectedFingerprint || !['used', 'discarded'].includes(plan.disposition) || typeof plan.summary !== 'string' || !plan.summary.trim() || plan.summary.length > 2000
    || deleting && (plan.disposition !== req.disposition || plan.summary !== req.summary)
    || !task || task.version !== 2 || task.id !== req.task || task.closing !== undefined || task.attempt !== undefined
    || task.remotePreparation !== 1 || task.remoteAdmission !== 1 || task.environment !== 'implementation-checked'
    || !sameHost(task.executionHost, req.expectedHost) || task.repo !== target.repo || task.directory !== target.scratch
    || task.repository?.main !== task.repo || task.repository?.common !== join(task.repo, '.git')
    || task.branch !== `delegate/${task.id}` || task.initiatorLabel !== initiatorLabel(task.owner)
    || task.worktree !== join(target.worktrees, `delegate-${task.initiatorLabel}-${task.id}`)
    || !keys(plan.trees, ['worktrees', 'repo', 'scratch']) || !same(plan.trees.repo.identity, task.repository.mainIdentity)) fail();
  validatePreparationRecords(task, plan.preparation);
  const admission = validateAdmissionRecords(task, plan.admission);
  if (!admission?.complete || !same(admission.intent.runtime, runtimeSeal) || !same(plan.preparation.intent.runtime, runtimeSeal)
    || !same(admission.intent.argv, [runtime.launcher, runtimeSeal.path, task.id])) fail();
  const budget = { entries: 0, bytes: 0 };
  for (const name of ['worktrees', 'repo', 'scratch']) validateCleanupTree(plan.trees[name], { checkedOutput: name === 'scratch', budget });
  const initialBinding = checkedInitialBinding(task, runtimeSeal.path, runtimeSeal.sha256);
  let initial, current;
  if (!first) {
    if (plan.revision !== null || plan.previousFingerprint !== null || ctx.previous !== null || task.nonce !== req.expectedNonce) fail();
    current = initial = validateRetainedCheckedInitialResult(ctx.result, initialBinding);
  } else {
    initial = validateRetainedCheckedInitialResult(ctx.previous, initialBinding);
    const proof = plan.revision;
    if (!keys(proof, ['candidate', 'preparation', 'admission']) || Object.hasOwn(proof.preparation, 'predecessor') || Object.hasOwn(proof.preparation, 'initial')) fail();
    const candidate = validateRevisionClaim(proof.candidate, task.id);
    const preparation = validateRemoteRevisionEvidence({ ...proof.preparation, predecessor: initial }, candidate);
    const admitted = validateRevisionAdmissionRecords(candidate, preparation, proof.admission);
    if (!preparation.complete || !admitted?.complete || candidate.attempt !== req.attempt || candidate.previousNonce !== task.nonce
      || candidate.taskHash !== admissionPlanHash(task) || !sameHost(candidate.host, task.executionHost)
      || preparation.directory !== join(task.directory, 'revisions', candidate.attempt) || !same(preparation.intent.runtime, runtimeSeal)
      || initial.fingerprint !== plan.previousFingerprint || initial.fingerprint !== preparation.intent.resultFingerprint
      || initial.source.fingerprint !== preparation.intent.sourceFingerprint || initial.verificationFingerprint !== preparation.intent.verificationFingerprint
      || admitted.claim.nonce !== req.expectedNonce || admitted.intent.namespace !== task.namespace || !same(admitted.intent.runtime, runtimeSeal)
      || !same(admitted.intent.argv, [runtime.launcher, runtimeSeal.path, task.id, req.attempt])) fail();
    workerBackend(preparation.plan, runtime); validateEnvironmentRoute(preparation.plan, task.execution);
    current = validateRetainedCheckedFirstResult(ctx.result, checkedFirstBinding({ task, candidate, preparation, admission: admitted }, runtimeSeal.path, runtimeSeal.sha256), initial);
  }
  if (current.fingerprint !== req.expectedFingerprint || [initial, current].some(result => result.checks.some(check => check.outcome.state === 'INCOMPLETE'))) fail();
  return { target, task, initial, current };
}
async function protectedPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || /[\x00-\x1f\x7f]/.test(path)) fail();
  const suffix = []; let parent = path;
  for (;;) {
    try { return join(await realpath(parent), ...suffix); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // Do not mistake a dangling symlink for an ordinary missing leaf. Its
      // projected target is uncertain; preserve the protected path and refuse.
      try { if ((await lstat(parent)).isSymbolicLink()) fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const up = dirname(parent); if (up === parent) fail(); suffix.unshift(basename(parent)); parent = up;
    }
  }
}
async function protections(ctx, target, additional = []) {
  if (!Array.isArray(ctx.sessionFiles)) fail();
  const protectedRoots = [];
  for (const path of [...ctx.sessionFiles, ...additional, ctx.runtimeSeal.path, join(ctx.runtime.state, '.locks')]) {
    const actual = await protectedPath(path);
    protectedRoots.push(path, actual);
    if (Object.values(target).some(root => inside(path, root) || inside(actual, root) || inside(root, actual))) fail();
  }
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  for (const root of Object.values(target)) assertCleanupStorageDisjoint(root, protectedRoots, mounts);
}
async function approval(ctx, task, trees) {
  const { runtime } = ctx;
  if (task.remoteCheck?.version !== 1 || !keys(task.remoteCheck, ['version', 'repository', 'sourcePolicy']) || !task.profile
    || !same(task.verification, verificationProfile(runtime.profiles[task.profile]))) fail();
  assertTaskEnvironment(task, runtime);
  const policy = await validatePolicy(task.execution);
  if (policy.operator !== 'nixos-remote-checked-v4' || policy.settings.entrypoint !== task.execution.launcher || policy.settings.checkEntrypoint !== task.execution.checkLauncher
    || ['node', 'git', 'pi'].some(key => policy.settings[key] !== runtime[key])) fail();
  const template = matchRemotePreparedTemplate(await sealedJSON(task.verification.prepared), { executionHost: task.executionHost,
    policySha256: task.execution.policy.sha256, repository: task.remoteCheck.repository, checks: task.checks, sourcePolicy: task.remoteCheck.sourcePolicy });
  for (const input of template.sourceInputs) {
    const file = trees.worktrees.entries.find(entry => entry.path === `${basename(task.worktree)}/${input.path}`);
    if (!file || file.kind !== 'file' || file.sha256 !== input.sha256 || file.mode & 0o022 || file.size > 64 * 1024 * 1024) fail();
  }
  // Independently retained current result was frozen against the original base
  // before plan creation. Match every inert file and structural directory in the
  // immutable inventory, including absence, after the source has been removed.
  const inertPolicy = taskSourceOptions(task).sourcePolicy, prefix = basename(task.worktree) + '/';
  if (inertPolicy.inertAgentFiles.length) {
    const expected = new Map(ctx.result.source.baseline.filter(file => inertPolicy.inertAgentFiles.includes(file.path)).map(file => [file.path, file]));
    const blobs = new Map(ctx.result.source.blobs.map(blob => [blob.oid, blob]));
    const seen = new Set();
    for (const entry of trees.worktrees.entries) {
      if (!entry.path.startsWith(prefix + '.agents')) continue;
      const path = entry.path.slice(prefix.length);
      if (path !== '.agents' && !path.startsWith('.agents/')) continue;
      if (entry.kind === 'directory') {
        if (!inertPolicy.inertAgentFiles.some(file => file.startsWith(path + '/'))) fail();
      } else {
        const file = expected.get(path);
        if (!file || entry.kind !== 'file' || entry.sha256 !== blobs.get(file.blob)?.sha256
          || Boolean(entry.mode & 0o111) !== (file.mode === '100755')) fail();
        seen.add(path);
      }
    }
    if (seen.size !== expected.size) fail();
  }
  return [task.execution.policy.path, task.verification.prepared.path, template.operator.environment.path, template.operator.vendor.path, template.operator.executable.path];
}
async function currentGates(plan, ctx, req, deleting, partial) {
  const validated = validatePlan(plan, ctx, req, deleting), { task, initial, current, target } = validated, { runtime } = ctx;
  if (!sameHost(req.expectedHost, await currentExecutionHost(runtime)) || digest(await readFile(ctx.runtimeSeal.path)) !== ctx.runtimeSeal.sha256
    || !same(ctx.parents, { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) })
    || !same(await preparationClaim(runtime, req.task), plan.preparation.claim)) fail();
  await assertNonceReservation(runtime, plan.preparation.claim.nonce); await assertNonceReservation(runtime, task.nonce);
  if (ctx.first) {
    const proof = plan.revision;
    if (!same(await revisionClaim(runtime, task.id), proof.candidate) || !same(await remoteRevisionAdmissionClaim(runtime, proof.candidate), proof.admission.claim)) fail();
    await assertRevisionAttempt(runtime, proof.candidate.attempt); await assertNonceReservation(runtime, proof.candidate.nonce); await assertNonceReservation(runtime, proof.admission.claim.nonce);
  } else await assertNoRemoteRevision(task, runtime);
  await protections(ctx, target, await approval(ctx, task, plan.trees));
  const jobs = [{ envelope: initial, receipt: plan.admission.receipt }];
  if (ctx.first) jobs.push({ envelope: current, receipt: plan.revision.admission.receipt });
  const observation = structuredClone(await ctx.observe(task.id)), labels = jobs.map(job => `pi:${task.namespace}:${job.envelope.binding.nonce}`);
  if (observation?.namespace !== task.namespace || !Array.isArray(observation.tasks)
    || observation.tasks.some(row => row.references?.includes(task.id) && !labels.includes(row.label))) fail();
  for (const [i, job] of jobs.entries()) {
    const rows = observation.tasks.filter(row => row.label === labels[i]);
    if (rows.length > 1 || rows.some(row => row.id !== job.receipt.id || row.created !== job.receipt.created || !Array.isArray(row.references) || !row.references.includes(task.id) || !['EXITED', 'KILLED'].includes(row.phase))) fail();
    const row = rows[0], binding = job.envelope.binding;
    const status = { task: task.id, attempt: binding.attempt, nonce: binding.nonce, phase: row?.phase ?? 'ABSENT',
      ...(row ? { id: row.id } : {}), ...(row?.phase === 'EXITED' && row.exitCode !== undefined ? { exitCode: row.exitCode } : {}) };
    if (!partial && !same(status, job.envelope.status)) fail();
    const evidence = JSON.parse(checkedArtifactBytes(job.envelope.artifacts[5], 'containment.json').toString('utf8'));
    await assertStoppedEvidence(task, evidence, binding.attempt ?? undefined, ctx.fs);
  }
  const idle = await assertCheckJournalIdle(runtime, { observeScopes: ctx.observeScopes, fs: ctx.fs });
  const expected = jobs.flatMap(job => job.envelope.checks.filter(check => check.journal !== null).map(check => check.journal));
  const own = idle.checks.filter(row => row.binding.task === task.id);
  if (own.length !== expected.length) fail();
  for (const journal of expected) {
    if (!own.some(row => same(row.binding, journal.claim.request.binding) && row.fingerprint === journal.claim.fingerprint)
      || !same(await readCheckRequest(runtime, { nonce: journal.claim.request.binding.nonce, expectedFingerprint: journal.claim.fingerprint }), journal)) fail();
  }
  if (!same(idle, await assertCheckJournalIdle(runtime, { observeScopes: ctx.observeScopes, fs: ctx.fs }))
    || !same(observation, structuredClone(await ctx.observe(task.id)))) fail();
  // Recheck permanent bindings AFTER every backend/scope observer, never merely
  // before a callback that could expose changed host state.
  if (!sameHost(req.expectedHost, await currentExecutionHost(runtime))
    || !same(ctx.parents, { state: await privateRoot(runtime.state), source: await privateRoot(runtime.remoteSourceRoot) })
    || !same(await preparationClaim(runtime, req.task), plan.preparation.claim)) fail();
  await assertNonceReservation(runtime, plan.preparation.claim.nonce); await assertNonceReservation(runtime, task.nonce);
  if (ctx.first) {
    const proof = plan.revision;
    if (!same(await revisionClaim(runtime, task.id), proof.candidate) || !same(await remoteRevisionAdmissionClaim(runtime, proof.candidate), proof.admission.claim)) fail();
    await assertRevisionAttempt(runtime, proof.candidate.attempt); await assertNonceReservation(runtime, proof.candidate.nonce); await assertNonceReservation(runtime, proof.admission.claim.nonce);
  } else await assertNoRemoteRevision(task, runtime);
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  for (const root of Object.values(target)) assertNoPayloadMounts(root, [root], mounts);
  // Recheck independent external approval after all untrusted observations.
  await protections(ctx, target, await approval(ctx, task, plan.trees));
  if (digest(await readFile(ctx.runtimeSeal.path)) !== ctx.runtimeSeal.sha256) fail();
  return validated;
}
const skip = ctx => ['task.json', ctx.control.plan, ctx.control.seal];
async function inventories(plan, ctx, partial, expected = plan.trees) {
  const target = paths(ctx.runtime, plan.task.id), trees = {}, budget = { entries: 0, bytes: 0 };
  for (const name of ['worktrees', 'repo', 'scratch']) trees[name] = await captureCleanupTree(target[name], { expected: expected?.[name] ?? null,
    allowMissing: partial && name !== 'scratch', skipRoot: name === 'scratch' ? skip(ctx) : [], checkedOutput: name === 'scratch', budget });
  if (!partial && expected && !same(trees, expected)) fail();
  return trees;
}
async function state(plan, ctx, partial) {
  const root = plan.task.directory, seal = await readControl(join(root, ctx.control.seal)), task = await readControl(join(root, 'task.json'));
  if (seal !== null && !same(seal, { version: 1, kind: KIND + '-closing', task: plan.task.id, attempt: plan.revision?.candidate.attempt ?? null,
    nonce: ctx.result.binding.nonce, planHash: plan.fingerprint })) fail();
  if (task === null ? !partial || seal === null : !same(task, { ...plan.task, closing: true }) && !(seal === null && same(task, plan.task))) fail();
  if (seal !== null && task !== null && !task.closing) fail();
  return { sealed: seal !== null, closing: task === null || task.closing === true };
}
async function controlsUnchanged(plan, ctx) {
  if (!same(await readControl(join(plan.task.directory, ctx.control.plan)), plan)) fail();
  for (const name of ALL_CONTROLS) if (![ctx.control.plan, ctx.control.seal].includes(name) && await exists(join(plan.task.directory, name))) fail();
}
async function checkpoint(plan, ctx, req, deleting) {
  await controlsUnchanged(plan, ctx);
  const stage = await state(plan, ctx, true);
  await currentGates(plan, ctx, req, deleting, stage.sealed); await inventories(plan, ctx, stage.sealed);
  ctx.guard();
  await currentGates(plan, ctx, req, deleting, stage.sealed); await inventories(plan, ctx, stage.sealed);
  await controlsUnchanged(plan, ctx);
  if (!same(stage, await state(plan, ctx, true))) fail();
  return stage;
}
function collectRequest(req, first) { return { task: req.task, ...(first ? { attempt: req.attempt } : {}), expectedHost: req.expectedHost, expectedNonce: req.expectedNonce }; }
async function begin(ctx, req) {
  const { runtime, first } = ctx, target = paths(runtime, req.task);
  for (const name of ALL_CONTROLS) if (await exists(join(target.scratch, name))) fail();
  const collect = () => (first ? collectCheckedFirstResultLocked : collectCheckedInitialResultLocked)(ctx.runtimeSeal.path, runtime, collectRequest(req, first), {
    observe: ctx.observe, observeScopes: ctx.observeScopes, fs: ctx.fs,
    stopped: (task, attempt) => assertStopped(task, attempt, ctx.fs), guard: ctx.guard });
  const result = await collect(); if (result.fingerprint !== req.expectedFingerprint || !same(result, ctx.result)) fail();
  const task = await loadWorkspace(runtime, req.task);
  let revision = null;
  if (first) {
    const loaded = await loadRemoteRevisionAdmission(ctx.runtimeSeal.path, runtime, collectRequest(req, first));
    const { initial: _initial, predecessor: _predecessor, ...preparation } = loaded.preparation;
    revision = { candidate: loaded.candidate, preparation, admission: loaded.admission };
  }
  const plan = { version: 1, kind: KIND, first, task, runtime: ctx.runtimeSeal, parents: ctx.parents, limits,
    preparation: await assertPreparationReady(task, runtime, ctx.runtimeSeal.path), admission: await admissionRecords(task), revision,
    resultFingerprint: req.expectedFingerprint, previousFingerprint: first ? ctx.previous?.fingerprint : null,
    disposition: req.disposition, summary: req.summary, trees: null };
  await verifyPrivateCleanupRepository(task, runtime, result, taskSourceOptions(task)); await protections(ctx, target);
  plan.trees = await inventories(plan, ctx, false, null); plan.fingerprint = planHash(plan);
  validatePlan(plan, ctx, req, true);
  if (!same(await collect(), result)) fail();
  await verifyPrivateCleanupRepository(task, runtime, result, taskSourceOptions(task));
  await currentGates(plan, ctx, req, true, false); await inventories(plan, ctx, false); ctx.guard();
  await currentGates(plan, ctx, req, true, false); await inventories(plan, ctx, false);
  if (!same(task, await loadWorkspace(runtime, req.task))) fail();
  await writeControl(target.scratch, ctx.control.plan, plan, plan.trees.scratch.identity);
  return plan;
}
async function cleanup(runtimePath, input, options, first) {
  const req = request(input, first, true), ctx = await configuration(runtimePath, req, options, first), { runtime, control } = ctx;
  return withTaskLock(runtime, req.task, false, async () => {
    const target = paths(runtime, req.task);
    await protections(ctx, target);
    let plan = await readControl(join(target.scratch, control.plan)); if (plan === null) plan = await begin(ctx, req);
    let stage = await checkpoint(plan, ctx, req, true);
    if (!stage.closing) { await writeTask({ ...plan.task, closing: true }); await syncTask(plan.task); }
    stage = await checkpoint(plan, ctx, req, true);
    if (!stage.sealed) {
      await writeControl(target.scratch, control.seal, { version: 1, kind: KIND + '-closing', task: req.task, attempt: first ? req.attempt : null,
        nonce: req.expectedNonce, planHash: plan.fingerprint }, plan.trees.scratch.identity);
    }
    for (const name of ['worktrees', 'repo', 'scratch']) {
      await checkpoint(plan, ctx, req, true);
      await removeCleanupTree(target[name], plan.trees[name], { skipRoot: name === 'scratch' ? skip(ctx) : [], keepRoot: name === 'scratch', checkedOutput: name === 'scratch' });
    }
    await checkpoint(plan, ctx, req, true);
    const root = await open(target.scratch, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!same(identity(await root.stat()), plan.trees.scratch.identity)) fail();
      const remaining = await readdir(`/proc/self/fd/${root.fd}`);
      if (remaining.some(name => !skip(ctx).includes(name))) fail();
      if (remaining.includes('task.json')) await unlink(`/proc/self/fd/${root.fd}/task.json`);
      await root.sync(); await controlsUnchanged(plan, ctx);
      if (!(await state(plan, ctx, true)).sealed) fail();
      await unlink(`/proc/self/fd/${root.fd}/${control.seal}`); await root.sync();
      await unlink(`/proc/self/fd/${root.fd}/${control.plan}`); await root.sync();
      if (!same(identity(await lstat(target.scratch)), plan.trees.scratch.identity)) fail();
      await rmdir(target.scratch);
    } finally { await root.close(); }
    const parent = await open(runtime.state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { if (!same(identity(await parent.stat()), ctx.parents.state)) fail(); await parent.sync(); } finally { await parent.close(); }
    return { task: req.task, ...(first ? { attempt: req.attempt } : {}), executionHost: req.expectedHost, disposition: req.disposition, summary: req.summary,
      removed: Object.values(target), localMirrorCleanup: false, archived: false };
  });
}
async function inspect(runtimePath, input, options, first) {
  const req = request(input, first, false), ctx = await configuration(runtimePath, req, options, first), target = paths(ctx.runtime, req.task);
  return withTaskLock(ctx.runtime, req.task, false, async () => {
    await protections(ctx, target);
    const plan = await readControl(join(target.scratch, ctx.control.plan));
    if (plan === null) {
      if (!sameHost((await preparationClaim(ctx.runtime, req.task)).host, req.expectedHost)) fail();
      if (first) {
        const candidate = await revisionClaim(ctx.runtime, req.task);
        if (!candidate || candidate.attempt !== req.attempt || (await remoteRevisionAdmissionClaim(ctx.runtime, candidate))?.nonce !== req.expectedNonce) fail();
      }
      return { task: req.task, ...(first ? { attempt: req.attempt } : {}), cleanup: 'NO_PLAN', pathsPresent: Object.fromEntries(await Promise.all(
        Object.entries(target).map(async ([name, path]) => [name, await exists(path)]))), accepted: false, historicalCompletion: false, recovery: 'INSPECT_ONLY' };
    }
    const stage = await checkpoint(plan, { ...ctx, guard: () => {} }, req, false);
    return { task: req.task, ...(first ? { attempt: req.attempt } : {}), cleanup: stage.closing ? 'CLOSING' : 'PLANNED', closingSealed: stage.sealed,
      fingerprint: plan.fingerprint, accepted: false, historicalCompletion: false, recovery: 'EXPLICIT_CLEANUP_ONLY' };
  });
}
export const cleanupCheckedInitialWorkspace = (runtimePath, input, options) => cleanup(runtimePath, input, options, false);
export const cleanupCheckedFirstWorkspace = (runtimePath, input, options) => cleanup(runtimePath, input, options, true);
export const inspectCheckedInitialCleanup = (runtimePath, input, options) => inspect(runtimePath, input, options, false);
export const inspectCheckedFirstCleanup = (runtimePath, input, options) => inspect(runtimePath, input, options, true);
