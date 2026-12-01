// Temporary Git/files/fsync/locks + fake queue. No live task/service deletion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm, readdir, lstat, symlink, chmod, link, truncate } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision } from '../remote-revision-admission.mjs';
import { exportRemoteRevisionResult } from '../remote-revision-result.mjs';
import { importRemoteResult } from '../result-transfer.mjs';
import { cleanupRemoteRevisionWorkspace, inspectRemoteRevisionCleanup, cleanupRemoteWorkspace, REMOTE_CLEANUP_PLAN } from '../remote-cleanup.mjs';
import { REVISION_CLEANUP_PLAN, REVISION_CLEANUP_CLOSING, REVISION_COMPLETE, revisionClaimDirectory, revisionAdmissionClaimName } from '../remote-revision-records.mjs';
import { COMPLETE, assertAdmissionLaunch } from '../admission-records.mjs';
import { PREP_COMPLETE, preparationClaim } from '../preparation-records.mjs';
import { scopeName } from '../containment.mjs';
import { CLEANUP_LIMITS } from '../cleanup-tree.mjs';
import { digest } from '../core.mjs';
import { withTaskLock } from '../lock.mjs';

async function fixture(fn) {
  return resultFixture(async f => {
    const previous = await f.collect(), attempt = randomUUID(), preparationNonce = randomUUID(), nonce = randomUUID();
    await prepareRemoteRevision(f.runtimePath, { task: f.task.id, attempt, nonce: preparationNonce, expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: previous.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'PRIVATE_BRIEF not retained in cleanup plan.' } }, { observe: f.observe });
    const backend = { config: { namespace: f.task.namespace, home: f.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => f.rows,
      add: async (_argv, _cwd, label) => { f.rows.push({ id: 43, created: new Date().toISOString(), phase: 'STASHED', references: [f.task.id], label }); return 43; },
      enqueue: async () => { f.rows[1].phase = 'QUEUED'; } };
    await admitRemoteRevision(f.runtimePath, { task: f.task.id, attempt, nonce, expectedPreparationNonce: preparationNonce,
      expectedHost: f.task.executionHost, expectedFingerprint: previous.fingerprint }, { backend });
    f.rows[1].phase = 'EXITED'; f.rows[1].exitCode = 0;
    const directory = join(f.task.directory, 'revisions', attempt);
    await writeFile(join(f.task.worktree, 'source.txt'), 'current revision result\n');
    await writeFile(join(directory, 'report.md'), 'PRIVATE_REPORT retained elsewhere before cleanup.', { mode: 0o600 });
    const collectRequest = { task: f.task.id, attempt, expectedHost: f.task.executionHost, expectedNonce: nonce };
    const result = await exportRemoteRevisionResult(f.runtimePath, collectRequest, { observe: f.observe });
    const req = { ...collectRequest, expectedFingerprint: result.fingerprint, disposition: 'discarded', summary: 'Retained exact temporary result; no live data.' };
    const inspectReq = { ...collectRequest, expectedFingerprint: result.fingerprint };
    const options = { ...f.options, previous, binding: { ...f.binding, attempt, nonce,
      revision: { preparationNonce, previousNonce: f.task.nonce, previousFingerprint: previous.fingerprint } } };
    const planPath = join(f.task.directory, REVISION_CLEANUP_PLAN), closingPath = join(f.task.directory, REVISION_CLEANUP_CLOSING);
    await fn({ ...f, previous, result, req, options, attempt, nonce, preparationNonce, directory, planPath, closingPath,
      cleanup: (input = req, config = {}) => cleanupRemoteRevisionWorkspace(f.runtimePath, input, { observe: f.observe, ...config }),
      inspect: (input = inspectReq, config = {}) => inspectRemoteRevisionCleanup(f.runtimePath, input, { observe: f.observe, ...config }),
      collectRevision: () => exportRemoteRevisionResult(f.runtimePath, collectRequest, { observe: f.observe }) });
  }, { revisionPreparation: true, revisionAdmission: true });
}
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const pauseSealed = f => { if (existsSync(f.closingPath)) throw new Error('pause sealed'); };
const pausePlanned = f => { if (existsSync(f.planPath)) throw new Error('pause planned'); };
const reseal = plan => { const { fingerprint: _fingerprint, ...body } = plan; plan.fingerprint = digest(JSON.stringify(body)); return plan; };

