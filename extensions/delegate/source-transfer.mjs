// Source-only transport primitives. No SSH, extraction, checkout, hooks or filters.
import { constants } from 'node:fs';
import { open, lstat, readlink, realpath, opendir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { TextDecoder } from 'node:util';
import { digest } from './core.mjs';
import { keys } from './host-protocol.mjs';
import { inertSourcePolicy, allowsInertAgentFile } from './inert-source-policy.mjs';

export const SOURCE_LIMITS = Object.freeze({ entries: 10000, bytes: 64 * 1024 * 1024,
  envelope: 96 * 1024 * 1024, path: 1024, depth: 64, commit: 1024 * 1024, metadata: 16 * 1024 * 1024 });
const oid = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const modes = ['100644', '100755', '120000'];
const protectedParts = new Set(['.git', '.pi', '.agents', '.claude', '.gitmodules']);
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
export const gitObjectId = (type, bytes) => createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
function fail() { throw new Error('Invalid, unsupported or oversized source snapshot; no import or fallback'); }
function sourceOptions(options = {}) {
  if (!keys(options, ['sourcePolicy'], [])) fail();
  return options.sourcePolicy === undefined ? {} : { sourcePolicy: inertSourcePolicy(options.sourcePolicy) };
}
export function sourcePath(path, options = {}) {
  if (!keys(options, ['sourcePolicy', 'mode', 'directory'], []) || options.directory !== undefined && typeof options.directory !== 'boolean'
    || options.mode !== undefined && !modes.includes(options.mode) || options.directory && options.mode !== undefined) fail();
  const policy = options.sourcePolicy === undefined ? null : inertSourcePolicy(options.sourcePolicy);
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > SOURCE_LIMITS.path
    || Buffer.from(path).toString('utf8') !== path || /[\\\x00-\x1f\x7f]/.test(path) || path.split('/').length > SOURCE_LIMITS.depth) fail();
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || protectedParts.has(p.toLowerCase()) && p.toLowerCase() !== '.agents')) fail();
  if (parts.some(p => p.toLowerCase() === '.agents')) {
    if (!policy || (options.directory ? !policy.inertAgentFiles.some(file => file.startsWith(path + '/'))
      : !allowsInertAgentFile(path, options.mode, policy))) fail();
  }
  return path;
}
// Explicit, scrubbed Git calls. Commands below never use checkout/add/filters,
// templates, network, credential helpers, source hooks or copied Git configuration.
export function transportGit(runtime, cwd, args, input, maxBuffer = SOURCE_LIMITS.metadata, allowExitOne = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(runtime.git, ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.untrackedCache=false', ...args], { cwd, encoding: 'buffer', maxBuffer,
      env: { HOME: runtime.home, PATH: runtime.path, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1' } }, (error, stdout) => {
      if (error && !(allowExitOne && error.code === 1)) reject(new Error('Source Git operation unavailable; retain evidence, no automatic retry'));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}
const sorted = entries => [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
export function sourceTrees(entries, options = {}) {
  options = sourceOptions(options);
  const root = new Map(), objects = new Map(); let nodes = 0;
  for (const entry of entries) {
    sourcePath(entry.path, { ...options, mode: entry.mode });
    if (!modes.includes(entry.mode) || !oid(entry.blob)) fail();
    const parts = entry.path.split('/'); let dir = root;
    for (const part of parts.slice(0, -1)) {
      if (!dir.has(part)) { if (++nodes > SOURCE_LIMITS.entries) fail(); dir.set(part, new Map()); }
      dir = dir.get(part); if (!(dir instanceof Map)) fail();
    }
    if (dir.has(parts.at(-1)) || ++nodes > SOURCE_LIMITS.entries) fail();
    dir.set(parts.at(-1), entry);
  }
  const build = dir => {
    const items = [...dir].map(([name, value]) => value instanceof Map
      ? { name, mode: '40000', id: build(value), sort: name + '/' }
      : { name, mode: value.mode, id: value.blob, sort: name });
    items.sort((a, b) => Buffer.compare(Buffer.from(a.sort), Buffer.from(b.sort)));
    const bytes = Buffer.concat(items.map(e => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.id, 'hex')])));
    const id = gitObjectId('tree', bytes); objects.set(id, bytes); return id;
  };
  return { tree: build(root), objects };
}
function base64(text, size) {
  if (typeof text !== 'string' || text.length !== 4 * Math.ceil(size / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) fail();
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== size || bytes.toString('base64') !== text) fail();
  return bytes;
}
function entries(value, options) {
  if (!Array.isArray(value) || value.length > SOURCE_LIMITS.entries) fail();
  for (const e of value) if (!keys(e, ['path', 'mode', 'blob']) || !modes.includes(e.mode) || !oid(e.blob)) fail();
  const canonical = sorted(value);
  if (canonical.some((e, i) => e !== value[i])) fail();
  sourceTrees(value, options); // Duplicate paths and file/directory prefix collisions.
}
function symlinks(files, blobs) {
  const targets = new Map(), entries = new Map(files.map(f => [f.path, f]));
  for (const file of files) if (file.mode === '120000') {
    const bytes = blobs.get(file.blob);
    if (!bytes || !bytes.length || bytes.length > 4096) fail();
    const target = utf8(bytes);
    if (target.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(target)) fail();
    sourcePath(posix.normalize(posix.join(posix.dirname(file.path), target)));
    if (target.split('/').some(p => protectedParts.has(p.toLowerCase()))) fail();
    targets.set(file.path, target);
  }
  // Resolve components in filesystem order, NOT lexical-normalization order:
  // an internal directory symlink followed by '..' can otherwise escape root.
  for (const path of targets.keys()) {
    const pending = path.split('/'), stack = []; let hops = 0;
    while (pending.length) {
      const part = pending.shift();
      if (!part || part === '.') continue;
      if (part === '..') { if (!stack.length) fail(); stack.pop(); continue; }
      if (protectedParts.has(part.toLowerCase())) fail();
      stack.push(part); const current = stack.join('/');
      if (targets.has(current)) {
        if (++hops > 40) fail();
        stack.pop(); pending.unshift(...targets.get(current).split('/'));
      } else if (entries.has(current) && pending.length) fail();
    }
    if (!stack.length) fail();
  }
}
export function validateSourceSnapshot(value, options = {}) {
  options = sourceOptions(options);
  const nonempty = Boolean(options.sourcePolicy?.inertAgentFiles.length), version = nonempty ? 2 : 1;
  if (!keys(value, ['version', ...(nonempty ? ['sourcePolicy'] : []), 'objectFormat', 'head', 'baseline', 'blobs', 'indexSha256', 'fingerprint'])
    || value.version !== version || value.objectFormat !== 'sha1' || !hash(value.indexSha256) || !hash(value.fingerprint)
    || !keys(value.head, ['oid', 'tree', 'size', 'data', 'files']) || !oid(value.head.oid) || !oid(value.head.tree)
    || !Number.isSafeInteger(value.head.size) || value.head.size < 1 || value.head.size > SOURCE_LIMITS.commit) fail();
  if (nonempty && JSON.stringify(inertSourcePolicy(value.sourcePolicy)) !== JSON.stringify(options.sourcePolicy)) fail();
  entries(value.head.files, options); entries(value.baseline, options);
  if (value.head.files.length + value.baseline.length > SOURCE_LIMITS.entries
    || !Array.isArray(value.blobs) || value.blobs.length > SOURCE_LIMITS.entries) fail();
  let bytes = value.head.size;
  const blobs = new Map(); let previous = '';
  for (const b of value.blobs) {
    if (!keys(b, ['oid', 'size', 'sha256', 'data']) || !oid(b.oid) || b.oid <= previous || !hash(b.sha256)
      || !Number.isSafeInteger(b.size) || b.size < 0 || (bytes += b.size) > SOURCE_LIMITS.bytes) fail();
    const data = base64(b.data, b.size);
    if (gitObjectId('blob', data) !== b.oid || digest(data) !== b.sha256) fail();
    blobs.set(b.oid, data); previous = b.oid;
  }
  const referenced = new Set([...value.head.files, ...value.baseline].map(e => e.blob));
  if (referenced.size !== blobs.size || [...referenced].some(id => !blobs.has(id))) fail();
  const commit = base64(value.head.data, value.head.size);
  if (gitObjectId('commit', commit) !== value.head.oid || !commit.subarray(0, 46).equals(Buffer.from(`tree ${value.head.tree}\n`))
    || sourceTrees(value.head.files, options).tree !== value.head.tree) fail();
  symlinks(value.head.files, blobs); symlinks(value.baseline, blobs);
  const expandedBytes = value.head.size + [...value.head.files, ...value.baseline].reduce((n, e) => n + blobs.get(e.blob).length, 0);
  if (expandedBytes > SOURCE_LIMITS.bytes) fail();
  const { fingerprint } = value;
  // Strict canonical property order makes this a portable byte-level seal.
  const canonical = { version: value.version, ...(nonempty ? { sourcePolicy: options.sourcePolicy } : {}), objectFormat: value.objectFormat,
    head: { oid: value.head.oid, tree: value.head.tree, size: value.head.size, data: value.head.data, files: value.head.files.map(e => ({ path: e.path, mode: e.mode, blob: e.blob })) },
    baseline: value.baseline.map(e => ({ path: e.path, mode: e.mode, blob: e.blob })),
    blobs: value.blobs.map(b => ({ oid: b.oid, size: b.size, sha256: b.sha256, data: b.data })), indexSha256: value.indexSha256 };
  // Incoming object key order is irrelevant; canonical field/array order is fixed.
  const text = JSON.stringify(canonical);
  if (Buffer.byteLength(text) + 82 > SOURCE_LIMITS.envelope || fingerprint !== digest(text)) fail();
  return { snapshot: { ...canonical, fingerprint }, blobs, commit, baselineTree: sourceTrees(value.baseline, options).tree, bytes,
    envelopeBytes: Buffer.byteLength(JSON.stringify({ ...canonical, fingerprint })) };
}
const stamp = st => [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].map(String);
async function readWorking(root, path, options) {
  // Private preliminary grammar check permits a missing regular leaf. Actual
  // type/mode is checked AGAIN before reading; public mode-less approval refuses.
  sourcePath(path, { ...options, mode: '100644' });
  const parts = path.split('/'), handles = []; let parent = root;
  try {
    for (const part of parts.slice(0, -1)) {
      parent = await open(`/proc/self/fd/${parent.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(parent);
    }
    const leaf = `/proc/self/fd/${parent.fd}/${parts.at(-1)}`, before = await lstat(leaf, { bigint: true });
    if (before.uid !== BigInt(process.getuid()) || before.mode & 0o7000n || before.size > BigInt(SOURCE_LIMITS.bytes)) fail();
    let data, mode;
    if (before.isSymbolicLink()) {
      sourcePath(path, { ...options, mode: '120000' });
      data = await readlink(leaf, { encoding: 'buffer' }); mode = '120000';
    } else {
      if (!before.isFile() || before.nlink !== 1n) fail();
      sourcePath(path, { ...options, mode: before.mode & 0o111n ? '100755' : '100644' });
      const fd = await open(leaf, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (JSON.stringify(stamp(await fd.stat({ bigint: true }))) !== JSON.stringify(stamp(before))) fail();
        const buffer = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== Number(before.size) || JSON.stringify(stamp(await fd.stat({ bigint: true }))) !== JSON.stringify(stamp(before))) fail();
        data = buffer.subarray(0, bytesRead); mode = before.mode & 0o111n ? '100755' : '100644';
      } finally { await fd.close(); }
    }
    if (JSON.stringify(stamp(await lstat(leaf, { bigint: true }))) !== JSON.stringify(stamp(before))) fail();
    return { data, mode, stamp: stamp(before) };
  } catch (error) {
    // Only a missing leaf is a deletion; symlink parents and non-directory
    // parents must not turn unsupported source into a silently missing file.
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { for (const fd of handles.reverse()) await fd.close(); }
}
async function discoverFiles(repo, runtime, root, tracked, options) {
  const prefixes = new Set();
  for (const name of tracked) { const parts = name.split('/'); while (parts.length) { prefixes.add(parts.join('/')); parts.pop(); } }
  const files = new Set(tracked); let visited = 0;
  const walk = async (fd, prefix = '') => {
    const children = [], iterator = await opendir(`/proc/self/fd/${fd.fd}`, { encoding: 'buffer' });
    for await (const entry of iterator) {
      if (++visited > 2 * SOURCE_LIMITS.entries) fail();
      children.push(entry.name);
    }
    const paths = children.map(utf8).filter(name => !(prefix === '' && name === '.git')).map(name => prefix + name);
    for (const path of paths) if (path.split('/').at(-1).toLowerCase() === '.git') fail();
    // Git's untracked listing omits FIFOs/sockets. Walk nonignored directories
    // ourselves, pruning ignored caches unless they contain tracked entries.
    const ignored = paths.length ? new Set(utf8(await transportGit(runtime, repo,
      ['check-ignore', '--no-index', '-z', '--stdin'], paths.join('\0') + '\0', SOURCE_LIMITS.metadata, true)).split('\0').filter(Boolean)) : new Set();
    for (const path of paths) {
      if (ignored.has(path) && !prefixes.has(path)) continue;
      const leaf = `/proc/self/fd/${fd.fd}/${path.slice(prefix.length)}`, st = await lstat(leaf);
      const directory = st.isDirectory() && !st.isSymbolicLink();
      if (!directory && !st.isFile() && !st.isSymbolicLink()) fail();
      sourcePath(path, { ...options, ...(directory ? { directory: true } : { mode: st.isSymbolicLink() ? '120000' : st.mode & 0o111 ? '100755' : '100644' }) });
      if (directory) {
        const child = await open(leaf, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await walk(child, path + '/'); } finally { await child.close(); }
      } else {
        if (!st.isFile() && !st.isSymbolicLink()) fail();
        files.add(path);
      }
    }
  };
  await walk(root);
  return files;
}
async function view(repo, runtime, root, options) {
  const head = utf8(await transportGit(runtime, repo, ['rev-parse', '--verify', 'HEAD'])).trim();
  if (!oid(head) || utf8(await transportGit(runtime, repo, ['rev-parse', '--show-object-format'])).trim() !== 'sha1') fail();
  const index = await transportGit(runtime, repo, ['ls-files', '--stage', '-v', '-z']);
  const names = new Set();
  for (const row of utf8(index).split('\0').filter(Boolean)) {
    const match = /^H (100644|100755|120000) ([a-f0-9]{40}) 0\t(.+)$/.exec(row);
    if (!match) fail(); names.add(sourcePath(match[3], { ...options, mode: match[1] }));
  }
  const all = await discoverFiles(repo, runtime, root, names, options);
  const untracked = Buffer.from([...all].filter(name => !names.has(name)).sort().join('\0'));
  for (const name of all) names.add(name);
  if (names.size > SOURCE_LIMITS.entries) fail();
  const baseline = [], blobs = new Map(), stamps = []; let size = 0;
  for (const name of [...names].sort()) {
    const file = await readWorking(root, name, options);
    if (!file) { stamps.push([name, 'missing']); continue; }
    if ((size += file.data.length) > SOURCE_LIMITS.bytes) fail();
    const id = gitObjectId('blob', file.data);
    baseline.push({ path: name, mode: file.mode, blob: id }); blobs.set(id, file.data); stamps.push([name, file.stamp]);
  }
  return { head, index, untracked, baseline: sorted(baseline), blobs, stamps };
}
async function headFiles(runtime, repo, head, blobs, options) {
  const text = utf8(await transportGit(runtime, repo, ['ls-tree', '-r', '-z', '--full-tree', head]));
  const files = text.split('\0').filter(Boolean).map(row => {
    const m = /^(100644|100755|120000) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
    if (!m) fail(); return { path: sourcePath(m[3], { ...options, mode: m[1] }), mode: m[1], blob: m[2] };
  });
  if (files.length > SOURCE_LIMITS.entries) fail();
  const missing = [...new Set(files.map(f => f.blob))].filter(id => !blobs.has(id));
  if (missing.length) {
    const input = missing.join('\n') + '\n';
    const sizes = utf8(await transportGit(runtime, repo, ['cat-file', '--batch-check'], input)).trimEnd().split('\n');
    let total = [...blobs.values()].reduce((n, data) => n + data.length, 0);
    if (sizes.length !== missing.length) fail();
    for (let i = 0; i < sizes.length; i++) {
      const m = /^([a-f0-9]{40}) blob (\d+)$/.exec(sizes[i]);
      if (!m || m[1] !== missing[i] || !Number.isSafeInteger(Number(m[2])) || (total += Number(m[2])) > SOURCE_LIMITS.bytes) fail();
    }
    const data = await transportGit(runtime, repo, ['cat-file', '--batch'], input, SOURCE_LIMITS.bytes + SOURCE_LIMITS.metadata);
    let offset = 0;
    for (const id of missing) {
      const end = data.indexOf(10, offset); if (end < 0 || end - offset > 100) fail();
      const m = /^([a-f0-9]{40}) blob (\d+)$/.exec(data.subarray(offset, end).toString('ascii'));
      if (!m || m[1] !== id) fail();
      const size = Number(m[2]), start = end + 1;
      if (!Number.isSafeInteger(size) || size < 0 || start + size >= data.length || data[start + size] !== 10) fail();
      const bytes = data.subarray(start, start + size); if (gitObjectId('blob', bytes) !== id) fail();
      blobs.set(id, bytes); offset = start + size + 1;
    }
    if (offset !== data.length) fail();
  }
  return sorted(files);
}
// Verify only the final materialized baseline. Re-exporting a prepared worktree
// would count its baseline twice as HEAD+working tree and reject valid payloads
// whose original HEAD was smaller (or had fewer files).
export async function verifySourceBaseline(repo, runtime, source, head, options = {}) {
  options = sourceOptions(options);
  if (await realpath(repo) !== repo) fail();
  const root = await open(repo, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const initial = await root.stat({ bigint: true }), first = await view(repo, runtime, root, options), second = await view(repo, runtime, root, options);
    const after = await lstat(repo, { bigint: true });
    if (initial.uid !== BigInt(process.getuid()) || initial.ino !== after.ino || initial.dev !== after.dev || await realpath(repo) !== repo
      || first.head !== head || second.head !== head || !first.index.equals(second.index) || !first.untracked.equals(second.untracked)
      || JSON.stringify(first.stamps) !== JSON.stringify(second.stamps)
      || JSON.stringify(first.baseline) !== JSON.stringify(source.snapshot.baseline)
      || JSON.stringify(second.baseline) !== JSON.stringify(source.snapshot.baseline)
      || [...first.blobs].some(([id, data]) => !data.equals(source.blobs.get(id)))
      || [...second.blobs].some(([id, data]) => !data.equals(source.blobs.get(id)))) throw new Error('Imported source changed during preparation');
  } finally { await root.close(); }
}
// Verify an unchanged private original-HEAD checkout without serializing HEAD
// twice as a transport snapshot (which would reject valid large imported heads).
export async function verifyCleanSourceHead(repo, runtime, head, options = {}) {
  options = sourceOptions(options);
  if (!oid(head) || await realpath(repo) !== repo
    || utf8(await transportGit(runtime, repo, ['rev-parse', '--show-toplevel'])).trim() !== repo) fail();
  const root = await open(repo, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const initial = await root.stat({ bigint: true }), first = await view(repo, runtime, root, options);
    const commit = await transportGit(runtime, repo, ['cat-file', 'commit', head], undefined, SOURCE_LIMITS.commit);
    const tree = sourceTrees(first.baseline, options).tree;
    const indexFiles = utf8(first.index).split('\0').filter(Boolean).map(row => {
      const m = /^H (100644|100755|120000) ([a-f0-9]{40}) 0\t(.+)$/.exec(row);
      if (!m) fail(); return { path: m[3], mode: m[1], blob: m[2] };
    });
    const second = await view(repo, runtime, root, options), after = await lstat(repo, { bigint: true });
    if (initial.uid !== BigInt(process.getuid()) || initial.ino !== after.ino || initial.dev !== after.dev || await realpath(repo) !== repo
      || first.head !== head || second.head !== head || gitObjectId('commit', commit) !== head
      || !commit.subarray(0, 46).equals(Buffer.from(`tree ${tree}\n`)) || sourceTrees(indexFiles, options).tree !== tree
      || commit.length + first.baseline.reduce((n, e) => n + first.blobs.get(e.blob).length, 0) > SOURCE_LIMITS.bytes
      || !first.index.equals(second.index) || !first.untracked.equals(second.untracked)
      || JSON.stringify(first.stamps) !== JSON.stringify(second.stamps) || JSON.stringify(first.baseline) !== JSON.stringify(second.baseline)) fail();
  } finally { await root.close(); }
}
export async function exportSourceSnapshot(repo, runtime, options = {}) {
  options = sourceOptions(options);
  const nonempty = Boolean(options.sourcePolicy?.inertAgentFiles.length);
  if (await realpath(repo) !== repo || utf8(await transportGit(runtime, repo, ['rev-parse', '--show-toplevel'])).trim() !== repo) fail();
  const root = await open(repo, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const initial = await root.stat({ bigint: true });
    if (initial.uid !== BigInt(process.getuid())) fail();
    const first = await view(repo, runtime, root, options), blobs = new Map(first.blobs);
    const files = await headFiles(runtime, repo, first.head, blobs, options);
    const commit = await transportGit(runtime, repo, ['cat-file', 'commit', first.head], undefined, SOURCE_LIMITS.commit);
    const tree = sourceTrees(files, options).tree;
    const second = await view(repo, runtime, root, options);
    if (first.head !== second.head || !first.index.equals(second.index) || !first.untracked.equals(second.untracked)
      || JSON.stringify(first.stamps) !== JSON.stringify(second.stamps) || JSON.stringify(first.baseline) !== JSON.stringify(second.baseline)
      || initial.dev !== (await lstat(repo, { bigint: true })).dev || initial.ino !== (await lstat(repo, { bigint: true })).ino
      || await realpath(repo) !== repo) throw new Error('Source changed during export; no snapshot or automatic retry');
    const snapshot = { version: nonempty ? 2 : 1, ...(nonempty ? { sourcePolicy: options.sourcePolicy } : {}), objectFormat: 'sha1', head: { oid: first.head, tree, size: commit.length, data: commit.toString('base64'), files },
      baseline: first.baseline, blobs: [...blobs].sort(([a], [b]) => a.localeCompare(b)).map(([id, data]) => ({ oid: id, size: data.length, sha256: digest(data), data: data.toString('base64') })),
      indexSha256: digest(first.index) };
    snapshot.fingerprint = digest(JSON.stringify(snapshot));
    return validateSourceSnapshot(snapshot, options).snapshot;
  } finally { await root.close(); }
}
