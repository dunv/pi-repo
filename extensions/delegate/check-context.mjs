// Trusted OUTER check factory/helper. No model-selected command or source of
// approval. Native protocol 4 remains unexposed until the full lifecycle exists.
import { constants } from 'node:fs';
import { readFile, open, lstat, realpath, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeFrom, digest, snapshot, attemptDirectory, workerBackend } from './core.mjs';
import { keys, isUUID } from './host-protocol.mjs';
import { loadWorkspace } from './workspace.mjs';
import { withTaskLock } from './lock.mjs';
import { validateEnvironmentRoute } from './environments.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
export { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { admissionRecords, admissionPlanHash, admissionBriefHash, assertNonceReservation, assertRegisteredAdmissionWorktree } from './admission-records.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { assertNoRemoteRevision, revisionClaim } from './remote-revision-records.mjs';
import { remoteRevisionAdmissionClaim, loadRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { validateContainment } from './containment.mjs';
import { assertNoPayloadMounts } from './repository.mjs';
import { transportGit } from './source-transfer.mjs';
import { checkJournalRequest, readCheckRequest, startCheckRequest } from './check-journal.mjs';

const fail = () => { throw new Error('Remote check context unapproved, stale or incomplete; retain evidence, no replay/fallback'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const stamp = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
async function controlJSON(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size > 65536n) fail();
    const data = Buffer.alloc(Number(before.size) + 1), read = await fd.read(data, 0, data.length, 0);
    if (read.bytesRead !== Number(before.size) || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail();
    return JSON.parse(data.subarray(0, read.bytesRead).toString('utf8'));
  } finally { await fd.close(); }
}
function identity(input) {
  if (!keys(input, ['task', 'attempt', 'index', 'nonce']) || !isUUID(input.task) || !(input.attempt === null || isUUID(input.attempt))
    || !Number.isInteger(input.index) || input.index < 0 || input.index > 7 || !isUUID(input.nonce)
    || input.nonce === input.task || input.attempt === input.task || input.attempt === input.nonce) fail();
  return { task: input.task, attempt: input.attempt, index: input.index, nonce: input.nonce };
}
async function outputDirectory(task, create) {
  const path = join(task.directory, 'build-output');
  if (create) try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 || await realpath(path) !== path) fail();
  assertNoPayloadMounts(task.directory, [path], await readFile('/proc/self/mountinfo', 'utf8'));
  return path;
}
// Deliberately separate from worker launch guards: those require clean INITIAL
// or unchanged FIRST start source, whereas checks must accept later worker edits.
async function currentRole(task, runtime, runtimePath, attempt) {
  await assertPreparationReady(task, runtime, runtimePath); await assertRegisteredAdmissionWorktree(task, runtime);
  // Ordinary worker edits are allowed, hidden index modes are not. Do not let
  // assume-unchanged/skip-worktree hide source from verification fingerprints.
  const flags = (await transportGit(runtime, task.worktree, ['ls-files', '-v', '-z'])).toString('utf8').split('\0');
  if (flags.some(row => /^[a-zS] /.test(row))) fail();
  let nonce, plan;
  if (attempt === null) {
    await assertNoRemoteRevision(task, runtime);
    const records = await admissionRecords(task);
    if (!records?.complete || records.intent.runtime.path !== runtimePath || records.intent.runtime.sha256 !== digest(await readFile(runtimePath))
      || records.intent.briefHash !== await admissionBriefHash(task) || task.nonce !== records.intent.nonce) fail();
    nonce = task.nonce; plan = task;
  } else {
    const candidate = await revisionClaim(runtime, task.id);
    if (!candidate || candidate.attempt !== attempt) fail();
    const claim = await remoteRevisionAdmissionClaim(runtime, candidate);
    if (!claim) fail();
    const current = await loadRemoteRevisionAdmission(runtimePath, runtime, { task: task.id, attempt,
      expectedHost: task.executionHost, expectedNonce: claim.nonce });
    nonce = current.admission.claim.nonce; plan = current.preparation.plan;
  }
  await assertNonceReservation(runtime, nonce);
  workerBackend(plan, runtime); validateEnvironmentRoute(plan, task.execution);
  const directory = attemptDirectory(task, attempt === null ? undefined : attempt);
  const started = await controlJSON(join(directory, 'started.json'));
  if (!keys(started, ['started']) || typeof started.started !== 'string' || !Number.isFinite(Date.parse(started.started))) fail();
  validateContainment(task, attempt === null ? undefined : attempt, await controlJSON(join(directory, 'containment.json')));
  for (const name of ['remote-cleanup.json', 'remote-cleanup-closing.json', 'remote-revision-cleanup.json', 'remote-revision-cleanup-closing.json']) {
    try { await lstat(join(task.directory, name)); fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { nonce, directory };
}
// Called by the trusted broker BEFORE claiming a new planned index. It mints no
// retry identity: caller supplies one fresh nonce; journal slots enforce once.
export async function prepareCheckRequest(runtimePath, input, { createOutput = true } = {}) {
  const selected = identity(input), bytes = await readFile(runtimePath), runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, selected.task, true, async () => {
    const task = await loadWorkspace(runtime, selected.task);
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    const role = await currentRole(task, runtime, runtimePath, selected.attempt), check = task.checks[selected.index];
    if (!check) fail();
    await outputDirectory(task, createOutput);
    const verificationFingerprint = await snapshot(task, runtime);
    if (digest(await readFile(runtimePath)) !== digest(bytes) || !same(task, await loadWorkspace(runtime, selected.task))) fail();
    return checkJournalRequest({ version: 1, binding: { version: 1, ...selected, executionHost: task.executionHost }, workerNonce: role.nonce,
      taskPlanHash: admissionPlanHash(task), runtime: { path: runtimePath, sha256: digest(bytes) }, prepared: task.verification.prepared,
      policySha256: task.execution.policy.sha256, verificationFingerprint, profile: task.profile, check });
  });
}

// Called INSIDE the exact new check scope by the immutable Python launcher.
// This validates approval/current source, then consumes the one-shot startup.
export async function checkContext(runtimePath, input, expectedFingerprint, { fs } = {}) {
  const selected = identity(input); if (!hash(expectedFingerprint)) fail();
  const runtime = await runtimeFrom(runtimePath), bytes = await readFile(runtimePath);
  return withTaskLock(runtime, selected.task, true, async () => {
    const retained = await readCheckRequest(runtime, { nonce: selected.nonce, expectedFingerprint });
    if (!retained.dispatch || retained.started) fail();
    const request = retained.claim.request, task = await loadWorkspace(runtime, selected.task);
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    const role = await currentRole(task, runtime, runtimePath, selected.attempt);
    if (!same(request.binding, { version: 1, ...selected, executionHost: task.executionHost }) || request.workerNonce !== role.nonce
      || request.taskPlanHash !== admissionPlanHash(task) || !same(request.runtime, { path: runtimePath, sha256: digest(bytes) })
      || !same(request.prepared, task.verification.prepared) || request.policySha256 !== task.execution.policy.sha256
      || request.profile !== task.profile || !same(request.check, task.checks[selected.index])
      || request.verificationFingerprint !== await snapshot(task, runtime)) fail();
    const output = await outputDirectory(task, false);
    await startCheckRequest(runtime, { nonce: selected.nonce, expectedFingerprint }, { fs });
    if (!same(task, await loadWorkspace(runtime, task.id)) || digest(await readFile(runtimePath)) !== request.runtime.sha256
      || await snapshot(task, runtime) !== request.verificationFingerprint) fail();
    return { version: 1, kind: 'remote-check-context', binding: request.binding, claimFingerprint: expectedFingerprint,
      runtime: request.runtime, policy: task.execution.policy, taskDirectory: task.directory, attemptDirectory: role.directory,
      worktree: task.worktree, output, base: task.base, branch: task.branch, profile: task.profile, prepared: task.verification.prepared,
      repository: task.remoteCheck.repository, sourcePolicy: task.remoteCheck.sourcePolicy, check: request.check };
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runtimePath, task, attempt, index, nonce, fingerprint, ...extra] = process.argv.slice(2);
  if (extra.length || !runtimePath?.startsWith('/nix/store/') || !/^[0-7]$/.test(index ?? '')) process.exitCode = 77;
  else Promise.resolve().then(async () => {
      if (await realpath(runtimePath) !== runtimePath) fail();
      return checkContext(runtimePath, { task, attempt: attempt === '-' ? null : attempt, index: Number(index), nonce }, fingerprint);
    }).then(value => {
      const output = JSON.stringify(value) + '\n'; if (Buffer.byteLength(output) > 128 * 1024) fail(); process.stdout.write(output);
    }).catch(() => { console.error('Remote check context refused; retain evidence, no retry/fallback.'); process.exitCode = 77; });
}