async function sealed(f) {
  await assert.rejects(f.cleanup(f.req, { guard: () => pauseSealed(f) }), /pause sealed/);
  const inspection = await f.inspect(); assert.equal(inspection.cleanup, 'CLOSING'); assert.equal(inspection.closingSealed, true);
}

test('removes exact first-revision remote roots, preserves local source/mirror/services, permanent claims/fences and backend history', () => fixture(async f => {
  const review = await importRemoteResult(f.result, f.options), source = await readFile(join(f.repo, 'source.txt'));
  const unrelated = join(f.runtime.home, 'chat-ollama-ci'); await mkdir(unrelated, { mode: 0o700 }); await writeFile(join(unrelated, 'keep'), 'unrelated service state');
  const shared = join(f.dir, 'shared-cache'); await mkdir(shared, { mode: 0o700 }); await writeFile(join(shared, 'keep'), 'external cache');
  await mkdir(join(f.task.directory, 'build-output'), { mode: 0o700 }); await symlink(shared, join(f.task.directory, 'build-output', 'cache-link'));
  const ro = join(f.task.directory, 'build-output', 'readonly'); await mkdir(ro, { mode: 0o700 }); await writeFile(join(ro, 'file'), 'owned disposable output'); await chmod(ro, 0o500);
  const claims = await readdir(join(f.runtime.state, '.locks')), rows = structuredClone(f.rows);
  assert.equal((await f.inspect()).cleanup, 'NO_PLAN');
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost, expectedNonce: f.task.nonce,
    expectedFingerprint: f.previous.fingerprint, disposition: 'discarded', summary: 'Old initial API cannot own a revision task.' }, { observe: f.observe }), /Remote revision/);
  const result = await f.cleanup(); assert.equal(result.attempt, f.attempt); assert.equal(result.localMirrorCleanup, false); assert.equal(result.archived, false);
  for (const path of [f.task.repo + '.worktrees', f.task.repo, f.task.directory]) await absent(path);
  assert.deepEqual(await readFile(join(f.repo, 'source.txt')), source); assert.ok((await lstat(review.mirror)).isDirectory());
  assert.equal(await readFile(join(shared, 'keep'), 'utf8'), 'external cache'); assert.equal((await lstat(shared)).mode & 0o777, 0o700);
  assert.equal(await readFile(join(unrelated, 'keep'), 'utf8'), 'unrelated service state'); assert.deepEqual(f.rows, rows);
  assert.deepEqual(await readdir(join(f.runtime.state, '.locks')), claims);
  assert.ok((await lstat(join(f.runtime.state, '.locks', revisionAdmissionClaimName(f.attempt)))).isFile());
  const after = await f.inspect(); assert.equal(after.cleanup, 'NO_PLAN'); assert.equal(after.historicalCompletion, false); assert.deepEqual(after.pathsPresent, { worktrees: false, repo: false, scratch: false });
  await assert.rejects(f.cleanup()); for (const path of result.removed) await absent(path);
}));

test('planned first-revision cleanup repeats full result/source gates and blocks worker launch without changing the sealed initial task', () => fixture(async f => {
  const original = await readFile(join(f.task.directory, 'task.json'));
  await assert.rejects(f.cleanup(f.req, { guard: () => pausePlanned(f) }), /pause planned/);
  const plan = JSON.parse(await readFile(f.planPath)); assert.equal(plan.version, 2); assert.equal(plan.revision.candidate.attempt, f.attempt);
  assert.equal(plan.revision.admission.claim.nonce, f.nonce); assert.equal(plan.task.nonce, f.task.nonce);
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE_BRIEF|PRIVATE_REPORT|current revision result/);
  assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), original);
  assert.equal((await f.inspect()).cleanup, 'PLANNED'); await absent(f.closingPath);
  await assert.rejects(assertAdmissionLaunch(f.task, f.runtimePath, f.runtime, f.attempt));
  await f.cleanup(); await absent(f.task.directory);
}));

