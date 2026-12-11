// Internal bounded, descriptor-based inventory/removal for private remote roots.
// Never follows payload symlinks or removes an entry outside the captured tree.
import { constants } from 'node:fs';
import { open, opendir, lstat, readlink, unlink, rmdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { TextDecoder } from 'node:util';
import { keys } from './host-protocol.mjs';

export const CLEANUP_LIMITS = Object.freeze({ entries: 100000, bytes: 256 * 1024 * 1024, metadata: 64 * 1024 * 1024, depth: 96 });
// Opt-in ONLY for the checked task's scratch root. Other roots, nested lookalike
// paths and legacy consumers keep the unchanged 256 MiB budget.
export const CHECKED_OUTPUT_BYTES = 16 * 1024 * 1024 * 1024;
function accountBytes(budget, size, path, checkedOutput) {
  const output = checkedOutput === true && path.startsWith('build-output/');
  const key = output ? 'outputBytes' : 'bytes', limit = output ? CHECKED_OUTPUT_BYTES : CLEANUP_LIMITS.bytes;
  budget[key] = (budget[key] ?? 0) + size;
  if (!Number.isSafeInteger(budget[key]) || budget[key] > limit) fail();
}
const fail = () => { throw new Error('Remote cleanup tree changed or unsafe; retain remaining data'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const identity = st => ({ device: Number(st.dev), inode: Number(st.ino) });
export const validCleanupIdentity = v => keys(v, ['device', 'inode']) && Number.isSafeInteger(v.device) && v.device >= 0 && Number.isSafeInteger(v.inode) && v.inode > 0;
const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String);
function pathName(path) {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > 4096 || Buffer.from(path).toString('utf8') !== path || /[\\\x00-\x1f\x7f]/.test(path)
    || path.split('/').length > CLEANUP_LIMITS.depth || path.split('/').some(p => !p || p === '.' || p === '..')) fail();
}
export function validateCleanupTree(tree, { checkedOutput = false, budget = { entries: 0, bytes: 0 } } = {}) {
  if (!keys(tree, ['identity', 'entries']) || !validCleanupIdentity(tree.identity) || !Array.isArray(tree.entries) || tree.entries.length > CLEANUP_LIMITS.entries) fail();
  budget.entries += tree.entries.length;
  if (budget.entries > CLEANUP_LIMITS.entries) fail();
  const paths = new Map(); let previous = '';
  for (const e of tree.entries) {
    if (!keys(e, ['path', 'kind', 'device', 'inode', 'mode', 'size', 'sha256']) || !validCleanupIdentity({ device: e.device, inode: e.inode })
      || !['directory', 'file', 'symlink'].includes(e.kind) || !Number.isSafeInteger(e.mode) || e.mode < 0 || e.mode > 0o777
      || !Number.isSafeInteger(e.size) || e.size < 0
      || (e.kind === 'directory' ? e.size !== 0 || e.sha256 !== null : typeof e.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(e.sha256))) fail();
    pathName(e.path); accountBytes(budget, e.size, e.path, checkedOutput);
    if (previous && Buffer.compare(Buffer.from(previous), Buffer.from(e.path)) >= 0) fail();
    const parent = e.path.split('/').slice(0, -1).join('/');
    if (parent && paths.get(parent)?.kind !== 'directory') fail();
    if (e.device !== tree.identity.device) fail();
    paths.set(e.path, e); previous = e.path;
  }
  return paths;
}
function equivalent(a, b) {
  return a && b && a.path === b.path && a.kind === b.kind && a.device === b.device && a.inode === b.inode
    && (a.mode === b.mode || (a.kind === 'directory' && a.mode === (b.mode | 0o700))) && a.size === b.size && a.sha256 === b.sha256;
}
async function names(fd, budget, skip = []) {
  const result = [], iterator = await opendir(`/proc/self/fd/${fd.fd}`, { encoding: 'buffer' });
  for await (const e of iterator) {
    const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(e.name);
    if (skip.includes(name)) continue;
    if (++budget.entries > CLEANUP_LIMITS.entries) fail();
    result.push(name);
  }
  return result.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
async function entry(parent, name, path, device, budget, expected, checkedOutput) {
  pathName(path);
  const location = `/proc/self/fd/${parent.fd}/${name}`, st = await lstat(location, { bigint: true });
  if (st.uid !== BigInt(process.getuid()) || st.dev !== BigInt(device) || st.mode & 0o7000n) fail();
  const kind = st.isDirectory() && !st.isSymbolicLink() ? 'directory' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'symlink' : null;
  if (!kind || (kind !== 'directory' && st.nlink !== 1n)) fail();
  const value = { path, kind, device: Number(st.dev), inode: Number(st.ino), mode: Number(st.mode & 0o777n), size: kind === 'directory' ? 0 : Number(st.size), sha256: null };
  if (!Number.isSafeInteger(value.size) || value.size < 0) fail();
  accountBytes(budget, value.size, path, checkedOutput);
  if (expected && (!expected.has(path) || !equivalent({ ...value, sha256: expected.get(path).sha256 }, expected.get(path)))) fail();
  if (kind === 'file') {
    const fd = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!same(stamp(st), stamp(await fd.stat({ bigint: true })))) fail();
      const hash = createHash('sha256'), buffer = Buffer.alloc(65536); let offset = 0;
      while (offset < value.size) {
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, value.size - offset), offset);
        if (!bytesRead) fail(); hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
      }
      if (!same(stamp(st), stamp(await fd.stat({ bigint: true })))) fail();
      value.sha256 = hash.digest('hex');
    } finally { await fd.close(); }
  } else if (kind === 'symlink') value.sha256 = createHash('sha256').update(await readlink(location, { encoding: 'buffer' })).digest('hex');
  const after = await lstat(location, { bigint: true });
  if (kind === 'directory' ? !same(identity(st), identity(after)) : !same(stamp(st), stamp(after))) fail();
  if (expected && !equivalent(value, expected.get(path))) fail();
  return value;
}
async function rootAt(path, expected, allowMissing) {
  let fd;
  try { fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch (error) { if (allowMissing && error.code === 'ENOENT') return null; throw error; }
  try {
    const st = await fd.stat();
    if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700 || await realpath(path) !== path
      || (expected && !same(identity(st), expected.identity))) fail();
    return fd;
  } catch (error) { await fd.close(); throw error; }
}
export async function captureCleanupTree(path, { skipRoot = [], expected = null, allowMissing = false, budget = { entries: 0, bytes: 0 }, checkedOutput = false } = {}) {
  const expectedPaths = expected ? validateCleanupTree(expected, { checkedOutput }) : null, root = await rootAt(path, expected, allowMissing);
  if (!root) return null;
  try {
    const rootIdentity = identity(await root.stat()), entries = [];
    const walk = async (parent, prefix = '') => {
      for (const name of await names(parent, budget, prefix ? [] : skipRoot)) {
        if (!prefix && skipRoot.includes(name)) continue;
        const item = await entry(parent, name, prefix + name, rootIdentity.device, budget, expectedPaths, checkedOutput); entries.push(item);
        if (item.kind === 'directory') {
          const fd = await open(`/proc/self/fd/${parent.fd}/${name}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try { if (!same(identity(await fd.stat()), { device: item.device, inode: item.inode })) fail(); await walk(fd, item.path + '/'); }
          finally { await fd.close(); }
        }
      }
    };
    await walk(root);
    if (!same(identity(await lstat(path)), rootIdentity)) fail();
    return { identity: rootIdentity, entries: entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))) };
  } finally { await root.close(); }
}
export async function removeCleanupTree(path, tree, { skipRoot = [], keepRoot = false, checkedOutput = false } = {}) {
  const expected = validateCleanupTree(tree, { checkedOutput }), root = await rootAt(path, tree, true);
  if (!root) return;
  try {
    const budget = { entries: 0, bytes: 0 };
    const remove = async (parent, prefix = '') => {
      for (const name of await names(parent, budget, prefix ? [] : skipRoot)) {
        if (!prefix && skipRoot.includes(name)) continue;
        const item = await entry(parent, name, prefix + name, tree.identity.device, budget, expected, checkedOutput);
        const location = `/proc/self/fd/${parent.fd}/${name}`;
        if (item.kind === 'directory') {
          const fd = await open(location, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            if (!same(identity(await fd.stat()), { device: item.device, inode: item.inode })) fail();
            // Restore owner access only on this held original directory; never
            // chmod a file, symlink or an external dependency/cache target.
            if ((item.mode & 0o700) !== 0o700) await fd.chmod(item.mode | 0o700);
            await remove(fd, item.path + '/');
            if (!same(identity(await lstat(location)), { device: item.device, inode: item.inode })) fail();
            await rmdir(location);
          } finally { await fd.close(); }
        } else await unlink(location);
        await parent.sync();
      }
    };
    await remove(root);
    if (!same(identity(await lstat(path)), tree.identity)) fail();
    if (!keepRoot) {
      await rmdir(path);
      const parent = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally { await root.close(); }
}
