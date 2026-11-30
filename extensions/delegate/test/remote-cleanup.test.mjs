// Real temporary Git/files/locks; fake backend. No live model/daemon/deployment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync as readText } from 'node:fs';
import { mkdir, writeFile, readFile, lstat, readdir, rm, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { cleanupRemoteWorkspace, inspectRemoteCleanup, REMOTE_CLEANUP_PLAN, REMOTE_CLEANUP_CLOSING } from '../remote-cleanup.mjs';
import { importRemoteResult } from '../result-transfer.mjs';
import { withTaskLock } from '../lock.mjs';
import { digest, json, writeTask, save } from '../core.mjs';
import { COMPLETE } from '../admission-records.mjs';
import { PREP_COMPLETE, preparationClaimName } from '../preparation-records.mjs';
import { assertStoppedEvidence, recordContainment, scopeName } from '../containment.mjs';

async function fixture(fn) {
  return resultFixture(async f => {
    const result = await f.collect(), req = { ...f.request, expectedFingerprint: result.fingerprint, disposition: 'discarded', summary: 'Reviewed fixture; needed source and reports retained locally.' };
    const inspectReq = { task: req.task, expectedHost: req.expectedHost, expectedNonce: req.expectedNonce, expectedFingerprint: req.expectedFingerprint };
    const cleanup = (input = req, options = {}) => cleanupRemoteWorkspace(f.runtimePath, input, { observe: f.observe, ...options });
    const inspect = (input = inspectReq, options = {}) => inspectRemoteCleanup(f.runtimePath, input, { observe: f.observe, ...options });
    await fn({ ...f, result, req, inspectReq, cleanup, inspect });
  });
}
const absent = async path => assert.rejects(lstat(path), { code: 'ENOENT' });

// A deterministic interruption after durable closing, before the first removal.
async function interrupt(f) {
  await assert.rejects(f.cleanup(f.req, { guard: () => {
    // All earlier guards occur before closing. Never submit/cancel anything.
    // A synchronous fixture read makes the cancellation point deterministic.
    const task = JSON.parse(readText(join(f.task.directory, 'task.json')));
    if (task.closing) {
      try { readText(join(f.task.directory, REMOTE_CLEANUP_CLOSING)); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      throw new Error('fixture disconnect after closing');
    }
  } }), /disconnect after closing/);
}
test('removes only the private remote roots, preserving controller source/mirror, services state and permanent fences', () => fixture(async f => {
  const mirror = await importRemoteResult(f.result, f.options), index = await readFile(join(f.repo, '.git', 'index'));
  const shared = join(f.dir, 'shared-cache'); await mkdir(shared); await writeFile(join(shared, 'keep'), 'keep');
  await symlink(shared, join(f.task.directory, 'shared-link'));
  for (const name of ['chat-state', 'ollama-state', 'ci-state']) {
    await mkdir(join(f.runtime.home, name)); await writeFile(join(f.runtime.home, name, 'keep'), 'unrelated fixture state');
  }
  const backendBefore = structuredClone(f.rows);
  const locks = join(f.runtime.state, '.locks'), before = await readdir(locks);
  const outcome = await f.cleanup();
  assert.equal(outcome.localMirrorCleanup, false); assert.equal(outcome.archived, false);
  for (const path of [f.task.repo, f.task.repo + '.worktrees', f.task.directory]) await absent(path);
  assert.ok((await lstat(mirror.mirror)).isDirectory()); assert.equal(await readFile(join(shared, 'keep'), 'utf8'), 'keep');
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index); assert.deepEqual(await readdir(locks), before);
  assert.deepEqual(f.rows, backendBefore);
  for (const name of ['chat-state', 'ollama-state', 'ci-state']) assert.equal(await readFile(join(f.runtime.home, name, 'keep'), 'utf8'), 'unrelated fixture state');
  assert.equal((await f.inspect()).cleanup, 'NO_PLAN'); assert.equal((await f.inspect()).historicalCompletion, false);
  await assert.rejects(f.cleanup()); // absence is not a fabricated completion receipt
}));

test('stale result/nonce/host, invalid requests, busy locks, backend uncertainty and foreign identity never start cleanup', () => fixture(async f => {
  for (const change of [r => { r.expectedFingerprint = '0'.repeat(64); }, r => { r.expectedNonce = randomUUID(); }, r => { r.expectedHost.id = 'foreign'; },
    r => { r.summary = ''; }, r => { r.extra = true; }]) {
    const req = structuredClone(f.req); change(req); await assert.rejects(f.cleanup(req));
  }
  await withTaskLock(f.runtime, f.task.id, true, async () => { await assert.rejects(f.cleanup(), /busy/); });
  for (const phase of ['RUNNING', 'QUEUED', 'PAUSED', 'LOCKED', 'UNKNOWN', 'ADMISSION_UNKNOWN']) {
    f.rows[0].phase = phase; await assert.rejects(f.cleanup());
  }
  f.rows[0].phase = 'EXITED';
  await assert.rejects(f.cleanup(f.req, { observe: async () => { throw new Error('offline'); } }));
  await assert.rejects(f.cleanup(f.req, { observe: async () => ({ namespace: randomUUID(), tasks: [] }) }));
  await absent(join(f.task.directory, REMOTE_CLEANUP_PLAN)); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('incomplete admission/preparation and runtime drift remain inspect-only, not closing-flag shortcuts', () => fixture(async f => {
  const runtime = await readFile(f.runtimePath); await writeFile(f.runtimePath, runtime + '\n');
  await assert.rejects(f.cleanup()); await writeFile(f.runtimePath, runtime);
  for (const name of [COMPLETE, PREP_COMPLETE]) {
    const path = join(f.task.directory, name), original = await readFile(path); await rm(path);
    await assert.rejects(f.cleanup()); await writeFile(path, original, { mode: 0o600 });
  }
  await writeTask({ ...f.task, closing: true }); await assert.rejects(f.cleanup());
  await absent(join(f.task.directory, REMOTE_CLEANUP_PLAN));
}));

test('foreign refs/worktrees, a changed private main source or unsafe scratch cannot broaden deletion', () => fixture(async f => {
  f.remoteGit('branch', 'foreign'); await assert.rejects(f.cleanup()); f.remoteGit('branch', '-D', 'foreign');
  const extra = join(f.runtime.remoteSourceRoot, 'extra-worktree'); f.remoteGit('worktree', 'add', '--detach', extra);
  await assert.rejects(f.cleanup()); f.remoteGit('worktree', 'remove', extra);
  const original = await readFile(join(f.task.repo, 'source.txt')); await writeFile(join(f.task.repo, 'source.txt'), 'foreign edit');
  await assert.rejects(f.cleanup()); await writeFile(join(f.task.repo, 'source.txt'), original);
  const shared = join(f.dir, 'shared'); await writeFile(shared, 'keep'); await link(shared, join(f.task.directory, 'hardlink'));
  await assert.rejects(f.cleanup()); assert.equal(await readFile(shared, 'utf8'), 'keep');
  await absent(join(f.task.directory, REMOTE_CLEANUP_PLAN));
}));

test('explicitly finishes a closing subset after repository metadata and scratch gate files were already removed', () => fixture(async f => {
  await interrupt(f);
  assert.equal((await f.inspect()).cleanup, 'CLOSING');
  await rm(f.task.repo + '.worktrees', { recursive: true }); await rm(f.task.repo, { recursive: true });
  for (const name of [COMPLETE, PREP_COMPLETE, 'submission.json', 'task.json']) await rm(join(f.task.directory, name));
  const inspected = await f.inspect(); assert.equal(inspected.pathsPresent.repo, false); assert.equal(inspected.accepted, false);
  const outcome = await f.cleanup({ ...f.req, disposition: 'used', summary: 'Explicit completion of this already authorized closing cleanup.' });
  assert.equal(outcome.disposition, 'used'); await absent(f.task.directory);
  assert.ok((await lstat(join(f.runtime.state, '.locks', preparationClaimName(f.task.id)))).isFile());
}));

test('resume still checks current jobs, permanent bindings and remaining bytes; new or corrupt data is preserved', () => fixture(async f => {
  await interrupt(f);
  f.rows[0].phase = 'UNKNOWN'; await assert.rejects(f.cleanup()); f.rows[0].phase = 'EXITED';
  await writeFile(join(f.task.directory, 'new-data'), 'preserve'); await assert.rejects(f.cleanup());
  assert.equal(await readFile(join(f.task.directory, 'new-data'), 'utf8'), 'preserve'); await rm(join(f.task.directory, 'new-data'));
  const path = join(f.task.worktree, 'source.txt'), original = await readFile(path); await writeFile(path, 'changed after closing');
  await assert.rejects(f.cleanup()); await writeFile(path, original); // same inode/content is safe again
  const marker = join(f.task.directory, REMOTE_CLEANUP_PLAN), plan = await readFile(marker);
  for (const text of ['null', 'false', '[]', '{}']) { await writeFile(marker, text); await assert.rejects(f.cleanup()); }
  await writeFile(marker, plan);
  const fence = join(f.runtime.state, '.locks', `nonce-${f.task.nonce}`); await rm(fence); await assert.rejects(f.cleanup());
  assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

async function interruptBeforeClosing(f) {
  await assert.rejects(f.cleanup(f.req, { guard: () => {
    try { readText(join(f.task.directory, REMOTE_CLEANUP_PLAN)); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (!JSON.parse(readText(join(f.task.directory, 'task.json'))).closing) throw new Error('fixture disconnect before closing');
  } }), /disconnect before closing/);
}

test('a plan before closing repeats fresh gates and can finish explicitly when its full inventory is unchanged', () => fixture(async f => {
  await interruptBeforeClosing(f); assert.equal((await f.inspect()).cleanup, 'PLANNED');
  await f.cleanup(); await absent(f.task.directory);
}));

test('changed planned source blocks rather than manufacturing a closing manifest or replacing its original inventory', () => fixture(async f => {
  await interruptBeforeClosing(f);
  const marker = await readFile(join(f.task.directory, REMOTE_CLEANUP_PLAN)), file = join(f.task.worktree, 'source.txt');
  await writeFile(file, 'changed while not closed');
  await assert.rejects(f.cleanup()); assert.equal((await json(join(f.task.directory, 'task.json'))).closing, undefined);
  assert.equal(await readFile(file, 'utf8'), 'changed while not closed');
  assert.deepEqual(await readFile(join(f.task.directory, REMOTE_CLEANUP_PLAN)), marker);
}));

test('missing manifest or partial trees without a durable closing seal never authorize inferred closing', () => fixture(async f => {
  await interruptBeforeClosing(f);
  const taskPath = join(f.task.directory, 'task.json'), original = await readFile(taskPath);
  await rm(taskPath); await assert.rejects(f.cleanup()); await assert.rejects(f.inspect());
  await absent(join(f.task.directory, REMOTE_CLEANUP_CLOSING));
  await writeFile(taskPath, original, { mode: 0o600 });
  // A real closing flag but no seal still requires the complete original roots.
  await writeTask({ ...f.task, closing: true }); await rm(f.task.repo + '.worktrees', { recursive: true });
  await assert.rejects(f.cleanup()); await absent(join(f.task.directory, REMOTE_CLEANUP_CLOSING));
  assert.ok((await lstat(f.task.repo)).isDirectory());
}));

test('corrupt but re-sealed copied evidence and newly queued work still block an interrupted cleanup', () => fixture(async f => {
  await interrupt(f);
  const path = join(f.task.directory, REMOTE_CLEANUP_PLAN), original = await readFile(path), plan = JSON.parse(original);
  plan.admission.complete = null; delete plan.fingerprint; plan.fingerprint = digest(JSON.stringify(plan));
  await writeFile(path, JSON.stringify(plan) + '\n'); await assert.rejects(f.cleanup()); await writeFile(path, original);
  f.rows.push({ id: 43, phase: 'QUEUED', references: [f.task.id], label: `pi:${f.task.namespace}:${randomUUID()}` });
  await assert.rejects(f.cleanup()); f.rows.pop();
  const created = f.rows[0].created; f.rows[0].created = new Date(0).toISOString(); await assert.rejects(f.cleanup()); f.rows[0].created = created;
  await f.cleanup(); await absent(f.task.directory);
}));

test('protected session paths/aliases block cleanup, including an explicit closing continuation', () => fixture(async f => {
  const file = join(f.task.directory, 'brief.md'), alias = join(f.dir, 'session-link'); await symlink(file, alias);
  for (const sessionFiles of [[file], [alias]]) await assert.rejects(f.cleanup(f.req, { sessionFiles }));
  await interrupt(f); await assert.rejects(f.cleanup(f.req, { sessionFiles: [file] }));
  assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('copied containment is fresh liveness evidence only after checking actual current scope state', () => fixture(async f => {
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(), scope = scopeName(f.task.id);
  const fs = { readFile: async path => path.endsWith('boot_id') ? boot : path === '/proc/self/cgroup'
    ? `0::/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/app.slice/${scope}\n` : 'populated 0\n',
    realpath: async path => path, lstat: async () => ({ ino: 99, dev: 27, isDirectory: () => true, isSymbolicLink: () => false }) };
  await recordContainment(f.task, undefined, fs); const evidence = await json(join(f.task.directory, 'containment.json'));
  assert.equal((await assertStoppedEvidence(f.task, evidence, undefined, fs)).stopped, true);
  await assert.rejects(assertStoppedEvidence(f.task, evidence, undefined, { ...fs, readFile: async path => path.endsWith('cgroup.events') ? 'populated 1\n' : fs.readFile(path) }), /still present/);
  await assert.rejects(assertStoppedEvidence(f.task, { ...evidence, task: randomUUID() }, undefined, fs), /identity mismatch/);
  // The actual fixture scope was never created; absence can be checked against
  // the retained exact scope/boot identity without starting a real systemd unit.
  await save(join(f.task.directory, 'started.json'), { fixture: true });
  const result = await f.collect();
  await f.cleanup({ ...f.req, expectedFingerprint: result.fingerprint });
  await absent(f.task.directory);
}));
