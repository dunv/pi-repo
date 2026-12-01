// Local inert-review cleanup only. Never query, mutate or delete remote state.
import { constants } from 'node:fs';
import { open, lstat, opendir, unlink, rmdir, realpath } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { digest } from './core.mjs';
import { keys, isUUID } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { validateRemoteResult, openReviewRoot, reviewMirrorName, reviewMirrorMetadata } from './result-transfer.mjs';

const CLOSING = 'mirror-cleanup.json';
// Covers the pretty-printed change projection of two independently bounded
// source snapshots, including repeated 1 KiB paths; not a wider source limit.
const METADATA_LIMIT = 64 * 1024 * 1024;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const inside = (p, root) => p === root || p.startsWith(root + '/');
const refusal = () => { throw new Error('Review mirror cleanup refused; retain data and inspect, no remote cleanup or automatic retry'); };
const privateDirectory = st => st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o7777) === 0o700;
const identity = st => ({ device: st.dev, inode: st.ino });
const validIdentity = v => keys(v, ['device', 'inode', 'materialization']) && Number.isSafeInteger(v.device) && Number.isSafeInteger(v.inode)
  && v.device >= 0 && v.inode > 0 && isUUID(v.materialization);
const bytes = value => Buffer.from(JSON.stringify(value) + '\n');
const fileStamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String);

