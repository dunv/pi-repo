// File-system fixtures only. No production paths, mounts, commands or services.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm, symlink, link, chmod, open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { executable } from './source-transfer-fixture.mjs';
import { verifyCleanSourceHead, exportSourceSnapshot } from '../source-transfer.mjs';
import { captureCleanupTree, removeCleanupTree, validateCleanupTree, CLEANUP_LIMITS, CHECKED_OUTPUT_BYTES } from '../cleanup-tree.mjs';

async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-cleanup-tree-')), root = join(dir, 'root');
  try { await mkdir(root, { mode: 0o700 }); await mkdir(join(root, 'nested')); await writeFile(join(root, 'nested', 'file'), 'original'); await fn({ dir, root }); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test('removes exact remaining entries through descriptors, restores readonly directories only, never follows external links', () => fixture(async f => {
  const external = join(f.dir, 'sdk'); await mkdir(external); await writeFile(join(external, 'keep'), 'shared');
  const externalMode = (await lstat(external)).mode;
  await symlink(external, join(f.root, 'sdk-link')); await chmod(join(f.root, 'nested'), 0o500);
  const plan = await captureCleanupTree(f.root); validateCleanupTree(plan);
  await removeCleanupTree(f.root, plan); await assert.rejects(lstat(f.root), { code: 'ENOENT' });
  assert.equal(await readFile(join(external, 'keep'), 'utf8'), 'shared');
  assert.equal((await lstat(external)).mode, externalMode);
}));

test('changed file bytes/modes, new paths, hardlinks and replaced inodes refuse rather than expanding scope', () => fixture(async f => {
  const file = join(f.root, 'nested', 'file'), plan = await captureCleanupTree(f.root);
  await writeFile(file, 'changed!'); await assert.rejects(captureCleanupTree(f.root, { expected: plan })); await writeFile(file, 'original');
  await chmod(file, 0o755); await assert.rejects(captureCleanupTree(f.root, { expected: plan })); await chmod(file, 0o644);
  await writeFile(join(f.root, 'unrelated'), 'keep'); await assert.rejects(captureCleanupTree(f.root, { expected: plan })); await rm(join(f.root, 'unrelated'));
  const shared = join(f.dir, 'shared'); await link(file, shared); await assert.rejects(captureCleanupTree(f.root)); await rm(shared);
  await rename(file, join(f.dir, 'original-inode')); await writeFile(file, 'original');
  await assert.rejects(removeCleanupTree(f.root, plan)); assert.equal(await readFile(file, 'utf8'), 'original');
}));

test('bounds bytes/count/path metadata before deletion and rejects corrupt inventories and control/invalid UTF-8 filenames', () => fixture(async f => {
  const file = await open(join(f.root, 'huge'), 'wx'); try { await file.truncate(CLEANUP_LIMITS.bytes + 1); } finally { await file.close(); }
  await assert.rejects(captureCleanupTree(f.root)); await rm(join(f.root, 'huge'));
  await assert.rejects(captureCleanupTree(f.root, { budget: { entries: CLEANUP_LIMITS.entries, bytes: 0 } }));
  await writeFile(join(f.root, 'control\nname'), 'no'); await assert.rejects(captureCleanupTree(f.root)); await rm(join(f.root, 'control\nname'));
  const invalid = Buffer.concat([Buffer.from(f.root + '/'), Buffer.from([255])]); await writeFile(invalid, 'no');
  await assert.rejects(captureCleanupTree(f.root)); await rm(invalid);
  const plan = await captureCleanupTree(f.root);
  for (const change of [p => { p.entries[0].path = '../outside'; }, p => { p.entries.push(p.entries[0]); }, p => { p.entries[0].mode = 0o4755; }, p => { p.entries[0].device++; }]) {
    const altered = structuredClone(plan); change(altered); assert.throws(() => validateCleanupTree(altered));
  }
  assert.equal(await readFile(join(f.root, 'nested', 'file'), 'utf8'), 'original');
}));

test('unchanged private HEAD verification does not double-count a large imported original tree or mutate its index', () => fixture(async f => {
  const runtime = { git: executable('git'), home: f.dir, path: process.env.PATH };
  const git = (...args) => execFileSync(runtime.git, ['-C', f.root, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', ...args], { encoding: 'utf8', env: { HOME: f.dir, PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' } });
  git('init', '-q', '--template=', '--object-format=sha1', '.');
  for (let i = 0; i < 5001; i++) await writeFile(join(f.root, `file-${i}`), 'same\n');
  git('add', '--', '.'); git('commit', '-qm', 'large original head');
  const head = git('rev-parse', 'HEAD').trim(), index = await readFile(join(f.root, '.git', 'index'));
  await verifyCleanSourceHead(f.root, runtime, head);
  assert.deepEqual(await readFile(join(f.root, '.git', 'index')), index);
  await assert.rejects(exportSourceSnapshot(f.root, runtime)); // public transport limits are unchanged
  await writeFile(join(f.root, 'file-0'), 'changed'); await assert.rejects(verifyCleanSourceHead(f.root, runtime, head));
}));

