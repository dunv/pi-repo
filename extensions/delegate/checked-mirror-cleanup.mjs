// Explicit LOCAL checked inert-mirror disposal only. No remote queries,
// source integration, archive, sweeper, automatic resume or worker authority.
import { constants } from 'node:fs';
import { open, lstat, opendir, unlink, rmdir, realpath } from 'node:fs/promises';
import { join, isAbsolute, normalize } from 'node:path';
import { TextDecoder } from 'node:util';
import { digest } from './core.mjs';
import { keys, isUUID } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { openReviewRoot } from './result-transfer.mjs';
import { validateCheckedInitialResult } from './checked-result.mjs';
import { validateCheckedFirstResult } from './checked-first-result.mjs';
import { checkedMirrorName, checkedMirrorMetadata, checkedMirrorDataPlan, verifyCheckedMirrorFile, checkedMirrorProtectedPath } from './checked-mirror.mjs';

const CLOSING = 'checked-mirror-cleanup.json', META_LIMIT = 64 * 1024 * 1024, CLOSING_LIMIT = META_LIMIT + 8192;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const bytes = value => Buffer.from(JSON.stringify(value) + '\n');
const pretty = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const inside = (path, root) => path === root || path.startsWith(root + '/');
const refuse = () => { throw new Error('Checked mirror cleanup refused/incomplete; retain data, no remote cleanup or automatic retry'); };
const privateDirectory = st => st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o7777) === 0o700;
const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String).join(':');
const physical = value => keys(value, ['device', 'inode']) && Number.isSafeInteger(value.device) && value.device >= 0
  && Number.isSafeInteger(value.inode) && value.inode > 0;
