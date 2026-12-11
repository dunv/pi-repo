// Internal remote result pilot. No SSH, worker launch, integration or cleanup.
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { open, lstat, realpath, mkdir, readdir, readFile } from 'node:fs/promises';
import { join, isAbsolute, dirname } from 'node:path';
import { digest, runtimeFrom, snapshot } from './core.mjs';
import { loadWorkspace, assertWorkspaceIdle } from './workspace.mjs';
import { withTaskLock } from './lock.mjs';
import { repositoryIdentity, assertNoPayloadMounts } from './repository.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { admissionRecords, assertRegisteredAdmissionWorktree } from './admission-records.mjs';
import { keys, isUUID, validHost, sameHost, validateStatus } from './host-protocol.mjs';
import { exportSourceSnapshot, validateSourceSnapshot, gitObjectId, SOURCE_LIMITS } from './source-transfer.mjs';

export const RESULT_LIMITS = Object.freeze({ artifact: 1024 * 1024, artifacts: 3 * 1024 * 1024,
  envelope: SOURCE_LIMITS.envelope + 5 * 1024 * 1024 });
const artifactNames = ['report.md', 'result.json', 'claude-result.json'];
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const oid = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const fail = () => { throw new Error('Remote result unavailable or invalid; retain evidence, no replay, integration or cleanup'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const inside = (p, root) => p === root || p.startsWith(root + '/');

// Deliberately distinct from a core verification fingerprint and repository inode.
// This is the deterministic base created by the version-1 remote source preparer.
export function remoteSourceBase(source, options = {}) {
  const validated = validateSourceSnapshot(source, options);
  if (validated.baselineTree === source.head.tree) return source.head.oid;
  return gitObjectId('commit', Buffer.from(`tree ${validated.baselineTree}\nparent ${source.head.oid}\nauthor Pi delegate <delegate@localhost> 0 +0000\ncommitter Pi delegate <delegate@localhost> 0 +0000\n\nPi remote delegate source snapshot\n`));
}
async function readArtifact(directory, name) {
  let fd;
  try { fd = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || before.mode & 0o077n
      || before.nlink !== 1n || before.size > BigInt(RESULT_LIMITS.artifact)) fail();
    const buffer = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    const after = await fd.stat({ bigint: true });
    if (bytesRead !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail();
    const data = buffer.subarray(0, bytesRead);
    return { name, size: data.length, sha256: digest(data), data: data.toString('base64') };
  } finally { await fd.close(); }
}
// Select ONE already validated attempt directory. Initial export still refuses
// revision-bearing roots; nested revisions/check artifacts are never omitted.
export async function remoteResultArtifacts(directory) {
  const names = await readdir(directory);
  if (names.some(n => n === 'revisions' || n.startsWith('check-'))) fail();
  return Promise.all(artifactNames.map(name => readArtifact(directory, name)));
}
function artifactBytes(value, name) {
  if (value === null) return null;
  if (!keys(value, ['name', 'size', 'sha256', 'data']) || value.name !== name || !hash(value.sha256)
    || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > RESULT_LIMITS.artifact
    || typeof value.data !== 'string' || value.data.length !== 4 * Math.ceil(value.size / 3)) fail();
  const bytes = Buffer.from(value.data, 'base64');
  if (bytes.length !== value.size || bytes.toString('base64') !== value.data || digest(bytes) !== value.sha256) fail();
  return bytes;
}
function validBinding(v) {
  const revision = v?.attempt !== null;
  return keys(v, ['task', 'attempt', 'nonce', 'host', 'sourceFingerprint', 'sourceHead', 'sourceTree', 'base', ...(revision ? ['revision'] : [])])
    && isUUID(v.task) && (revision ? isUUID(v.attempt) && v.attempt !== v.task : v.attempt === null) && isUUID(v.nonce) && validHost(v.host)
    && hash(v.sourceFingerprint) && oid(v.sourceHead) && oid(v.sourceTree) && oid(v.base)
    && (!revision || keys(v.revision, ['preparationNonce', 'previousNonce', 'previousFingerprint'])
      && isUUID(v.revision.preparationNonce) && isUUID(v.revision.previousNonce) && hash(v.revision.previousFingerprint)
      && v.nonce !== v.revision.preparationNonce && v.nonce !== v.revision.previousNonce && v.revision.preparationNonce !== v.revision.previousNonce);
}
function canonicalBinding(v) {
  return { task: v.task, attempt: v.attempt, nonce: v.nonce,
    host: { version: v.host.version, id: v.host.id, machineIdSha256: v.host.machineIdSha256 },
    sourceFingerprint: v.sourceFingerprint, sourceHead: v.sourceHead, sourceTree: v.sourceTree, base: v.base,
    ...(v.attempt === null ? {} : { revision: { preparationNonce: v.revision.preparationNonce,
      previousNonce: v.revision.previousNonce, previousFingerprint: v.revision.previousFingerprint } }) };
}
function canonicalStatus(v) {
  return { task: v.task, attempt: v.attempt, nonce: v.nonce, phase: v.phase,
    ...(v.id === undefined ? {} : { id: v.id }), ...(v.exitCode === undefined ? {} : { exitCode: v.exitCode }) };
}
// Pure receiver validation. Expected identity comes from the controller's retained
// handle, NOT from the response. origin is the exact original transport snapshot.
export function validateRemoteResult(value, { binding, origin, previous }) {
  const version = binding?.attempt === null ? 1 : 2;
  if (!validBinding(binding) || !keys(value, ['version', 'binding', 'verificationFingerprint', 'source', 'status', 'artifacts', 'accepted', 'reviewRequired', 'fingerprint'])
    || value.version !== version || value.accepted !== false || value.reviewRequired !== true || !validBinding(value.binding) || !same(canonicalBinding(value.binding), canonicalBinding(binding))
    || !hash(value.verificationFingerprint) || !hash(value.fingerprint)
    || !validateStatus(value.status, binding) || !['EXITED', 'KILLED', 'ABSENT'].includes(value.status.phase)
    || !Array.isArray(value.artifacts) || value.artifacts.length !== artifactNames.length) fail();
  const original = validateSourceSnapshot(origin);
  if (origin.fingerprint !== binding.sourceFingerprint || origin.head.oid !== binding.sourceHead
    || original.baselineTree !== binding.sourceTree || remoteSourceBase(origin) !== binding.base) fail();
  let predecessor;
  if (version === 2) {
    const { revision, ...base } = canonicalBinding(binding);
    // FIRST revision only. The controller retained this exact INITIAL result
    // before preparation/admission; never learn predecessor identity from reply.
    predecessor = validateRemoteResult(previous, { origin, binding: { ...base, attempt: null, nonce: revision.previousNonce } });
    if (predecessor.envelope.fingerprint !== revision.previousFingerprint) fail();
  } else if (previous !== undefined) fail();
  const source = validateSourceSnapshot(value.source);
  const bytes = value.artifacts.map((a, i) => artifactBytes(a, artifactNames[i]));
  if (bytes.reduce((n, b) => n + (b?.length ?? 0), 0) > RESULT_LIMITS.artifacts) fail();
  const canonical = { version, binding: canonicalBinding(value.binding), verificationFingerprint: value.verificationFingerprint,
    source: source.snapshot, status: canonicalStatus(value.status), artifacts: value.artifacts.map((a, i) => a === null ? null
      : { name: artifactNames[i], size: a.size, sha256: a.sha256, data: a.data }), accepted: false, reviewRequired: true };
  const text = JSON.stringify(canonical);
  if (Buffer.byteLength(text) + 82 > RESULT_LIMITS.envelope || digest(text) !== value.fingerprint) fail();
  return { envelope: { ...canonical, fingerprint: value.fingerprint }, original, source, artifacts: bytes,
    ...(predecessor ? { previous: predecessor } : {}) };
}

export async function exportRemoteResult(runtimePath, input, { observe, guard = () => {} } = {}) {
  if (!keys(input, ['task', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.expectedNonce)
    || !validHost(input.expectedHost) || typeof observe !== 'function') fail();
  // Copy before asynchronous work: caller mutations cannot retarget collection.
  const request = structuredClone(input), runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, request.task, false, () => collectRemoteResultLocked(runtimePath, runtime, request, { observe, guard }));
}
// Trusted host lifecycle primitive. Caller MUST retain the exclusive task lock;
// this is not a transport/model API and cannot be used as remote admission.
export async function collectRemoteResultLocked(runtimePath, runtime, input, { observe, guard = () => {} }) {
    if (!keys(input, ['task', 'expectedHost', 'expectedNonce']) || !isUUID(input.task) || !isUUID(input.expectedNonce)
      || !validHost(input.expectedHost) || typeof observe !== 'function') fail();
    const request = structuredClone(input), task = await loadWorkspace(runtime, request.task);
    if (task.remotePreparation !== 1 || task.remoteAdmission !== 1 || task.attempt !== undefined
      || task.nonce !== request.expectedNonce || !sameHost(task.executionHost, request.expectedHost)
      || !Array.isArray(task.checks) || task.checks.length || task.profile !== undefined) fail();
    await assertPreparationReady(task, runtime, runtimePath);
    const admission = await admissionRecords(task);
    if (!admission?.complete) fail();
    await assertRegisteredAdmissionWorktree(task, runtime);
    await assertWorkspaceIdle(task, runtime, observe);
    guard();
    const source = await exportSourceSnapshot(task.worktree, runtime);
    const verificationFingerprint = await snapshot(task, runtime), firstArtifacts = await remoteResultArtifacts(task.directory);
    const currentStatus = async () => {
      const current = await observe(task.id);
      if (current?.namespace !== task.namespace || !Array.isArray(current.tasks)) fail();
      const rows = current.tasks.filter(row => row.label === `pi:${task.namespace}:${task.nonce}`);
      if (rows.length > 1 || (rows.length === 1 && (rows[0].id !== admission.receipt.id
        || rows[0].created !== admission.receipt.created || !rows[0].references?.includes(task.id)
        || !['EXITED', 'KILLED'].includes(rows[0].phase)))) fail();
      const row = rows[0];
      return { task: task.id, attempt: null, nonce: task.nonce, phase: row?.phase ?? 'ABSENT',
        ...(row ? { id: row.id } : {}), ...(row?.phase === 'EXITED' && row.exitCode !== undefined ? { exitCode: row.exitCode } : {}) };
    };
    const status = await currentStatus();
    await assertWorkspaceIdle(task, runtime, observe);
    await assertRegisteredAdmissionWorktree(task, runtime);
    if (!same(task, await loadWorkspace(runtime, task.id)) || verificationFingerprint !== await snapshot(task, runtime)
      || source.fingerprint !== (await exportSourceSnapshot(task.worktree, runtime)).fingerprint
      || !same(firstArtifacts, await remoteResultArtifacts(task.directory))) fail();
    await assertPreparationReady(task, runtime, runtimePath);
    await assertWorkspaceIdle(task, runtime, observe);
    if (!same(status, await currentStatus())) fail();
    // Backend observers can be asynchronous. Recheck immutable bindings and raw
    // source/artifacts AFTER the last observer, not only before idle/status calls.
    if (!same(task, await loadWorkspace(runtime, task.id)) || !same(admission, await admissionRecords(task))) fail();
    await assertPreparationReady(task, runtime, runtimePath);
    await assertRegisteredAdmissionWorktree(task, runtime);
    if (verificationFingerprint !== await snapshot(task, runtime)
      || source.fingerprint !== (await exportSourceSnapshot(task.worktree, runtime)).fingerprint
      || !same(firstArtifacts, await remoteResultArtifacts(task.directory))) fail();
    guard();
    return sealRemoteResult({ task: task.id, attempt: null, nonce: task.nonce, host: task.executionHost,
      sourceFingerprint: task.sourceFingerprint, sourceHead: task.sourceHead, sourceTree: task.sourceTree, base: task.base },
    verificationFingerprint, source, status, firstArtifacts);
}

// Pure envelope construction for trusted collectors AFTER all current idle and
// identity guards. A hash is never admission, completion or acceptance authority.
export function sealRemoteResult(binding, verificationFingerprint, source, status, artifacts) {
  if (!validBinding(binding) || !hash(verificationFingerprint) || !validateStatus(status, binding)) fail();
  const result = { version: binding.attempt === null ? 1 : 2, binding: canonicalBinding(binding),
    verificationFingerprint, source, status, artifacts, accepted: false, reviewRequired: true };
  const text = JSON.stringify(result);
  if (Buffer.byteLength(text) + 82 > RESULT_LIMITS.envelope) fail();
  return { ...result, fingerprint: digest(text) };
}

// Capture this controller-local identity alongside the origin snapshot BEFORE
// submission. It is never inferred from a remote response or source fingerprint.
export async function resultOriginIdentity(repo, runtime) {
  const repository = await repositoryIdentity(repo, runtime), st = await lstat(repo);
  return { path: repo, device: st.dev, inode: st.ino, repository };
}

export async function openReviewRoot(path) {
  if (!isAbsolute(path) || await realpath(path) !== path) fail();
  // Without a .git of its own, a mirror must not inherit another repository's
  // discovery/control context. Bind-mounted aliases must not bypass isolation.
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    try { await lstat(join(ancestor, '.git')); fail(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (dirname(ancestor) === ancestor) break;
  }
  assertNoPayloadMounts(path, [path], await readFile('/proc/self/mountinfo', 'utf8'));
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await fd.stat();
    if (st.uid !== process.getuid() || st.mode & 0o077) fail();
    return fd;
  } catch (error) { await fd.close(); throw error; }
}
async function writeExclusive(parent, name, data) {
  const file = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
  await parent.sync();
}
async function mirrorTree(parent, name, files, blobs) {
  await mkdir(`/proc/self/fd/${parent.fd}/${name}`, { mode: 0o700 });
  const root = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const file of files) {
      const handles = []; let directory = root;
      try {
        const parts = file.path.split('/');
        for (const part of parts.slice(0, -1)) {
          const path = `/proc/self/fd/${directory.fd}/${part}`;
          try { await mkdir(path, { mode: 0o700 }); await directory.sync(); }
          catch (error) { if (error.code !== 'EEXIST') throw error; }
          directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(directory);
          const st = await directory.stat(); if (st.uid !== process.getuid() || st.mode & 0o077) fail();
        }
        // Symlinks are inert regular target-byte files. Executable bits are only
        // metadata. A mirror is never a registered Git/worker/check workspace.
        await writeExclusive(directory, parts.at(-1), blobs.get(file.blob));
      } finally { for (const fd of handles.reverse()) await fd.close(); }
    }
    await root.sync();
  } finally { await root.close(); }
  await parent.sync();
}
// Caller supplies pre-existing operator-owned mirror root and original local repo
// mapping. No remote pathname becomes a local source/control path. No auto-apply.
export async function importRemoteResult(value, { binding, origin, previous, repo, originIdentity, runtime: configuredRuntime, mirrorRoot }) {
  const validated = validateRemoteResult(value, { binding, origin, previous }), runtime = structuredClone(configuredRuntime);
  // Copy/validate before awaits; preserve local mapping only on the controller.
  const expectedOrigin = validated.original.snapshot, envelope = validated.envelope, expectedIdentity = structuredClone(originIdentity);
  if (!isAbsolute(runtime.flock ?? '') || !isAbsolute(repo) || !isAbsolute(mirrorRoot) || await realpath(repo) !== repo || inside(mirrorRoot, repo) || inside(repo, mirrorRoot)
    || inside(mirrorRoot, repo + '.worktrees') || (runtime.state && (inside(mirrorRoot, runtime.state) || inside(runtime.state, mirrorRoot)))
    || (runtime.remoteSourceRoot && (inside(mirrorRoot, runtime.remoteSourceRoot) || inside(runtime.remoteSourceRoot, mirrorRoot)))
    || !same(expectedIdentity, await resultOriginIdentity(repo, runtime))) fail();
  const sourceState = (await exportSourceSnapshot(repo, runtime)).fingerprint === expectedOrigin.fingerprint ? 'UNCHANGED' : 'DRIFTED';
  const parent = await openReviewRoot(mirrorRoot);
  try {
    return await withTaskLock({ ...runtime, state: mirrorRoot }, envelope.binding.task, false, async () => {
      const name = reviewMirrorName(envelope.binding.task, envelope.fingerprint);
      let root;
      try {
        // Same-result imports never overwrite or silently accept a partial mirror.
        await mkdir(`/proc/self/fd/${parent.fd}/${name}`, { mode: 0o700 }); await parent.sync();
        root = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        await writeExclusive(root, 'result.json', JSON.stringify(envelope) + '\n');
        await writeExclusive(root, 'origin.json', JSON.stringify(expectedOrigin) + '\n');
        const baseline = validated.previous?.source ?? validated.original;
        if (validated.previous) await writeExclusive(root, 'previous.json', JSON.stringify(validated.previous.envelope) + '\n');
        await mirrorTree(root, 'baseline', baseline.snapshot.baseline, baseline.blobs);
        await mirrorTree(root, 'current', envelope.source.baseline, validated.source.blobs);
        for (let i = 0; i < artifactNames.length; i++) if (validated.artifacts[i] !== null) await writeExclusive(root, `artifact-${artifactNames[i]}`, validated.artifacts[i]);
        const currentSourceState = (await exportSourceSnapshot(repo, runtime)).fingerprint === expectedOrigin.fingerprint ? 'UNCHANGED' : 'DRIFTED';
        if (!same(expectedIdentity, await resultOriginIdentity(repo, runtime))) fail();
        const review = reviewMirrorMetadata(envelope, expectedOrigin, expectedIdentity,
          sourceState === 'UNCHANGED' && currentSourceState === 'UNCHANGED' ? 'UNCHANGED' : 'DRIFTED', randomUUID(), validated.previous?.envelope);
        // Written last. Absence means interrupted import, never readiness/acceptance.
        await writeExclusive(root, 'review.json', JSON.stringify(review, null, 2) + '\n');
        const st = await lstat(mirrorRoot), held = await parent.stat();
        const child = await lstat(join(mirrorRoot, name)), childHeld = await root.stat();
        if (st.ino !== held.ino || st.dev !== held.dev || await realpath(mirrorRoot) !== mirrorRoot
          || child.ino !== childHeld.ino || child.dev !== childHeld.dev || !child.isDirectory() || child.isSymbolicLink()) fail();
        return { ...review, mirror: join(mirrorRoot, name),
          mirrorIdentity: { device: childHeld.dev, inode: childHeld.ino, materialization: review.materialization } };
      } finally { await root?.close(); }
    });
  } finally { await parent.close(); }
}

