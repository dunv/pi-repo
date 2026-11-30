// Real temporary Git/files only. No SSH, network, model, check or deployment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile, symlink, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { executable, sourceFixture } from './source-transfer-fixture.mjs';
import { exportSourceSnapshot, validateSourceSnapshot, gitObjectId, sourceTrees, SOURCE_LIMITS } from '../source-transfer.mjs';
import { digest } from '../core.mjs';

const dataFor = (snapshot, file, baseline = true) => {
  const entry = (baseline ? snapshot.baseline : snapshot.head.files).find(e => e.path === file);
  return entry && Buffer.from(snapshot.blobs.find(b => b.oid === entry.blob).data, 'base64');
};

test('full exact dirty baseline preserves raw binary/modes/new/staged-ignored/deletions without filters or source mutations', () => sourceFixture(async f => {
  const before = await readFile(join(f.repo, '.git', 'index')), head = f.git('rev-parse', 'HEAD');
  const objectsBefore = await readdir(join(f.repo, '.git', 'objects'), { recursive: true });
  const source = await exportSourceSnapshot(f.repo, f.runtime);
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), before); assert.equal(f.git('rev-parse', 'HEAD'), head);
  assert.deepEqual(await readdir(join(f.repo, '.git', 'objects'), { recursive: true }), objectsBefore);
  assert.equal(dataFor(source, 'source.txt').toString(), 'working\r\n');
  assert.equal(dataFor(source, 'source.txt', false).toString(), 'head\n');
  assert.deepEqual(dataFor(source, 'binary'), Buffer.from([0, 255, 5, 0]));
  assert.equal(dataFor(source, 'ignored-tracked').toString(), 'staged ignored new\n');
  assert.equal(dataFor(source, 'new.txt').toString(), 'new\n');
  assert.equal(dataFor(source, 'internal-link').toString(), 'source.txt');
  assert.equal(source.baseline.find(e => e.path === 'nested/file').mode, '100755');
  assert.equal(dataFor(source, 'deleted'), undefined); assert.ok(dataFor(source, 'deleted', false));
  assert.equal(dataFor(source, 'cache/secret'), undefined); assert.equal(dataFor(source, 'old-secret', false), undefined);
  assert.doesNotMatch(JSON.stringify(source), /filter\.trap|post-checkout|old history/);
  await assert.rejects(readFile(f.trap), { code: 'ENOENT' });
  assert.equal(validateSourceSnapshot(source).snapshot.fingerprint, source.fingerprint);
  assert.equal(sourceTrees(source.head.files).tree, source.head.tree);
  const reordered = Object.fromEntries(Object.entries(source).reverse());
  assert.equal(validateSourceSnapshot(reordered).snapshot.fingerprint, source.fingerprint);
}));

test('UTF-8 BOM filenames and link targets stay exact; invalid UTF-8 never aliases another path', () => sourceFixture(async f => {
  await writeFile(join(f.repo, '\uFEFFbom.txt'), 'BOM-named'); await writeFile(join(f.repo, 'bom.txt'), 'ordinary');
  await symlink('\uFEFFbom.txt', join(f.repo, 'bom-link'));
  const source = await exportSourceSnapshot(f.repo, f.runtime);
  assert.equal(dataFor(source, '\uFEFFbom.txt').toString(), 'BOM-named');
  assert.equal(dataFor(source, 'bom.txt').toString(), 'ordinary');
  assert.equal(dataFor(source, 'bom-link').toString(), '\uFEFFbom.txt');
  const invalid = Buffer.concat([Buffer.from(f.repo + '/'), Buffer.from([255])]);
  await writeFile(invalid, 'unsupported filename');
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime));
  await rm(invalid); await symlink(Buffer.from([255]), join(f.repo, 'invalid-link'));
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime));
}));

test('semantic staging changes alter provenance even when final working bytes are unchanged', () => sourceFixture(async f => {
  f.git('config', '--unset', 'filter.trap.clean');
  f.git('add', 'source.txt');
  const second = await exportSourceSnapshot(f.repo, f.runtime);
  assert.deepEqual(second.baseline, f.source.baseline);
  assert.notEqual(second.indexSha256, f.source.indexSha256); assert.notEqual(second.fingerprint, f.source.fingerprint);
}));