function identity(st) {
  const value = { device: st.dev, inode: st.ino }; if (!physical(value)) refuse(); return value;
}
function validIdentity(value) {
  return keys(value, ['device', 'inode', 'materialization', 'reviewSha256'])
    && physical({ device: value.device, inode: value.inode }) && isUUID(value.materialization)
    && typeof value.reviewSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.reviewSha256);
}
function absolute(path) {
  return typeof path === 'string' && isAbsolute(path) && normalize(path) === path && !/[\x00-\x1f\x7f]/.test(path);
}
async function readJSON(root, name, limit) {
  const path = `/proc/self/fd/${root.fd}/${name}`; let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n
      || before.size > BigInt(limit)) refuse();
    const data = Buffer.alloc(Number(before.size) + 1); let length = 0;
    while (length < data.length) {
      const read = await fd.read(data, length, data.length - length, length);
      if (!read.bytesRead) break; length += read.bytesRead;
    }
    if (length !== Number(before.size) || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true }))) refuse();
    const raw = data.subarray(0, length), value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) refuse();
    return { value, data: raw };
  } finally { await fd.close(); }
}
function closingRecord(validated, request, review) {
  const envelope = validated.envelope;
  return { version: 1, kind: 'checked-mirror-cleanup', task: envelope.binding.task, attempt: envelope.binding.attempt,
    nonce: envelope.binding.nonce, fingerprint: envelope.fingerprint, originFingerprint: validated.original.snapshot.fingerprint,
    previousFingerprint: validated.previous?.envelope.fingerprint ?? null, identity: request.expectedIdentity,
    disposition: request.disposition, summary: request.summary, review };
}
async function writeClosing(root, data, device) {
  if (data.length > CLOSING_LIMIT) refuse();
  const fd = await open(`/proc/self/fd/${root.fd}/${CLOSING}`,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
  await root.sync(); await verifyCheckedMirrorFile(root, CLOSING, data, device);
}
// Existing files must match the independently retained result byte plan. Only
// a validated closing transaction permits MISSING expected entries, never extras,
// changed bytes, links, mounts, ownership/mode changes or another generation.
async function walk(root, plan, closing, device, { remove = false, progressed = async () => {} } = {}) {
  const seen = new Set(), dirs = new Set(['']); let visited = 0;
  const visit = async (parent, prefix = '') => {
    const names = [], iterator = await opendir(`/proc/self/fd/${parent.fd}`, { encoding: 'buffer' });
    for await (const entry of iterator) {
      if (++visited > plan.files.size + plan.directories.size + 1) refuse();
      names.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(entry.name));
    }
    for (const name of names.sort()) {
      const path = prefix + name, held = `/proc/self/fd/${parent.fd}/${name}`;
      if (!prefix && name === CLOSING) {
        if (!closing) refuse(); await verifyCheckedMirrorFile(parent, name, bytes(closing), device); continue;
      }
      const st = await lstat(held);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!plan.directories.has(path) || !privateDirectory(st) || st.dev !== device) refuse();
        const child = await open(held, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          if (!same(identity(st), identity(await child.stat()))) refuse();
          dirs.add(path); await visit(child, path + '/');
          if (!same(identity(st), identity(await lstat(held)))) refuse();
          if (remove) { await rmdir(held); await parent.sync(); await progressed(); }
        } finally { await child.close(); }
      } else {
        if (!st.isFile() || st.isSymbolicLink() || !plan.files.has(path)) refuse();
        await verifyCheckedMirrorFile(parent, name, plan.files.get(path), device); seen.add(path);
        // Keep review/closing controls until payload deletion is complete.
        if (remove && path !== 'review.json') { await unlink(held); await parent.sync(); await progressed(); }
      }
    }
  };
  await visit(root);
  if (!closing && (seen.size !== plan.files.size || dirs.size !== plan.directories.size)) refuse();
}
export async function cleanupCheckedMirror(value, options, input, { guard = () => {} } = {}) {
  // Immutable snapshots BEFORE any await; no caller mutation can retarget IO or
  // swap an independently retained binding/identity into a different result.
  const payload = structuredClone(value), config = structuredClone(options), request = structuredClone(input);
  if (!keys(request, ['expectedIdentity', 'disposition', 'summary']) || !validIdentity(request.expectedIdentity)
    || !['used', 'discarded'].includes(request.disposition) || typeof request.summary !== 'string' || !request.summary.trim() || request.summary.length > 2000) refuse();
  if (!keys(config, ['binding', 'origin', 'previous', 'repo', 'originIdentity', 'runtime', 'mirrorRoot', 'sessionFiles', 'protectedPaths'],
    ['binding', 'origin', 'repo', 'originIdentity', 'runtime', 'mirrorRoot'])) refuse();
  const { binding, origin, previous, repo, originIdentity, runtime, mirrorRoot } = config;
  if (binding?.attempt === null && previous !== undefined) refuse();
  const validated = binding?.attempt === null ? validateCheckedInitialResult(payload, { binding, origin })
    : validateCheckedFirstResult(payload, { binding, origin, previous });
  if (!runtime || !absolute(runtime.flock) || !absolute(mirrorRoot) || !absolute(repo)
    || !keys(originIdentity, ['path', 'device', 'inode', 'repository']) || originIdentity.path !== repo
    || !physical({ device: originIdentity.device, inode: originIdentity.inode })
    || !keys(originIdentity.repository, ['version', 'main', 'mainIdentity', 'common', 'commonIdentity']) || originIdentity.repository.version !== 1
    || !absolute(originIdentity.repository.main) || !absolute(originIdentity.repository.common)
    || join(originIdentity.repository.main, '.git') !== originIdentity.repository.common
    || !physical(originIdentity.repository.mainIdentity) || !physical(originIdentity.repository.commonIdentity)) refuse();
  if (![repo, originIdentity.repository.main].includes(validated.envelope.binding.remoteCheck.repository.controllerPath)) refuse();
  const excluded = [repo, originIdentity.repository.main, originIdentity.repository.common, repo + '.worktrees',
    originIdentity.repository.main + '.worktrees', runtime.state, runtime.remoteSourceRoot].filter(path => path !== undefined);
  const sessionFiles = config.sessionFiles === undefined ? [] : config.sessionFiles, protectedFiles = config.protectedPaths === undefined ? [] : config.protectedPaths;
  if (!Array.isArray(sessionFiles) || !Array.isArray(protectedFiles)) refuse();
  const protectedPaths = [...sessionFiles, ...protectedFiles];
  if (protectedPaths.some(path => !absolute(path))) refuse();
  const mirror = join(mirrorRoot, checkedMirrorName(validated.envelope.binding.task, validated.envelope.fingerprint));
  const checkSessions = async () => {
    for (const path of protectedPaths) if (inside(path, mirror) || inside(await checkedMirrorProtectedPath(path), mirror)) refuse();
  };
  const checkExclusions = async () => {
    for (const path of excluded) {
      if (!absolute(path) || inside(mirrorRoot, path) || inside(path, mirrorRoot)) refuse();
      const actual = await checkedMirrorProtectedPath(path);
      if (inside(mirrorRoot, actual) || inside(actual, mirrorRoot)) refuse();
    }
    await checkSessions();
  };
  await checkExclusions();
  const parent = await openReviewRoot(mirrorRoot);
  try {
    if (!privateDirectory(await parent.stat())) refuse();
    return await withTaskLock({ ...runtime, state: mirrorRoot }, validated.envelope.binding.task, false, async () => {
      const path = `/proc/self/fd/${parent.fd}/${checkedMirrorName(validated.envelope.binding.task, validated.envelope.fingerprint)}`;
      const root = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const st = await root.stat(), expected = { device: request.expectedIdentity.device, inode: request.expectedIdentity.inode };
        if (!privateDirectory(st) || !same(identity(st), expected) || st.dev !== (await parent.stat()).dev) refuse();
        const checkRoot = async (full = false) => {
          const named = await lstat(mirror), parentNamed = await lstat(mirrorRoot), parentHeld = await parent.stat();
          if (!privateDirectory(named) || !privateDirectory(parentNamed) || !privateDirectory(parentHeld) || !same(identity(named), expected)
            || !same(identity(parentNamed), identity(parentHeld)) || await realpath(mirrorRoot) !== mirrorRoot) refuse();
          if (full) {
            await checkExclusions();
            const fresh = await openReviewRoot(mirrorRoot);
            try { if (!same(identity(await fresh.stat()), identity(await parent.stat()))) refuse(); } finally { await fresh.close(); }
          }
        };
        await checkRoot(true);
        const closingFile = await readJSON(root, CLOSING, CLOSING_LIMIT), reviewFile = await readJSON(root, 'review.json', META_LIMIT);
        if (!reviewFile && !closingFile) refuse(); // never adopt a partial import/empty unknown root
        const observedReview = reviewFile?.value ?? closingFile.value.review;
        const review = checkedMirrorMetadata(validated, originIdentity, observedReview?.sourceState, request.expectedIdentity.materialization);
        const reviewBytes = pretty(review);
        if (reviewBytes.length > META_LIMIT || digest(reviewBytes) !== request.expectedIdentity.reviewSha256
          || !same(observedReview, review) || reviewFile && !reviewFile.data.equals(reviewBytes)) refuse();
        let closing = closingFile?.value ?? null;
        const expectedClosing = closingRecord(validated, request, review);
        if (closing && (!same(closing, expectedClosing) || !closingFile.data.equals(bytes(expectedClosing)))) refuse();
        const plan = checkedMirrorDataPlan(validated); plan.files.set('review.json', reviewBytes);
        await walk(root, plan, closing, st.dev); await guard(); await checkRoot(true);
        if (!closing) {
          // Cancellation/epoch callbacks are not a byte-proof. Recheck FULL
          // presence after the last callback before authorizing missing subsets.
          await walk(root, plan, null, st.dev);
          await writeClosing(root, bytes(expectedClosing), st.dev); closing = expectedClosing;
        }
        await walk(root, plan, closing, st.dev); await guard(); await checkRoot(true);
        await walk(root, plan, closing, st.dev, { remove: true, progressed: async () => { await guard(); await checkRoot(); await checkSessions(); } });
        const remainingReview = await readJSON(root, 'review.json', META_LIMIT);
        if (remainingReview) {
          if (!remainingReview.data.equals(reviewBytes)) refuse();
          await verifyCheckedMirrorFile(root, 'review.json', reviewBytes, st.dev);
          await unlink(`/proc/self/fd/${root.fd}/review.json`); await root.sync();
          await guard(); await checkRoot(true);
        }
        await checkRoot(true); await verifyCheckedMirrorFile(root, CLOSING, bytes(closing), st.dev);
        // A callback must not reintroduce even an expected payload path after
        // its deletion. Keep the closing witness if anything except it remains.
        let count = 0;
        const remaining = await opendir(`/proc/self/fd/${root.fd}`, { encoding: 'buffer' });
        for await (const entry of remaining) {
          if (++count !== 1 || new TextDecoder('utf-8', { fatal: true }).decode(entry.name) !== CLOSING) refuse();
        }
        if (count !== 1) refuse();
        // No callback between final marker removal and rmdir. A process/storage
        // failure here remains inspect-only; an absent marker is never adopted.
        await unlink(`/proc/self/fd/${root.fd}/${CLOSING}`); await root.sync();
        if (!same(identity(await lstat(path)), expected)) refuse();
        await rmdir(path); await parent.sync();
        const parentAfter = await lstat(mirrorRoot);
        if (!privateDirectory(parentAfter) || !same(identity(parentAfter), identity(await parent.stat())) || await realpath(mirrorRoot) !== mirrorRoot) refuse();
        return { task: validated.envelope.binding.task, attempt: validated.envelope.binding.attempt, fingerprint: validated.envelope.fingerprint,
          disposition: request.disposition, summary: request.summary, removed: mirror, remoteCleanup: false, archived: false };
      } finally { await root.close(); }
    });
  } finally { await parent.close(); }
}