test('checked output budget is explicit, scratch-prefix-only and independent of unchanged ordinary/count limits', () => fixture(async f => {
  await mkdir(join(f.root, 'build-output')); await writeFile(join(f.root, 'build-output', 'artifact'), 'small');
  const tree = await captureCleanupTree(f.root, { checkedOutput: true });
  const output = tree.entries.find(entry => entry.path === 'build-output/artifact');
  output.size = CHECKED_OUTPUT_BYTES;
  validateCleanupTree(tree, { checkedOutput: true });
  assert.throws(() => validateCleanupTree(tree)); // legacy path unchanged
  output.size++;
  assert.throws(() => validateCleanupTree(tree, { checkedOutput: true }));
  output.size = CLEANUP_LIMITS.bytes + 1; output.path = 'build-output-lookalike';
  tree.entries = tree.entries.filter(entry => entry.kind !== 'directory' || entry.path !== 'build-output');
  tree.entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  assert.throws(() => validateCleanupTree(tree, { checkedOutput: true }));
  const original = await captureCleanupTree(f.root, { checkedOutput: true });
  assert.throws(() => validateCleanupTree(original, { checkedOutput: true, budget: { entries: CLEANUP_LIMITS.entries, bytes: 0 } }));
  const shared = { entries: 0, bytes: CLEANUP_LIMITS.bytes };
  assert.throws(() => validateCleanupTree(original, { checkedOutput: true, budget: shared })); // nested/file still ordinary
  // Real bounded streaming capture/removal above the legacy ceiling, without
  // allocating GiBs of memory or changing public source/result limits.
  const file = await open(join(f.root, 'build-output', 'artifact'), 'r+');
  try { await file.truncate(CLEANUP_LIMITS.bytes + 1); } finally { await file.close(); }
  await assert.rejects(captureCleanupTree(f.root));
  const large = await captureCleanupTree(f.root, { checkedOutput: true });
  await captureCleanupTree(f.root, { checkedOutput: true, expected: large });
  await assert.rejects(removeCleanupTree(f.root, large));
  await removeCleanupTree(f.root, large, { checkedOutput: true });
  await assert.rejects(lstat(f.root), { code: 'ENOENT' });
}));

test('missing subsets and owner-restored original directories support explicit continuation; root identity never migrates', () => fixture(async f => {
  await chmod(join(f.root, 'nested'), 0o500);
  const plan = await captureCleanupTree(f.root);
  await chmod(join(f.root, 'nested'), 0o700); await rm(join(f.root, 'nested', 'file'));
  await captureCleanupTree(f.root, { expected: plan }); await removeCleanupTree(f.root, plan);
  assert.equal(await captureCleanupTree(f.root, { expected: plan, allowMissing: true }), null);
  await mkdir(f.root, { mode: 0o700 }); // no implied permission to use a new root
  await writeFile(join(f.root, 'new-data'), 'keep');
  await assert.rejects(removeCleanupTree(f.root, plan));
  assert.equal(await readFile(join(f.root, 'new-data'), 'utf8'), 'keep');
}));