test('initial and first-revision cleanup plan files/versions are not interchangeable', () => fixture(async f => {
  await assert.rejects(f.cleanup(f.req, { guard: () => pausePlanned(f) }), /pause planned/);
  await writeFile(join(f.task.directory, REMOTE_CLEANUP_PLAN), await readFile(f.planPath), { mode: 0o600 }); await rm(f.planPath);
  await assert.rejects(f.cleanup());
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost, expectedNonce: f.task.nonce,
    expectedFingerprint: f.result.fingerprint, disposition: 'discarded', summary: 'Wrong initial entry point must not adopt version two.' }, { observe: f.observe }));
  await absent(f.closingPath); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('changed planned revision content or a new expected fingerprint cannot replace an immutable cleanup inventory', () => fixture(async f => {
  await assert.rejects(f.cleanup(f.req, { guard: () => pausePlanned(f) }), /pause planned/);
  const plan = await readFile(f.planPath); await writeFile(join(f.task.worktree, 'source.txt'), 'foreground change after planning');
  await assert.rejects(f.cleanup()); const current = await f.collectRevision();
  await assert.rejects(f.cleanup({ ...f.req, expectedFingerprint: current.fingerprint }));
  assert.deepEqual(await readFile(f.planPath), plan); await absent(f.closingPath);
  assert.equal(JSON.parse(await readFile(join(f.task.directory, 'task.json'))).closing, undefined);
}));

