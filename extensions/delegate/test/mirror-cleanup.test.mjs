// Temporary inert mirrors only; cleanup never contacts SSH, Pueue or a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm, symlink, link, chmod, lstat, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resultFixture } from './result-transfer-fixture.mjs';
import { importRemoteResult } from '../result-transfer.mjs';
import { cleanupReviewMirror } from '../mirror-cleanup.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { withTaskLock } from '../lock.mjs';

async function fixture(fn) {
  return resultFixture(async f => {
    const result = await f.collect(), review = await importRemoteResult(result, f.options);
    const input = { expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Reviewed fixture data; needed evidence retained.' };
    await fn({ ...f, result, review, input, cleanup: (request = input, options = f.options, hooks) => cleanupReviewMirror(result, options, request, hooks) });
  });
}

test('removes only the exact reviewed mirror, never remote scratch, original source, sibling mirrors or external files', () => fixture(async f => {
  await writeFile(join(f.task.worktree, 'later-result'), 'separate result');
  const later = await f.collect(), other = await importRemoteResult(later, f.options);
  const originalIndex = await readFile(join(f.repo, '.git', 'index'));
  const removed = await f.cleanup();
  assert.equal(removed.remoteCleanup, false); assert.equal(removed.archived, false); assert.equal(removed.removed, f.review.mirror);
  await assert.rejects(lstat(f.review.mirror), { code: 'ENOENT' });
  assert.ok((await lstat(other.mirror)).isDirectory());
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'working\r\n');
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), originalIndex);
  assert.equal((await loadWorkspace(f.runtime, f.task.id)).nonce, f.task.nonce);
  assert.ok((await readdir(join(f.mirrorRoot, '.locks'))).includes(f.task.id));
  await assert.rejects(f.cleanup(), { code: 'ENOENT' }); // no fabricated success
}));

test('rejects stale/replaced identities, malformed requests and wrong result bindings before deletion', () => fixture(async f => {
  for (const change of [i => { i.expectedIdentity.inode = 1; }, i => { i.expectedIdentity.materialization = '00000000-0000-0000-0000-000000000000'; }, i => { i.disposition = 'done'; }, i => { i.summary = ''; }, i => { i.extra = true; }]) {
    const input = structuredClone(f.input); change(input); await assert.rejects(f.cleanup(input));
  }
  await assert.rejects(f.cleanup(f.input, { ...f.options, binding: { ...f.binding, nonce: '00000000-0000-0000-0000-000000000000' } }));
  assert.ok((await lstat(f.review.mirror)).isDirectory());
  await assert.rejects(lstat(join(f.review.mirror, 'mirror-cleanup.json')), { code: 'ENOENT' });
}));

test('missing, new, modified and nonprivate files block initial cleanup; no closing marker grants omission', () => fixture(async f => {
  const source = join(f.review.mirror, 'current', 'source.txt'), original = await readFile(source);
  await rm(source); await assert.rejects(f.cleanup()); await writeFile(source, original, { mode: 0o600 });
  await writeFile(source, 'changed'); await assert.rejects(f.cleanup()); await writeFile(source, original);
  await chmod(source, 0o755); await assert.rejects(f.cleanup()); await chmod(source, 0o600);
  await writeFile(join(f.review.mirror, 'unrelated'), 'preserve'); await assert.rejects(f.cleanup());
  assert.equal(await readFile(join(f.review.mirror, 'unrelated'), 'utf8'), 'preserve');
  await assert.rejects(lstat(join(f.review.mirror, 'mirror-cleanup.json')), { code: 'ENOENT' });
}));

test('symlinks, hardlinks, special entries and forged review metadata refuse without following shared targets', () => fixture(async f => {
  const source = join(f.review.mirror, 'current', 'source.txt'), original = await readFile(source), target = join(f.dir, 'shared');
  await writeFile(target, original, { mode: 0o600 }); await rm(source); await symlink(target, source);
  await assert.rejects(f.cleanup()); assert.deepEqual(await readFile(target), original); await rm(source);
  await link(target, source); await assert.rejects(f.cleanup()); await rm(source); await writeFile(source, original, { mode: 0o600 });
  execFileSync('mkfifo', [join(f.review.mirror, 'special')]); await assert.rejects(f.cleanup()); await rm(join(f.review.mirror, 'special'));
  const reviewPath = join(f.review.mirror, 'review.json'), review = JSON.parse(await readFile(reviewPath, 'utf8'));
  review.accepted = true; await writeFile(reviewPath, JSON.stringify(review, null, 2) + '\n');
  await assert.rejects(f.cleanup()); assert.deepEqual(await readFile(target), original);
}));

