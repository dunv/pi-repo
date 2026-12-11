// Bounded copy/seal IO only; this deliberately is NOT an approved envelope.
// Real FIRST admission additionally validates the entire independent task binding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, chmod, link, unlink, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CHECKED_PREDECESSOR, checkedPredecessorSeal, validateCheckedPredecessorSeal, readCheckedPredecessor, writeCheckedPredecessor } from '../checked-predecessor.mjs';
import { CHECKED_RESULT_LIMITS, validateRetainedCheckedInitialResult } from '../checked-result.mjs';

test('complete >1MiB predecessor copy is exclusive, bounded and stable; bytes alone never approve a task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'checked-predecessor-')), directory = join(root, 'attempt');
  await mkdir(directory, { mode: 0o700 });
  const value = { version: 1, kind: 'remote-checked-initial-result', fingerprint: 'f'.repeat(64), payload: 'x'.repeat(2 * 1024 * 1024) };
  const seal = checkedPredecessorSeal(value), path = join(directory, CHECKED_PREDECESSOR);
  try {
    await writeCheckedPredecessor(directory, value, seal);
    assert.deepEqual(await readCheckedPredecessor(directory, seal), value);
    assert.throws(() => validateRetainedCheckedInitialResult(value, {}));
    const original = await readFile(path);
    await assert.rejects(writeCheckedPredecessor(directory, value, seal), /EEXIST/);
    assert.deepEqual(await readFile(path), original);
    for (const change of [s => s.bytes = CHECKED_RESULT_LIMITS.envelope + 1, s => s.bytes = -1, s => s.sha256 = ['a'.repeat(64)],
      s => s.fingerprint = ['f'.repeat(64)], s => s.extra = true]) {
      const changed = structuredClone(seal); change(changed); assert.throws(() => validateCheckedPredecessorSeal(changed));
    }
    await chmod(path, 0o644); await assert.rejects(readCheckedPredecessor(directory, seal)); await chmod(path, 0o600);
    const alias = join(root, 'alias'); await link(path, alias); await assert.rejects(readCheckedPredecessor(directory, seal)); await unlink(alias);
    await writeFile(path, 'partial write'); await assert.rejects(readCheckedPredecessor(directory, seal));
    assert.equal(await readFile(path, 'utf8'), 'partial write'); // no repair/truncation/retry
    await unlink(path); const other = join(root, 'other'); await writeFile(other, original, { mode: 0o600 });
    await symlink(other, path); await assert.rejects(readCheckedPredecessor(directory, seal)); assert.deepEqual(await readFile(other), original);
  } finally { await rm(root, { recursive: true }); }
});