export function reviewMirrorName(task, fingerprint) {
  if (!isUUID(task) || !hash(fingerprint)) fail();
  return `${task}-${fingerprint}`;
}
// Pure projection shared by creation and cleanup; inputs are validated envelopes
// and the independently retained controller origin identity, never remote paths.
export function reviewMirrorMetadata(envelope, origin, originIdentity, sourceState, materialization, previous) {
  if (!['UNCHANGED', 'DRIFTED'].includes(sourceState) || !isUUID(materialization)
    || (envelope.version === 2 && previous?.fingerprint !== envelope.binding.revision.previousFingerprint)) fail();
  const baseline = previous?.source ?? origin;
  const changes = [], before = new Map(baseline.baseline.map(f => [f.path, f]));
  const after = new Map(envelope.source.baseline.map(f => [f.path, f]));
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(path), b = after.get(path);
    if (!same(a, b)) changes.push({ path, before: a ?? null, after: b ?? null });
  }
  return { version: 1, kind: 'remote-review-mirror', task: envelope.binding.task, fingerprint: envelope.fingerprint, materialization,
    originRepository: structuredClone(originIdentity), sourceState, changes,
    ...(previous ? { attempt: envelope.binding.attempt, nonce: envelope.binding.nonce,
      changesRelativeTo: 'previous-result', previousFingerprint: previous.fingerprint } : {}),
    symlinksAreRegularFiles: true, executableModesAreMetadata: true,
    checks: [], accepted: false, reviewRequired: true, integrationRequired: true };
}
