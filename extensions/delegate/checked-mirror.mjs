// Local inert checked review materialization ONLY. No Git checkout, worker,
// command execution from results, acceptance, integration or cleanup operation.
import { constants } from 'node:fs';
import { open, mkdir, lstat, realpath, opendir } from 'node:fs/promises';
import { join, isAbsolute, dirname, basename, normalize } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { digest } from './core.mjs';
import { isUUID, keys } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { openReviewRoot, resultOriginIdentity } from './result-transfer.mjs';
import { exportSourceSnapshot } from './source-transfer.mjs';
import { validateCheckedInitialResult, WORKER_ARTIFACT_NAMES } from './checked-result.mjs';
import { validateCheckedFirstResult } from './checked-first-result.mjs';
import { CHECK_ARTIFACT_NAMES, checkedArtifactBytes } from './checked-evidence.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const inside = (path, root) => path === root || path.startsWith(root + '/');
const refuse = () => { throw new Error('Checked review mirror refused/incomplete; retain data, no overwrite, execution, integration or cleanup'); };
const bytes = value => Buffer.from(JSON.stringify(value) + '\n');
const id = st => {
  if (!Number.isSafeInteger(st.dev) || st.dev < 0 || !Number.isSafeInteger(st.ino) || st.ino <= 0) refuse();
  return { device: st.dev, inode: st.ino };
};
const privateDirectory = st => st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o7777) === 0o700;
const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String).join(':');
export function checkedMirrorName(task, fingerprint) {
  if (!isUUID(task) || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) refuse();
  return `checked-${task}-${fingerprint}`;
}
function changes(before, after) {
  const a = new Map(before.map(file => [file.path, file])), b = new Map(after.map(file => [file.path, file]));
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap(path => same(a.get(path), b.get(path)) ? []
    : [{ path, before: a.get(path) ?? null, after: b.get(path) ?? null }]);
}
// Inputs are already validated snapshots plus independently retained LOCAL
// identity. This is a review projection, never a self-approved disposal plan.
export function checkedMirrorMetadata(validated, originIdentity, sourceState, materialization) {
  if (!['UNCHANGED', 'DRIFTED'].includes(sourceState) || !isUUID(materialization)) refuse();
  const { envelope, previous } = validated, baseline = previous?.source ?? validated.original;
  return { version: 1, kind: 'remote-checked-review-mirror', resultKind: envelope.kind, task: envelope.binding.task,
    attempt: envelope.binding.attempt, nonce: envelope.binding.nonce, fingerprint: envelope.fingerprint, materialization,
    originRepository: structuredClone(originIdentity), sourceState,
    changes: changes(baseline.snapshot.baseline, validated.source.snapshot.baseline), changesRelativeTo: previous ? 'previous-result' : 'origin',
    ...(previous ? { previousFingerprint: previous.envelope.fingerprint } : {}),
    symlinksAreRegularFiles: true, executableModesAreMetadata: true,
    checks: envelope.checks.map(check => ({ index: check.index, state: check.outcome.state, passed: check.outcome.passed,
      currentToResult: check.outcome.current, code: check.outcome.code, signal: check.outcome.signal,
      requestNonce: check.journal?.claim.request.binding.nonce ?? null, claimFingerprint: check.journal?.claim.fingerprint ?? null,
      artifacts: check.artifacts.map((artifact, index) => artifact === null ? { name: CHECK_ARTIFACT_NAMES[index], present: false }
        : { name: artifact.name, present: true, bytes: artifact.bytes, sha256: artifact.sha256 }) })),
    missingChecks: [...validated.missingChecks], currentLiveness: 'UNVERIFIED', runnable: false,
    accepted: false, reviewRequired: true, integrationRequired: true };
}
export function checkedMirrorDataPlan(validated) {
  const files = new Map(), directories = new Set(['']);
  const add = (path, data) => {
    if (files.has(path) || !Buffer.isBuffer(data) || path.split('/').some(part => !part || ['.', '..'].includes(part))) refuse();
    files.set(path, data);
    const parts = path.split('/'); parts.pop();
    while (parts.length) { directories.add(parts.join('/')); parts.pop(); }
  };
  add('result.json', bytes(validated.envelope)); add('origin.json', bytes(validated.original.snapshot));
  if (validated.previous) add('previous.json', bytes(validated.previous.envelope));
  for (const [prefix, source] of [['baseline', validated.previous?.source ?? validated.original], ['current', validated.source]]) {
    directories.add(prefix);
    for (const file of source.snapshot.baseline) add(`${prefix}/${file.path}`, source.blobs.get(file.blob));
  }
  validated.envelope.artifacts.forEach((artifact, i) => {
    const data = checkedArtifactBytes(artifact, WORKER_ARTIFACT_NAMES[i]);
    if (data !== null) add(`artifact-${WORKER_ARTIFACT_NAMES[i]}`, data);
  });
  for (const check of validated.envelope.checks) {
    const prefix = `checks/${check.index}`;
    add(`${prefix}/journal.json`, bytes(check.journal)); add(`${prefix}/outcome.json`, bytes(check.outcome));
    check.artifacts.forEach((artifact, i) => {
      const data = checkedArtifactBytes(artifact, CHECK_ARTIFACT_NAMES[i]);
      if (data !== null) add(`${prefix}/${CHECK_ARTIFACT_NAMES[i]}`, data);
    });
  }
  return { files, directories };
}
async function writeFile(root, path, data, device) {
  const parts = path.split('/'), handles = []; let parent = root;
  try {
    for (const part of parts.slice(0, -1)) {
      const name = `/proc/self/fd/${parent.fd}/${part}`;
      try { await mkdir(name, { mode: 0o700 }); await parent.sync(); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      parent = await open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(parent);
      const st = await parent.stat(); if (!privateDirectory(st) || st.dev !== device) refuse();
    }
    const name = `/proc/self/fd/${parent.fd}/${parts.at(-1)}`;
    const fd = await open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      await fd.writeFile(data); await fd.sync();
      const st = await fd.stat(), named = await lstat(name);
      if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600 || st.nlink !== 1 || st.size !== data.length
        || st.dev !== device || !same(id(st), id(named)) || named.isSymbolicLink()) refuse();
    } finally { await fd.close(); }
    await parent.sync();
  } finally { for (const handle of handles.reverse()) await handle.close(); }
}
export async function verifyCheckedMirrorFile(parent, name, data, device) {
  const path = `/proc/self/fd/${parent.fd}/${name}`, fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n
      || before.dev !== BigInt(device) || before.size !== BigInt(data.length)) refuse();
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536); let offset = 0;
    while (offset < data.length) {
      const read = await fd.read(buffer, 0, Math.min(buffer.length, data.length - offset), offset);
      if (!read.bytesRead) refuse(); hash.update(buffer.subarray(0, read.bytesRead)); offset += read.bytesRead;
    }
    if (hash.digest('hex') !== digest(data) || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true }))) refuse();
  } finally { await fd.close(); }
}
// Full local materialization verification, not execution or a deletion walk.
async function verify(root, plan, device) {
  const seen = new Set(), dirs = new Set(['']); let visited = 0;
  const walk = async (parent, prefix = '') => {
    const names = [], iterator = await opendir(`/proc/self/fd/${parent.fd}`, { encoding: 'buffer' });
    for await (const entry of iterator) {
      if (++visited > plan.files.size + plan.directories.size) refuse();
      names.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(entry.name));
    }
    for (const name of names.sort()) {
      const path = prefix + name, heldPath = `/proc/self/fd/${parent.fd}/${name}`, st = await lstat(heldPath);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!plan.directories.has(path) || !privateDirectory(st) || st.dev !== device) refuse();
        const child = await open(heldPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (!same(id(st), id(await child.stat()))) refuse();
          dirs.add(path); await walk(child, path + '/');
          if (!same(id(st), id(await lstat(heldPath)))) refuse();
        } finally { await child.close(); }
      } else {
        if (!st.isFile() || st.isSymbolicLink() || !plan.files.has(path)) refuse();
        await verifyCheckedMirrorFile(parent, name, plan.files.get(path), device); seen.add(path);
      }
    }
  };
  await walk(root);
  if (seen.size !== plan.files.size || dirs.size !== plan.directories.size) refuse();
}
// Local protection paths only, never remote result paths. Missing leaf paths
// retain symlinked-ancestor protection instead of being assumed unaliased.
export async function checkedMirrorProtectedPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || /[\x00-\x1f\x7f]/.test(path)) refuse();
  const parts = []; let parent = path;
  for (;;) {
    try { return join(await realpath(parent), ...parts); }
    catch (error) {
      if (error.code !== 'ENOENT' || dirname(parent) === parent) throw error;
      parts.unshift(basename(parent)); parent = dirname(parent);
    }
  }
}
export async function importCheckedResult(value, options, { guard = () => {} } = {}) {
  // Copy ALL caller-owned data before any await. The checked validators retain
  // some raw evidence objects; no async writer may observe later caller mutation.
  const input = structuredClone(value), config = structuredClone(options);
  if (!keys(config, ['binding', 'origin', 'previous', 'repo', 'originIdentity', 'runtime', 'mirrorRoot'],
    ['binding', 'origin', 'repo', 'originIdentity', 'runtime', 'mirrorRoot'])) refuse();
  const { binding, origin, previous, repo, originIdentity, runtime, mirrorRoot } = config;
  if (binding?.attempt === null && previous !== undefined) refuse();
  const validated = binding?.attempt === null ? validateCheckedInitialResult(input, { binding, origin })
    : validateCheckedFirstResult(input, { binding, origin, previous });
  const envelope = validated.envelope, expectedOrigin = validated.original.snapshot;
  if (!runtime || !isAbsolute(runtime.flock ?? '') || !isAbsolute(repo ?? '') || !isAbsolute(mirrorRoot ?? '')
    || await realpath(repo) !== repo || !same(originIdentity, await resultOriginIdentity(repo, runtime))) refuse();
  // Approved provenance can identify the originally captured checkout OR its
  // canonical main repository. Neither comparison turns a remote path into IO.
  if (![originIdentity.path, originIdentity.repository.main].includes(envelope.binding.remoteCheck.repository.controllerPath)) refuse();
  for (const identity of [originIdentity, originIdentity.repository.mainIdentity, originIdentity.repository.commonIdentity]) {
    id({ dev: identity.device, ino: identity.inode });
  }
  const excluded = [repo, originIdentity.repository.main, originIdentity.repository.common, repo + '.worktrees',
    originIdentity.repository.main + '.worktrees', runtime.state, runtime.remoteSourceRoot].filter(path => path !== undefined);
  for (const path of excluded) {
    const actual = await checkedMirrorProtectedPath(path);
    if (inside(mirrorRoot, path) || inside(path, mirrorRoot) || inside(mirrorRoot, actual) || inside(actual, mirrorRoot)) refuse();
  }
  const sourceBefore = (await exportSourceSnapshot(repo, runtime, { sourcePolicy: envelope.binding.remoteCheck.sourcePolicy })).fingerprint === expectedOrigin.fingerprint ? 'UNCHANGED' : 'DRIFTED';
  const parent = await openReviewRoot(mirrorRoot);
  try {
    if (!privateDirectory(await parent.stat())) refuse();
    return await withTaskLock({ ...runtime, state: mirrorRoot }, envelope.binding.task, false, async () => {
      const name = checkedMirrorName(envelope.binding.task, envelope.fingerprint), path = join(mirrorRoot, name);
      let root;
      try {
        await mkdir(`/proc/self/fd/${parent.fd}/${name}`, { mode: 0o700 }); await parent.sync();
        root = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const identity = await root.stat();
        if (!privateDirectory(identity) || identity.dev !== (await parent.stat()).dev) refuse();
        const beforeWrites = await openReviewRoot(mirrorRoot);
        try {
          if (!same(id(await beforeWrites.stat()), id(await parent.stat())) || !same(id(await lstat(path)), id(identity))) refuse();
        } finally { await beforeWrites.close(); }
        const plan = checkedMirrorDataPlan(validated);
        for (const directory of [...plan.directories].filter(Boolean).sort()) {
          // Empty baseline/current trees must exist even without source files.
          const parts = directory.split('/'), handles = []; let current = root;
          try {
            for (const part of parts) {
              const target = `/proc/self/fd/${current.fd}/${part}`;
              try { await mkdir(target, { mode: 0o700 }); await current.sync(); } catch (error) { if (error.code !== 'EEXIST') throw error; }
              current = await open(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(current);
              const st = await current.stat(); if (!privateDirectory(st) || st.dev !== identity.dev) refuse();
            }
          } finally { for (const handle of handles.reverse()) await handle.close(); }
        }
        for (const [file, data] of plan.files) await writeFile(root, file, data, identity.dev);
        guard();
        const sourceAfter = (await exportSourceSnapshot(repo, runtime, { sourcePolicy: envelope.binding.remoteCheck.sourcePolicy })).fingerprint === expectedOrigin.fingerprint ? 'UNCHANGED' : 'DRIFTED';
        if (!same(originIdentity, await resultOriginIdentity(repo, runtime))) refuse();
        const review = checkedMirrorMetadata(validated, originIdentity, sourceBefore === 'UNCHANGED' && sourceAfter === 'UNCHANGED' ? 'UNCHANGED' : 'DRIFTED', randomUUID());
        const reviewBytes = Buffer.from(JSON.stringify(review, null, 2) + '\n'); if (reviewBytes.length > 64 * 1024 * 1024) refuse();
        const checkedParent = await openReviewRoot(mirrorRoot);
        try { if (!same(id(await checkedParent.stat()), id(await parent.stat()))) refuse(); } finally { await checkedParent.close(); }
        await verify(root, plan, identity.dev);
        const checkIdentity = async () => {
          const named = await lstat(path), parentNow = await lstat(mirrorRoot);
          if (!privateDirectory(named) || !same(id(named), id(identity)) || !same(id(await parent.stat()), id(parentNow))
            || await realpath(mirrorRoot) !== mirrorRoot) refuse();
        };
        await checkIdentity();
        // Completion marker LAST; absence is an interrupted import, never
        // acceptance. Failures retain partial data; duplicate imports refuse.
        await writeFile(root, 'review.json', reviewBytes, identity.dev);
        await verifyCheckedMirrorFile(root, 'review.json', reviewBytes, identity.dev);
        await checkIdentity();
        return { ...review, mirror: path, mirrorIdentity: { ...id(identity), materialization: review.materialization, reviewSha256: digest(reviewBytes) } };
      } finally { await root?.close(); }
    });
  } finally { await parent.close(); }
}