async function optionalJSON(root, name) {
  let file;
  try { file = await open(`/proc/self/fd/${root.fd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n
      || before.nlink !== 1n || before.size > BigInt(METADATA_LIMIT)) refusal();
    const data = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await file.read(data, 0, data.length, 0);
    const after = await file.stat({ bigint: true });
    if (bytesRead !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) refusal();
    // Present JSON null/false/arrays are not an absent cleanup transaction.
    const value = JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) refusal();
    return value;
  } finally { await file.close(); }
}
function expectedFiles(validated, review) {
  const files = new Map(), directories = new Set(['']);
  const add = (path, data) => {
    files.set(path, { size: data.length, sha256: digest(data) });
    const parts = path.split('/'); parts.pop();
    while (parts.length) { directories.add(parts.join('/')); parts.pop(); }
  };
  add('result.json', bytes(validated.envelope)); add('origin.json', bytes(validated.original.snapshot));
  if (validated.previous) add('previous.json', bytes(validated.previous.envelope));
  add('review.json', Buffer.from(JSON.stringify(review, null, 2) + '\n'));
  for (const [prefix, source] of [['baseline', validated.previous?.source ?? validated.original], ['current', validated.source]]) {
    directories.add(prefix);
    for (const file of source.snapshot.baseline) add(`${prefix}/${file.path}`, source.blobs.get(file.blob));
  }
  const names = ['report.md', 'result.json', 'claude-result.json'];
  for (let i = 0; i < names.length; i++) if (validated.artifacts[i] !== null) add(`artifact-${names[i]}`, validated.artifacts[i]);
  return { files, directories };
}
async function verifyFile(parent, name, expected, device) {
  const path = `/proc/self/fd/${parent.fd}/${name}`, file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!expected || !before.isFile() || before.uid !== BigInt(process.getuid()) || before.dev !== BigInt(device)
      || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size !== BigInt(expected.size)) refusal();
    const hash = createHash('sha256'), buffer = Buffer.alloc(65536); let offset = 0;
    while (offset < expected.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, expected.size - offset), offset);
      if (!bytesRead) refusal(); hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    const after = await file.stat({ bigint: true }), current = await lstat(path, { bigint: true });
    if (hash.digest('hex') !== expected.sha256 || !same(fileStamp(before), fileStamp(after))
      || !same(fileStamp(before), fileStamp(current)) || current.isSymbolicLink()) refusal();
  } finally { await file.close(); }
}
// Content is compared to the independently retained envelope, never to an
// unconstrained deletion inventory supplied by a caller or stored inside source.
async function walk(root, expected, closing, remove = false) {
  const device = (await root.stat()).dev, seen = new Set(), dirs = new Set(['']);
  let visited = 0;
  const visit = async (parent, prefix = '') => {
    const names = [], iterator = await opendir(`/proc/self/fd/${parent.fd}`, { encoding: 'buffer' });
    for await (const entry of iterator) {
      if (++visited > expected.files.size + expected.directories.size + 1) refusal();
      names.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(entry.name));
    }
    for (const name of names.sort()) {
      const path = prefix + name;
      if (prefix === '' && name === CLOSING) {
        if (!closing) refusal();
        await verifyFile(parent, name, { size: bytes(closing).length, sha256: digest(bytes(closing)) }, device); continue;
      }
      const entry = `/proc/self/fd/${parent.fd}/${name}`, st = await lstat(entry);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!expected.directories.has(path) || !privateDirectory(st) || st.dev !== device) refusal();
        dirs.add(path);
        const child = await open(entry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (!same(identity(st), identity(await child.stat()))) refusal();
          await visit(child, path + '/');
          if (remove) {
            if (!same(identity(st), identity(await lstat(entry)))) refusal();
            await rmdir(entry); await parent.sync();
          }
        } finally { await child.close(); }
      } else {
        if (st.isSymbolicLink() || !st.isFile() || !expected.files.has(path)) refusal();
        await verifyFile(parent, name, expected.files.get(path), device); seen.add(path);
        // Retain original review metadata alongside the closing plan until last.
        if (remove && path !== 'review.json') { await unlink(entry); await parent.sync(); }
      }
    }
  };
  await visit(root);
  if (!closing && (seen.size !== expected.files.size || dirs.size !== expected.directories.size)) refusal();
}
async function writeClosing(root, value) {
  const fd = await open(`/proc/self/fd/${root.fd}/${CLOSING}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await fd.writeFile(bytes(value)); await fd.sync(); } finally { await fd.close(); }
  await root.sync();
}

// The caller must retain the result/needed evidence and establish foreground
// readers/writers idle before explicitly requesting this operation. No auto-run.
export async function cleanupReviewMirror(value, options, input, { guard = () => {} } = {}) {
  if (!keys(input, ['expectedIdentity', 'disposition', 'summary']) || !validIdentity(input.expectedIdentity)
    || !['used', 'discarded'].includes(input.disposition) || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000) refusal();
  const validated = validateRemoteResult(value, options), request = structuredClone(input);
  const rootIdentity = { device: request.expectedIdentity.device, inode: request.expectedIdentity.inode };
  const mirrorRoot = options.mirrorRoot, runtime = structuredClone(options.runtime), originIdentity = structuredClone(options.originIdentity);
  const sessionFiles = structuredClone(options.sessionFiles ?? []);
  if (!Array.isArray(sessionFiles) || sessionFiles.some(path => typeof path !== 'string' || !isAbsolute(path))) refusal();
  if (!isAbsolute(runtime.flock ?? '') || !isAbsolute(mirrorRoot) || typeof originIdentity?.path !== 'string' || !isAbsolute(originIdentity.path)
    || inside(mirrorRoot, originIdentity.path) || inside(originIdentity.path, mirrorRoot) || inside(mirrorRoot, originIdentity.path + '.worktrees')
    || (runtime.state && (inside(mirrorRoot, runtime.state) || inside(runtime.state, mirrorRoot)))
    || (runtime.remoteSourceRoot && (inside(mirrorRoot, runtime.remoteSourceRoot) || inside(runtime.remoteSourceRoot, mirrorRoot)))) refusal();
  const name = reviewMirrorName(validated.envelope.binding.task, validated.envelope.fingerprint), mirror = join(mirrorRoot, name);
  for (const file of sessionFiles) {
    const actual = await realpath(file).catch(error => { if (error.code === 'ENOENT') return file; throw error; });
    if (inside(file, mirror) || inside(actual, mirror)) refusal();
  }
  const parent = await openReviewRoot(mirrorRoot);
  try {
    return await withTaskLock({ ...runtime, state: mirrorRoot }, validated.envelope.binding.task, false, async () => {
      const path = `/proc/self/fd/${parent.fd}/${name}`, root = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const st = await root.stat();
        if (!privateDirectory(st) || !same(identity(st), rootIdentity)) refusal();
        let closing = await optionalJSON(root, CLOSING), review = await optionalJSON(root, 'review.json');
        if (closing) {
          if (!keys(closing, ['version', 'task', 'fingerprint', 'originFingerprint', 'identity', 'review']) || closing.version !== 1
            || closing.task !== validated.envelope.binding.task || closing.fingerprint !== validated.envelope.fingerprint
            || closing.originFingerprint !== validated.original.snapshot.fingerprint || !same(closing.identity, request.expectedIdentity)
            || (review !== null && !same(review, closing.review))) refusal();
          review ??= closing.review;
        }
        if (!review || !same(review, reviewMirrorMetadata(validated.envelope, validated.original.snapshot, originIdentity, review.sourceState, request.expectedIdentity.materialization, validated.previous?.envelope))) refusal();
        const expected = expectedFiles(validated, review);
        await walk(root, expected, closing); guard();
        if (!closing) {
          closing = { version: 1, task: validated.envelope.binding.task, fingerprint: validated.envelope.fingerprint,
            originFingerprint: validated.original.snapshot.fingerprint, identity: request.expectedIdentity, review };
          if (bytes(closing).length > METADATA_LIMIT) refusal();
          await writeClosing(root, closing);
        }
        // A closing plan permits missing expected files only, never new/changed
        // bytes or a changed root. Reconnect needs another explicit call.
        await walk(root, expected, closing); guard();
        const checkedParent = await openReviewRoot(mirrorRoot);
        try { if (!same(identity(await checkedParent.stat()), identity(await parent.stat()))) refusal(); }
        finally { await checkedParent.close(); }
        const current = await lstat(join(mirrorRoot, name)), held = await parent.stat(), parentCurrent = await lstat(mirrorRoot);
        if (!same(identity(current), rootIdentity) || current.isSymbolicLink() || await realpath(mirrorRoot) !== mirrorRoot
          || !same(identity(held), identity(parentCurrent))) refusal();
        await walk(root, expected, closing, true);
        const remainingReview = await optionalJSON(root, 'review.json');
        if (remainingReview !== null) {
          if (!same(remainingReview, review)) refusal();
          await verifyFile(root, 'review.json', expected.files.get('review.json'), st.dev);
          await unlink(`/proc/self/fd/${root.fd}/review.json`); await root.sync();
        }
        await verifyFile(root, CLOSING, { size: bytes(closing).length, sha256: digest(bytes(closing)) }, st.dev);
        await unlink(`/proc/self/fd/${root.fd}/${CLOSING}`); await root.sync();
        if (!same(identity(await lstat(path)), rootIdentity)) refusal();
        await rmdir(path); await parent.sync();
        return { task: validated.envelope.binding.task, fingerprint: validated.envelope.fingerprint, disposition: request.disposition,
          summary: request.summary, removed: join(mirrorRoot, name), remoteCleanup: false, archived: false };
      } finally { await root.close(); }
    });
  } finally { await parent.close(); }
}