test('missing task manifest without the durable revision closing seal never authorizes recovery or marker recreation', () => fixture(async f => {
  await assert.rejects(f.cleanup(f.req, { guard: () => pausePlanned(f) }), /pause planned/);
  await rm(join(f.task.directory, 'task.json')); await assert.rejects(f.cleanup()); await assert.rejects(f.inspect());
  await absent(f.closingPath); await absent(join(f.task.directory, 'task.json')); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('sealed closing-subset completion validates original and revision copies after Git/task/attempt metadata disappeared, without recreating them', () => fixture(async f => {
  await sealed(f);
  await rm(f.task.repo + '.worktrees', { recursive: true }); await rm(f.task.repo, { recursive: true });
  for (const name of await readdir(f.task.directory)) if (![REVISION_CLEANUP_PLAN, REVISION_CLEANUP_CLOSING].includes(name)) await rm(join(f.task.directory, name), { recursive: true });
  const inspection = await f.inspect(); assert.equal(inspection.cleanup, 'CLOSING'); assert.deepEqual(inspection.pathsPresent, { worktrees: false, repo: false, scratch: true });
  await f.cleanup(); await absent(f.task.directory); await absent(f.task.repo); await absent(f.directory);
}));

for (const missing of [false, true]) {
  test(`closing flag without a seal ${missing ? 'refuses missing roots instead of manufacturing authority' : 'requires every original byte before sealing'}`, () => fixture(async f => {
    await assert.rejects(f.cleanup(f.req, { guard: () => {
      if (existsSync(f.planPath) && JSON.parse(readFileSync(join(f.task.directory, 'task.json'))).closing && !existsSync(f.closingPath)) throw new Error('pause before seal');
    } }), /pause before seal/);
    assert.equal((await f.inspect()).closingSealed, false);
    if (missing) {
      await rm(f.task.repo + '.worktrees', { recursive: true }); await assert.rejects(f.cleanup()); await absent(f.closingPath);
      assert.ok((await lstat(f.planPath)).isFile());
    } else { await f.cleanup(); await absent(f.task.directory); }
  }));
}

test('both attempts remain subject to current backend identity/phase and unknown task rows even after closing is sealed', () => fixture(async f => {
  await sealed(f);
  for (const index of [0, 1]) {
    const original = structuredClone(f.rows[index]);
    for (const phase of ['RUNNING', 'QUEUED', 'PAUSED', 'STASHED', 'LOCKED', 'UNKNOWN', 'ADMISSION_UNKNOWN']) {
      f.rows[index].phase = phase; await assert.rejects(f.cleanup());
    }
    Object.assign(f.rows[index], original);
    f.rows[index].created = new Date(0).toISOString(); await assert.rejects(f.cleanup()); Object.assign(f.rows[index], original);
    f.rows.push({ ...original }); await assert.rejects(f.cleanup()); f.rows.pop();
  }
  f.rows.push({ id: 99, created: new Date().toISOString(), label: 'unknown', references: [f.task.id], phase: 'EXITED', exitCode: 0 }); await assert.rejects(f.cleanup()); f.rows.pop();
  await assert.rejects(f.cleanup(f.req, { observe: async () => ({ namespace: randomUUID(), tasks: f.rows }) }));
  await assert.rejects(f.cleanup(f.req, { observe: async () => { throw new Error('backend unavailable'); } }));
  assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('incomplete original/preparation/revision records, wrong handles, busy locks and stale results never create a revision cleanup plan', () => fixture(async f => {
  for (const input of [{ ...f.req, attempt: randomUUID() }, { ...f.req, expectedNonce: f.task.nonce }, { ...f.req, expectedNonce: f.preparationNonce },
    { ...f.req, expectedFingerprint: f.previous.fingerprint }, { ...f.req, expectedHost: { ...f.task.executionHost, id: 'foreign' } }, { ...f.req, extra: true }]) await assert.rejects(f.cleanup(input));
  await withTaskLock(f.runtime, f.task.id, true, async () => { await assert.rejects(f.cleanup()); });
  for (const path of [join(f.task.directory, COMPLETE), join(f.task.directory, PREP_COMPLETE), join(f.directory, COMPLETE), join(f.directory, REVISION_COMPLETE)]) {
    const data = await readFile(path); await rm(path); await assert.rejects(f.cleanup()); await writeFile(path, data, { mode: 0o600 });
  }
  await absent(f.planPath); await absent(f.closingPath); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('corrupt but re-sealed copied first-revision bindings cannot authorize closing-subset deletion', () => fixture(async f => {
  await sealed(f); const original = await readFile(f.planPath), closing = await readFile(f.closingPath);
  for (const change of [p => { p.revision.candidate.previousNonce = randomUUID(); }, p => { p.revision.preparation.complete = null; },
    p => { p.revision.preparation.plan.model = 'other/model'; }, p => { p.revision.admission.complete = null; }, p => { p.revision.admission.receipt.id = 99; },
    p => { p.revision.admission.claim.nonce = randomUUID(); }, p => { p.revision.started = true; }, p => { p.revision.admission.submission = false; },
    p => { p.revision.preparation.intent = []; }, p => { p.version = 1; }]) {
    const plan = JSON.parse(original); change(plan); reseal(plan);
    await writeFile(f.planPath, JSON.stringify(plan)); await writeFile(f.closingPath, JSON.stringify({ ...JSON.parse(closing), planHash: plan.fingerprint }));
    await assert.rejects(f.cleanup());
  }
  await writeFile(f.planPath, original); await writeFile(f.closingPath, closing); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

for (const fence of ['source-preparation', 'initial-job', 'revision-preparation', 'revision-job', 'attempt']) {
  test(`missing permanent ${fence} fence blocks sealed cleanup rather than repairing or replaying`, () => fixture(async f => {
    await sealed(f); const sourceClaim = await preparationClaim(f.runtime, f.task.id);
    const nonce = fence === 'source-preparation' ? sourceClaim.nonce : fence === 'initial-job' ? f.task.nonce : fence === 'revision-preparation' ? f.preparationNonce : f.nonce;
    await rm(join(f.runtime.state, '.locks', fence === 'attempt' ? `revision-attempt-${f.attempt}` : `nonce-${nonce}`));
    await assert.rejects(f.cleanup()); assert.ok((await lstat(f.task.worktree)).isDirectory()); assert.ok((await lstat(f.planPath)).isFile());
  }));
}

test('changed or extra permanent candidates and admission claims block even an already sealed cleanup plan', () => fixture(async f => {
  await sealed(f);
  const claimPath = join(f.runtime.state, '.locks', revisionAdmissionClaimName(f.attempt)), original = await readFile(claimPath);
  await writeFile(claimPath, 'null'); await assert.rejects(f.cleanup()); await writeFile(claimPath, original);
  await writeFile(join(revisionClaimDirectory(f.runtime, f.task.id), randomUUID() + '.json'), '{}', { mode: 0o600 });
  await assert.rejects(f.cleanup()); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('new or modified bytes and private-main/ref changes cannot be re-planned or silently removed', () => fixture(async f => {
  f.remoteGit('branch', 'foreign-ref'); await assert.rejects(f.cleanup()); f.remoteGit('branch', '-D', 'foreign-ref');
  await writeFile(join(f.task.repo, 'source.txt'), 'changed private main source'); await assert.rejects(f.cleanup());
  await absent(f.planPath);
}));

test('closing plans reject new/changed bytes, wrong runtime and protected sessions, including after last task-manifest loss', () => fixture(async f => {
  await sealed(f);
  const protectedFile = join(f.task.worktree, 'source.txt'); await assert.rejects(f.cleanup(f.req, { sessionFiles: [protectedFile] }));
  const alias = join(f.dir, 'session-alias'); await symlink(protectedFile, alias); await assert.rejects(f.cleanup(f.req, { sessionFiles: [alias] }));
  const runtime = await readFile(f.runtimePath); await writeFile(f.runtimePath, runtime + '\n'); await assert.rejects(f.cleanup()); await writeFile(f.runtimePath, runtime);
  await rm(join(f.task.directory, 'task.json')); assert.equal((await f.inspect()).cleanup, 'CLOSING');
  await writeFile(join(f.directory, 'new-unplanned'), 'preserve changed evidence'); await assert.rejects(f.cleanup());
  assert.equal(await readFile(join(f.directory, 'new-unplanned'), 'utf8'), 'preserve changed evidence');
}));

test('hardlinks and oversized scratch retain all roots without creating a closing plan', () => fixture(async f => {
  const path = join(f.task.directory, 'unsafe-output'); await link(join(f.directory, 'report.md'), path); await assert.rejects(f.cleanup()); await rm(path);
  await writeFile(path, '', { mode: 0o600 }); await truncate(path, CLEANUP_LIMITS.bytes + 1); await assert.rejects(f.cleanup());
  await absent(f.planPath); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));

test('both copied containment records require actual current host scope/boot checks, never stored stopped flags or the other attempt scope', () => fixture(async f => {
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  for (const attempt of [undefined, f.attempt]) {
    const directory = attempt === undefined ? f.task.directory : f.directory, scope = scopeName(f.task.id, attempt);
    const evidence = { version: 1, task: f.task.id, attempt: attempt ?? null, scope,
      cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi-delegates.slice/${scope}`,
      bootId, inode: 99, device: 27, recordedAt: new Date().toISOString() };
    await writeFile(join(directory, 'started.json'), '{}', { mode: 0o600 }); await writeFile(join(directory, 'containment.json'), JSON.stringify(evidence), { mode: 0o600 });
  }
  const current = await f.collectRevision(); f.req.expectedFingerprint = current.fingerprint;
  await sealed({ ...f, inspect: (input = { task: f.task.id, attempt: f.attempt, expectedHost: f.task.executionHost, expectedNonce: f.nonce, expectedFingerprint: current.fingerprint }) => f.inspect(input) });
  const original = await readFile(f.planPath), closing = await readFile(f.closingPath), plan = JSON.parse(original);
  plan.revision.containment = plan.containment; reseal(plan); await writeFile(f.planPath, JSON.stringify(plan));
  await writeFile(f.closingPath, JSON.stringify({ ...JSON.parse(closing), planHash: plan.fingerprint })); await assert.rejects(f.cleanup());
  await writeFile(f.planPath, original); await writeFile(f.closingPath, closing); await f.cleanup(); await absent(f.task.directory);
}));
