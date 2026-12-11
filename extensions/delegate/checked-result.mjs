// Internal INITIAL checked collection and shared attempt data helpers. FIRST
// collection is separate. No native endpoint/mirror/cleanup/integration authority.
import { constants } from 'node:fs';
import { open, readFile, lstat, readdir, realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { digest, runtimeFrom, snapshot, verificationProfile, validateInput, attemptDirectory } from './core.mjs';
import { keys, isUUID, validHost, sameHost, validateStatus } from './host-protocol.mjs';
import { seal } from './prepared.mjs';
import { inertSourcePolicy } from './inert-source-policy.mjs';
import { withTaskLock } from './lock.mjs';
import { loadWorkspace, assertWorkspaceIdle } from './workspace.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { taskSourceOptions, assertInertSnapshots } from './inert-source-lifecycle.mjs';
import { admissionRecords, admissionPlanHash, admissionBriefHash, assertRegisteredAdmissionWorktree } from './admission-records.mjs';
import { assertNoRemoteRevision } from './remote-revision-records.mjs';
import { assertCheckJournalIdle, readCheckRequest } from './check-journal.mjs';
import { observeSystemdChecks } from './check-systemd.mjs';
import { checkRunDirectory } from './check-records.mjs';
import { scopeName } from './containment.mjs';
import { exportSourceSnapshot, validateSourceSnapshot, SOURCE_LIMITS } from './source-transfer.mjs';
import { remoteSourceBase } from './result-transfer.mjs';
import { CHECK_ARTIFACT_NAMES, artifactLimit, checkedArtifactBytes, validateCheckedEvidence, sealCheckedEvidence } from './checked-evidence.mjs';

export const CHECKED_RESULT_LIMITS = Object.freeze({ envelope: SOURCE_LIMITS.envelope + 24 * 1024 * 1024 });
export const WORKER_ARTIFACT_NAMES = Object.freeze(['report.md', 'result.json', 'claude-result.json', 'check-broker.json', 'started.json', 'containment.json']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const fail = () => { throw new Error('Checked result unavailable/changed; retain evidence, no replay, fallback or integration'); };
export function canonicalBinding(value) {
  if (!keys(value, ['task', 'attempt', 'nonce', 'host', 'executionUid', 'taskPlanHash', 'runtime', 'policy', 'profile', 'verification', 'checks', 'remoteCheck',
    'sourceFingerprint', 'sourceHead', 'sourceTree', 'base']) || !isUUID(value.task) || value.attempt !== null || !isUUID(value.nonce)
    || !validHost(value.host) || !Number.isInteger(value.executionUid) || value.executionUid < 0 || value.executionUid >= 4294967295
    || !hash(value.taskPlanHash) || !hash(value.sourceFingerprint) || !oid(value.sourceHead) || !oid(value.sourceTree) || !oid(value.base)
    || !keys(value.remoteCheck, ['version', 'repository', 'sourcePolicy']) || value.remoteCheck.version !== 1
    || !keys(value.remoteCheck.repository, ['id', 'controllerPath']) || typeof value.remoteCheck.repository.id !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.remoteCheck.repository.id)
    || typeof value.remoteCheck.repository.controllerPath !== 'string' || !value.remoteCheck.repository.controllerPath.startsWith('/')
    || /[\x00-\x1f\x7f]/.test(value.remoteCheck.repository.controllerPath) || value.remoteCheck.repository.controllerPath.length > 4096
    || posix.normalize(value.remoteCheck.repository.controllerPath) !== value.remoteCheck.repository.controllerPath) fail();
  if (!keys(value.verification, ['command', 'args', 'prepared']) || !Array.isArray(value.checks)
    || value.checks.some(check => !keys(check, ['kind', 'targets']))) fail();
  validateInput({ repo: '/checked-result', brief: 'data only', model: 'fixture/model', thinking: 'medium',
    environment: 'implementation-checked', profile: value.profile, checks: value.checks });
  if (!value.checks.length || value.checks.some(check => new Set(check.targets).size !== check.targets.length)
    || new Set(value.checks.map(check => JSON.stringify({ kind: check.kind, targets: check.targets }))).size !== value.checks.length) fail();
  const verification = verificationProfile(value.verification); if (!verification.prepared) fail();
  return { task: value.task, attempt: null, nonce: value.nonce,
    host: { version: 1, id: value.host.id, machineIdSha256: value.host.machineIdSha256 }, executionUid: value.executionUid,
    taskPlanHash: value.taskPlanHash, runtime: seal(value.runtime), policy: seal(value.policy), profile: value.profile, verification,
    checks: value.checks.map(check => ({ kind: check.kind, targets: [...check.targets] })),
    remoteCheck: { version: 1, repository: { id: value.remoteCheck.repository.id, controllerPath: value.remoteCheck.repository.controllerPath },
      sourcePolicy: inertSourcePolicy(value.remoteCheck.sourcePolicy) }, sourceFingerprint: value.sourceFingerprint,
    sourceHead: value.sourceHead, sourceTree: value.sourceTree, base: value.base };
}
// Host derives this from its already independently validated admitted task.
// A receiver must supply its own retained binding, never infer it from a reply.
export function checkedInitialBinding(task, runtimePath, runtimeSha256) {
  return canonicalBinding({ task: task.id, attempt: null, nonce: task.nonce, host: task.executionHost, executionUid: process.getuid(),
    taskPlanHash: admissionPlanHash(task), runtime: { path: runtimePath, sha256: runtimeSha256 }, policy: task.execution.policy,
    profile: task.profile, verification: task.verification, checks: task.checks, remoteCheck: task.remoteCheck,
    sourceFingerprint: task.sourceFingerprint, sourceHead: task.sourceHead, sourceTree: task.sourceTree, base: task.base });
}
export function workerProof(artifacts, binding) {
  const startedBytes = checkedArtifactBytes(artifacts[4], 'started.json'), containedBytes = checkedArtifactBytes(artifacts[5], 'containment.json');
  if (startedBytes === null || containedBytes === null) fail();
  const started = JSON.parse(startedBytes.toString('utf8')), contained = JSON.parse(containedBytes.toString('utf8'));
  const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  const scope = scopeName(binding.task, binding.attempt ?? undefined);
  if (!keys(started, ['started']) || !time(started.started)
    || !keys(contained, ['version', 'task', 'attempt', 'scope', 'cgroup', 'bootId', 'inode', 'device', 'recordedAt'])
    || contained.version !== 1 || contained.task !== binding.task || contained.attempt !== binding.attempt || contained.scope !== scope
    || contained.cgroup !== `/user.slice/user-${binding.executionUid}.slice/user@${binding.executionUid}.service/pi.slice/pi-delegates.slice/${scope}`
    || !isUUID(contained.bootId) || !Number.isSafeInteger(contained.inode) || contained.inode <= 0
    || !Number.isSafeInteger(contained.device) || contained.device < 0 || !time(contained.recordedAt)) fail();
}
function canonicalResult(value, expected) {
  return canonicalCheckedAttemptResult({ ...value, binding: canonicalBinding(value.binding) }, canonicalBinding(expected), 'remote-checked-initial-result');
}
// Shared data-body validation only; callers independently validate INITIAL or
// FIRST bindings and predecessor/origin. This function grants no live authority.
export function canonicalCheckedAttemptResult(value, binding, kind) {
  if (kind !== (binding.attempt === null ? 'remote-checked-initial-result' : 'remote-checked-first-result')) fail();
  if (!keys(value, ['version', 'kind', 'binding', 'verificationFingerprint', 'source', 'status', 'artifacts', 'checks', 'accepted', 'reviewRequired', 'fingerprint'])
    || value.version !== 1 || value.kind !== kind || !same(value.binding, binding)
    || !hash(value.verificationFingerprint) || !hash(value.fingerprint) || value.accepted !== false || value.reviewRequired !== true
    || !validateStatus(value.status, binding) || !['EXITED', 'KILLED', 'ABSENT'].includes(value.status.phase)
    || !Array.isArray(value.artifacts) || value.artifacts.length !== WORKER_ARTIFACT_NAMES.length
    || !Array.isArray(value.checks) || value.checks.length !== binding.checks.length) fail();
  const source = validateSourceSnapshot(value.source, { sourcePolicy: binding.remoteCheck.sourcePolicy }).snapshot;
  value.artifacts.forEach((artifact, i) => checkedArtifactBytes(artifact, WORKER_ARTIFACT_NAMES[i]));
  workerProof(value.artifacts, binding);
  const checks = value.checks.map((check, index) => {
    if (check?.index !== index) fail();
    return validateCheckedEvidence(check, binding, value.verificationFingerprint);
  });
  return { version: 1, kind, binding, verificationFingerprint: value.verificationFingerprint, source,
    status: { task: binding.task, attempt: binding.attempt, nonce: binding.nonce, phase: value.status.phase,
      ...(value.status.id === undefined ? {} : { id: value.status.id }), ...(value.status.exitCode === undefined ? {} : { exitCode: value.status.exitCode }) },
    artifacts: value.artifacts, checks, accepted: false, reviewRequired: true };
}
export function fingerprint(value) {
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) + 82 > CHECKED_RESULT_LIMITS.envelope) fail();
  return digest(bytes);
}
// Trusted host retention validator: independent binding comes from the admitted
// task, not the retained envelope. This does NOT replace controller origin checks.
export function validateRetainedCheckedInitialResult(value, binding) {
  const canonical = canonicalResult(value, binding);
  if (fingerprint(canonical) !== value.fingerprint) fail();
  return { ...canonical, fingerprint: value.fingerprint };
}
// Pure receiver validation grants NO current liveness/acceptance/integration.
export function validateCheckedInitialResult(value, { binding, origin }) {
  const expected = canonicalBinding(binding), options = { sourcePolicy: expected.remoteCheck.sourcePolicy };
  const original = validateSourceSnapshot(origin, options);
  if (origin.fingerprint !== expected.sourceFingerprint || origin.head.oid !== expected.sourceHead
    || original.baselineTree !== expected.sourceTree || remoteSourceBase(origin, options) !== expected.base) fail();
  const canonical = canonicalResult(value, expected);
  if (fingerprint(canonical) !== value.fingerprint) fail();
  assertInertSnapshots(origin, canonical.source, options);
  return { envelope: { ...canonical, fingerprint: value.fingerprint }, original,
    source: validateSourceSnapshot(canonical.source, options), missingChecks: canonical.checks.filter(check => !check.outcome.passed).map(check => check.index),
    currentLiveness: 'UNVERIFIED', accepted: false };
}
const stamp = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
async function privateDirectory(path) {
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700 || await realpath(path) !== path) fail();
}
async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
export async function readCheckedArtifact(directory, name) {
  if (![...WORKER_ARTIFACT_NAMES, ...CHECK_ARTIFACT_NAMES].includes(name)) fail();
  const path = join(directory, name); let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n
      || before.size > BigInt(artifactLimit(name))) fail();
    const data = Buffer.alloc(Number(before.size) + 1), read = await fd.read(data, 0, data.length, 0);
    if (read.bytesRead !== Number(before.size) || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail();
    const bytes = data.subarray(0, read.bytesRead);
    return { name, bytes: bytes.length, sha256: digest(bytes), data: bytes.toString('base64') };
  } finally { await fd.close(); }
}
export async function captureCheckedAttempt(runtime, task, binding, idle, { allowedAttempts = [binding.attempt] } = {}) {
  const allRows = idle.checks.filter(row => row.binding.task === task.id);
  if (allRows.some(row => !allowedAttempts.includes(row.binding.attempt))) fail();
  const rows = allRows.filter(row => row.binding.attempt === binding.attempt);
  if (rows.some(row => row.binding.index >= task.checks.length) || new Set(rows.map(row => row.binding.index)).size !== rows.length) fail();
  const directory = attemptDirectory(task, binding.attempt ?? undefined), parent = join(directory, 'checks');
  const names = await exists(parent) ? (await privateDirectory(parent), await readdir(parent)) : [];
  if (names.some(name => !rows.some(row => row.binding.nonce === name))) fail();
  const rootNames = await readdir(directory);
  if (rootNames.some(name => name.startsWith('check-') && !['check-broker.json', 'check-sandboxes'].includes(name))) fail();
  const source = await exportSourceSnapshot(task.worktree, runtime, taskSourceOptions(task)), verificationFingerprint = await snapshot(task, runtime);
  const artifacts = await checkedWorkerArtifacts(directory), checks = [];
  for (let index = 0; index < task.checks.length; index++) {
    const selected = rows.find(row => row.binding.index === index);
    let journal = null, files = CHECK_ARTIFACT_NAMES.map(() => null);
    if (selected) {
      journal = await readCheckRequest(runtime, { nonce: selected.binding.nonce, expectedFingerprint: selected.fingerprint });
      if (names.includes(selected.binding.nonce)) {
        const path = await checkRunDirectory(task, selected.binding);
        if ((await readdir(path)).some(name => !CHECK_ARTIFACT_NAMES.includes(name))) fail();
        files = await Promise.all(CHECK_ARTIFACT_NAMES.map(name => readCheckedArtifact(path, name)));
      }
    }
    checks.push(sealCheckedEvidence(index, journal, files, binding, verificationFingerprint));
  }
  return { source, verificationFingerprint, artifacts, checks };
}
export async function checkedWorkerArtifacts(directory) {
  return Promise.all(WORKER_ARTIFACT_NAMES.map(name => readCheckedArtifact(directory, name)));
}
export async function collectCheckedInitialResult(runtimePath, input, { observe, observeScopes, fs, stopped, guard = () => {} } = {}) {
  if (!keys(input, ['task', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.expectedNonce)
    || !validHost(input.expectedHost) || typeof observe !== 'function') fail();
  const request = structuredClone(input), runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, request.task, false, () => collectCheckedInitialResultLocked(runtimePath, runtime, request, { observe, observeScopes, fs, stopped, guard }));
}
// Caller MUST retain the exclusive task lock, including all observations.
export async function collectCheckedInitialResultLocked(runtimePath, configuredRuntime, input, { observe, observeScopes, fs, stopped, guard = () => {} } = {}) {
    if (!keys(input, ['task', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.expectedNonce)
      || !validHost(input.expectedHost) || typeof observe !== 'function') fail();
    const request = structuredClone(input), runtime = structuredClone(configuredRuntime), runtimeBytes = await readFile(runtimePath), runtimeHash = digest(runtimeBytes);
    if (!same(runtime, JSON.parse(runtimeBytes))) fail();
    const task = await loadWorkspace(runtime, request.task);
    if (task.nonce !== request.expectedNonce || !sameHost(task.executionHost, request.expectedHost) || task.attempt !== undefined) fail();
    await validateRemoteCheckedTask(runtimePath, runtime, task); await assertNoRemoteRevision(task, runtime);
    const admission = await admissionRecords(task);
    if (!admission?.complete || admission.intent.runtime.path !== runtimePath || admission.intent.runtime.sha256 !== runtimeHash
      || admission.intent.briefHash !== await admissionBriefHash(task)) fail();
    const binding = checkedInitialBinding(task, runtimePath, runtimeHash);
    // Terminal/absent backend rows and absent markers alone cannot prove that a
    // scope never started. Require its exact trusted startup/slice evidence BEFORE
    // idle interpretation; all proof bytes are retained and rechecked below.
    workerProof(await checkedWorkerArtifacts(task.directory), binding);
    const scopes = observeScopes ?? (() => observeSystemdChecks(runtime));
    const idle = async () => {
      await assertWorkspaceIdle(task, runtime, observe, stopped);
      await assertRegisteredAdmissionWorktree(task, runtime);
      return assertCheckJournalIdle(runtime, { observeScopes: scopes, fs });
    };
    const status = async () => {
      const current = await observe(task.id);
      if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
      const rows = current.tasks.filter(row => row.label === `pi:${task.namespace}:${task.nonce}`);
      if (rows.length > 1 || rows.some(row => row.id !== admission.receipt.id || row.created !== admission.receipt.created
        || !row.references?.includes(task.id) || !['EXITED', 'KILLED'].includes(row.phase))) fail();
      const row = rows[0];
      return { task: task.id, attempt: null, nonce: task.nonce, phase: row?.phase ?? 'ABSENT',
        ...(row ? { id: row.id } : {}), ...(row?.phase === 'EXITED' && row.exitCode !== undefined ? { exitCode: row.exitCode } : {}) };
    };
    const firstIdle = await idle(); guard();
    const first = await captureCheckedAttempt(runtime, task, binding, firstIdle), firstStatus = await status();
    if (!same(firstIdle, await idle()) || !same(first, await captureCheckedAttempt(runtime, task, binding, firstIdle))) fail();
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    if (!same(firstStatus, await status()) || !same(firstIdle, await idle())) fail();
    guard();
    // All byte/source checks follow the final asynchronous backend/scope query
    // and cancellation callback, which cannot invalidate an already read proof.
    if (!same(task, await loadWorkspace(runtime, task.id)) || !same(admission, await admissionRecords(task))
      || digest(await readFile(runtimePath)) !== runtimeHash || !same(first, await captureCheckedAttempt(runtime, task, binding, firstIdle))) fail();
    await validateRemoteCheckedTask(runtimePath, runtime, task);
    if (digest(await readFile(runtimePath)) !== runtimeHash) fail();
    const value = canonicalResult({ version: 1, kind: 'remote-checked-initial-result', binding, ...first, status: firstStatus,
      accepted: false, reviewRequired: true, fingerprint: '0'.repeat(64) }, binding);
    return { ...value, fingerprint: fingerprint(value) };
}