test('a closing plan supports explicit completion of missing expected files, including deleted review metadata', () => fixture(async f => {
  let guards = 0;
  await assert.rejects(f.cleanup(f.input, f.options, { guard: () => { if (++guards === 2) throw new Error('fixture disconnect'); } }), /disconnect/);
  const marker = join(f.review.mirror, 'mirror-cleanup.json'); assert.ok((await lstat(marker)).isFile());
  await rm(join(f.review.mirror, 'current', 'source.txt')); await rm(join(f.review.mirror, 'review.json'));
  await writeFile(join(f.repo, 'source.txt'), 'integrated/changed locally\n');
  const result = await f.cleanup({ ...f.input, disposition: 'used', summary: 'Explicitly finish this interrupted local mirror cleanup.' });
  assert.equal(result.disposition, 'used'); await assert.rejects(lstat(f.review.mirror), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'integrated/changed locally\n');
}));

test('closing plans never allow new/changed bytes or malformed records, and unknown files remain preserved', () => fixture(async f => {
  let calls = 0;
  await assert.rejects(f.cleanup(f.input, f.options, { guard: () => { if (++calls === 2) throw new Error('interrupted'); } }));
  const marker = join(f.review.mirror, 'mirror-cleanup.json'), original = await readFile(marker);
  for (const value of ['null', 'false', '[]', '{}']) {
    await writeFile(marker, value); await assert.rejects(f.cleanup());
  }
  await writeFile(marker, original);
  await writeFile(join(f.review.mirror, 'unknown'), 'do not delete'); await assert.rejects(f.cleanup());
  assert.equal(await readFile(join(f.review.mirror, 'unknown'), 'utf8'), 'do not delete');
  await rm(join(f.review.mirror, 'unknown')); await f.cleanup();
}));

test('shared mirror locks exclude imports and concurrent cleanup; source changes at the destructive gate refuse', () => fixture(async f => {
  await withTaskLock({ ...f.options.runtime, state: f.mirrorRoot }, f.task.id, true, async () => {
    await assert.rejects(f.cleanup(), /busy/);
    await assert.rejects(importRemoteResult(f.result, f.options), /busy/);
  });
  let guards = 0;
  const source = join(f.review.mirror, 'current', 'source.txt');
  await assert.rejects(f.cleanup(f.input, f.options, { guard: () => {
    if (++guards === 2) execFileSync('sh', ['-c', 'printf changed > "$1"', 'fixture', source]);
  } }));
  assert.equal(await readFile(source, 'utf8'), 'changed');
  assert.ok((await lstat(join(f.review.mirror, 'mirror-cleanup.json'))).isFile());
}));

test('protected session paths/aliases and substituted mirror roots cannot be deleted', () => fixture(async f => {
  const file = join(f.review.mirror, 'current', 'source.txt'), alias = join(f.dir, 'session-alias'); await symlink(file, alias);
  await assert.rejects(f.cleanup(f.input, { ...f.options, sessionFiles: [file] }));
  await assert.rejects(f.cleanup(f.input, { ...f.options, sessionFiles: [alias] }));
  await assert.rejects(f.cleanup(f.input, { ...f.options, mirrorRoot: f.repo }));
  const rootAlias = join(f.dir, 'mirror-alias'); await symlink(f.mirrorRoot, rootAlias);
  await assert.rejects(f.cleanup(f.input, { ...f.options, mirrorRoot: rootAlias }));
  assert.ok((await lstat(f.review.mirror)).isDirectory());
}));

test('absent/incomplete mirrors are not completion and cannot enter ordinary cleanup without validated review metadata', () => fixture(async f => {
  await rm(join(f.review.mirror, 'review.json')); await assert.rejects(f.cleanup());
  assert.ok((await lstat(join(f.review.mirror, 'current'))).isDirectory());
  // Even identical bytes at a new root require the fresh import's local identity.
  await rename(f.review.mirror, join(f.dir, 'parked-original-mirror'));
  const replacement = await importRemoteResult(f.result, f.options);
  assert.notDeepEqual(replacement.mirrorIdentity, f.review.mirrorIdentity);
  await assert.rejects(f.cleanup());
  await assert.rejects(f.cleanup({ ...f.input, expectedIdentity: { ...replacement.mirrorIdentity, materialization: f.review.mirrorIdentity.materialization } }));
  await cleanupReviewMirror(f.result, f.options, { ...f.input, expectedIdentity: replacement.mirrorIdentity });
}));