test('unsupported source index, control paths, external symlinks, FIFO and symlinked parents fail rather than omit files', async () => {
  for (const mode of ['assume', 'sparse', 'submodule', 'conflict', 'control', 'external', 'fifo', 'parent', 'hardlink', 'embedded']) await sourceFixture(async f => {
    if (mode === 'assume') f.git('update-index', '--assume-unchanged', 'source.txt');
    if (mode === 'sparse') f.git('update-index', '--skip-worktree', 'source.txt');
    if (mode === 'submodule') f.git('update-index', '--add', '--cacheinfo', '160000', f.source.head.oid, 'submodule');
    if (mode === 'conflict') {
      const id = f.source.head.files.find(e => e.path === 'source.txt').blob;
      execFileSync(f.runtime.git, ['-C', f.repo, 'update-index', '--index-info'], { input: `0 ${'0'.repeat(40)}\tsource.txt\n100644 ${id} 1\tsource.txt\n100644 ${id} 2\tsource.txt\n` });
    }
    if (mode === 'control') { await mkdir(join(f.repo, '.pi')); await writeFile(join(f.repo, '.pi', 'settings.json'), '{}'); }
    if (mode === 'external') await symlink(f.trap, join(f.repo, 'external'));
    if (mode === 'fifo') execFileSync(executable('mkfifo'), [join(f.repo, 'fifo')]);
    if (mode === 'parent') { await rm(join(f.repo, 'nested'), { recursive: true }); await symlink(f.dir, join(f.repo, 'nested')); }
    if (mode === 'hardlink') { const { link } = await import('node:fs/promises'); await link(join(f.repo, 'source.txt'), join(f.dir, 'alias')); }
    if (mode === 'embedded') { await mkdir(join(f.repo, 'inner')); f.git('init', '-q', join(f.repo, 'inner')); }
    await assert.rejects(exportSourceSnapshot(f.repo, f.runtime), undefined, mode);
    await assert.rejects(readFile(f.trap), { code: 'ENOENT' });
  });
});

test('manifest validation rejects traversal, duplicate/prefix/control paths, tampered objects and noncanonical encodings', () => sourceFixture(async f => {
  for (const mutate of [
    s => { s.baseline[0].path = '../outside'; }, s => { s.baseline[0].path = '/absolute'; },
    s => { s.baseline[0].path = '.Git/config'; }, s => { s.baseline[0].path = '.agents/skills/SKILL.md'; },
    s => { s.baseline[0].path = 'a\\b'; }, s => { s.baseline[0].path = 'bad\nname'; },
    s => { s.baseline.push(s.baseline[0]); }, s => { s.baseline[1].path = s.baseline[0].path + '/child'; },
    s => { s.blobs[0].data = '!!!!'; }, s => { s.blobs[0].sha256 = '0'.repeat(64); },
    s => { s.blobs[0].size = SOURCE_LIMITS.bytes + 1; }, s => { s.head.size = SOURCE_LIMITS.commit + 1; },
    s => { s.head.oid = '0'.repeat(40); }, s => { s.head.tree = '0'.repeat(40); },
    s => { s.fingerprint = '0'.repeat(64); }, s => { s.extra = true; }, s => { s.blobs.reverse(); },
    s => { s.baseline[0].path = 'a/'.repeat(SOURCE_LIMITS.depth) + 'file'; },
    s => { s.baseline[0].path = 'a'.repeat(SOURCE_LIMITS.path + 1); },
    s => { s.baseline[0].mode = '160000'; }, s => { s.baseline[0].blob = '0'.repeat(40); },
  ]) {
    const source = structuredClone(f.source); mutate(source); assert.throws(() => validateSourceSnapshot(source));
  }
}));

test('expanded materialization budget counts repeated blobs, not just compressed/deduplicated payload bytes', () => sourceFixture(async f => {
  const s = structuredClone(f.source), bytes = Buffer.alloc(1024 * 1024, 42), id = gitObjectId('blob', bytes);
  s.blobs.push({ oid: id, size: bytes.length, sha256: digest(bytes), data: bytes.toString('base64') }); s.blobs.sort((a, b) => a.oid.localeCompare(b.oid));
  for (let i = 0; i < 65; i++) s.baseline.push({ path: `z${String(i).padStart(3, '0')}`, mode: '100644', blob: id });
  const { fingerprint: _f, ...content } = s; s.fingerprint = digest(JSON.stringify(content));
  assert.throws(() => validateSourceSnapshot(s));
}));

test('symlink graph validation rejects cycles and escapes hidden by directory-link plus dot-dot resolution', async () => {
  for (const mode of ['cycle', 'dotdot']) await sourceFixture(async f => {
    if (mode === 'cycle') { await symlink('cycle-b', join(f.repo, 'cycle-a')); await symlink('cycle-a', join(f.repo, 'cycle-b')); }
    else {
      await mkdir(join(f.repo, 'd')); await mkdir(join(f.repo, 'q'));
      await writeFile(join(f.repo, 'q', 'file'), 'q');
      await symlink('../q', join(f.repo, 'd', 'sub')); await symlink('sub/../../outside', join(f.repo, 'd', 'escape'));
    }
    await assert.rejects(exportSourceSnapshot(f.repo, f.runtime));
  });
});

test('mutation during export fails the stability check rather than returning a mixed snapshot', () => sourceFixture(async f => {
  const wrapper = join(f.dir, 'git-wrapper');
  await writeFile(wrapper, `#!${process.execPath}\nconst cp=require('node:child_process'),fs=require('node:fs');const args=process.argv.slice(2);const r=cp.spawnSync(${JSON.stringify(f.runtime.git)},args,{input:fs.readFileSync(0),encoding:null,env:process.env});if(args.includes('commit')&&args.includes('cat-file'))fs.writeFileSync(${JSON.stringify(join(f.repo, 'source.txt'))},'changed during export');process.stdout.write(r.stdout||'');process.exitCode=r.status??1;\n`, { mode: 0o700 });
  await assert.rejects(exportSourceSnapshot(f.repo, { ...f.runtime, git: wrapper }), /Source changed during export/);
}));
