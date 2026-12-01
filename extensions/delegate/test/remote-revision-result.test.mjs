// Real temporary repositories/locks, fake backend and synthetic absent scopes.
// No model, daemon, SSH, systemd or check execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm, lstat, readdir, chmod, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision } from '../remote-revision-admission.mjs';
import { exportRemoteRevisionResult } from '../remote-revision-result.mjs';
import { validateRemoteResult, importRemoteResult, RESULT_LIMITS } from '../result-transfer.mjs';
import { cleanupReviewMirror } from '../mirror-cleanup.mjs';
import { cleanupRemoteWorkspace } from '../remote-cleanup.mjs';
import { COMPLETE } from '../admission-records.mjs';
import { REVISION_COMPLETE } from '../remote-revision-records.mjs';
import { scopeName } from '../containment.mjs';
import { digest } from '../core.mjs';
import { withTaskLock } from '../lock.mjs';

async function fixture(fn, { admitted = true } = {}) {
  return resultFixture(async f => {
    await writeFile(join(f.task.worktree, 'source.txt'), 'previous worker result\n');
    await writeFile(join(f.task.worktree, 'initial-only'), 'unchanged by revision\n');
    await writeFile(join(f.task.directory, 'report.md'), 'ORIGINAL report, never current revision report', { mode: 0o600 });
    const previous = await f.collect(), attempt = randomUUID(), preparationNonce = randomUUID(), nonce = randomUUID();
    const preparation = { task: f.task.id, attempt, nonce: preparationNonce, expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: previous.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Explicit first revision result fixture.' } };
    await prepareRemoteRevision(f.runtimePath, preparation, { observe: f.observe });
    const directory = join(f.task.directory, 'revisions', attempt);
    const backend = { config: { namespace: f.task.namespace, home: f.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => f.rows,
      add: async (_argv, _cwd, label) => { f.rows.push({ id: 43, created: new Date().toISOString(), phase: 'STASHED', references: [f.task.id], label }); return 43; },
      enqueue: async () => { f.rows[1].phase = 'QUEUED'; } };
    const admissionRequest = { task: f.task.id, attempt, nonce, expectedPreparationNonce: preparationNonce,
      expectedHost: f.task.executionHost, expectedFingerprint: previous.fingerprint };
    if (admitted) { await admitRemoteRevision(f.runtimePath, admissionRequest, { backend }); f.rows[1].phase = 'EXITED'; f.rows[1].exitCode = 0; }
    const request = { task: f.task.id, attempt, expectedNonce: nonce, expectedHost: f.task.executionHost };
    const binding = { ...f.binding, attempt, nonce, revision: { preparationNonce, previousNonce: f.task.nonce, previousFingerprint: previous.fingerprint } };
    const options = { ...f.options, binding, previous };
    await fn({ ...f, previous, directory, request, binding, options, backend, admissionRequest,
      collectRevision: (input = request, config = {}) => exportRemoteRevisionResult(f.runtimePath, input, { observe: f.observe, ...config }) });
  }, { revisionPreparation: true, revisionAdmission: true });
}
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const reseal = v => { const { fingerprint: _fingerprint, ...body } = v; v.fingerprint = digest(JSON.stringify(body)); return v; };

test('exports exact first revision content/reports and reviews only changes since the retained predecessor, not inherited initial work', () => fixture(async f => {
  const task = await readFile(join(f.task.directory, 'task.json')), identity = await lstat(f.task.worktree);
  await writeFile(join(f.task.worktree, 'source.txt'), 'revision committed\n'); f.remoteGit('add', 'source.txt'); f.remoteGit('commit', '-qm', 'revision content');
  const head = f.remoteGit('rev-parse', 'HEAD').trim();
  await writeFile(join(f.task.worktree, 'binary'), Buffer.from([255, 0, 3]));
  await rm(join(f.task.worktree, 'new.txt')); await chmod(join(f.task.worktree, 'nested', 'file'), 0o600);
  await writeFile(join(f.task.worktree, 'revision-new'), 'new\r\n');
  await writeFile(join(f.directory, 'report.md'), 'CURRENT full report\n' + 'x'.repeat(16000), { mode: 0o600 });
  await writeFile(join(f.directory, 'result.json'), '{"accepted":true,"untrusted":true}', { mode: 0o600 });
  const result = await f.collectRevision(); assert.equal(result.version, 2); assert.deepEqual(result.binding, f.binding); assert.equal(result.source.head.oid, head);
  assert.equal(result.status.attempt, f.request.attempt); assert.equal(result.status.nonce, f.request.expectedNonce); assert.equal(result.status.exitCode, 0);
  validateRemoteResult(result, f.options); const review = await importRemoteResult(result, f.options);
  assert.equal(review.attempt, f.request.attempt); assert.equal(review.nonce, f.request.expectedNonce);
  assert.equal(review.changesRelativeTo, 'previous-result'); assert.equal(review.previousFingerprint, f.previous.fingerprint);
  assert.deepEqual(review.changes.map(c => c.path), ['binary', 'nested/file', 'new.txt', 'revision-new', 'source.txt']);
  assert.equal(review.sourceState, 'UNCHANGED'); assert.equal(review.accepted, false); assert.deepEqual(review.checks, []);
  assert.equal(await readFile(join(review.mirror, 'baseline', 'source.txt'), 'utf8'), 'previous worker result\n');
  assert.equal(await readFile(join(review.mirror, 'current', 'source.txt'), 'utf8'), 'revision committed\n');
  assert.deepEqual(await readFile(join(review.mirror, 'current', 'binary')), Buffer.from([255, 0, 3]));
  assert.equal((await readFile(join(review.mirror, 'artifact-report.md'))).length, 16020);
  assert.equal((await lstat(join(review.mirror, 'current', 'internal-link'))).isSymbolicLink(), false);
  assert.equal((await lstat(join(review.mirror, 'current', 'nested', 'file'))).mode & 0o111, 0);
  assert.deepEqual(JSON.parse(await readFile(join(review.mirror, 'previous.json'))), f.previous);
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'working\r\n');
  assert.equal((await lstat(f.task.worktree)).ino, identity.ino); assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), task);
  await assert.rejects(f.collect(), /Remote revision/); // never relabel current revision as initial completion
}));

test('missing current artifacts stay missing, never borrowed from original; absent/KILLED do not fabricate an exit', () => fixture(async f => {
  for (const phase of ['EXITED', 'KILLED', 'ABSENT']) {
    const result = await f.collectRevision(f.request, { observe: async () => ({ namespace: f.task.namespace,
      tasks: phase === 'ABSENT' ? [f.rows[0]] : [f.rows[0], { ...f.rows[1], phase }] }) });
    assert.deepEqual(result.artifacts, [null, null, null]); assert.equal(result.status.phase, phase);
    assert.equal(result.status.exitCode, phase === 'EXITED' ? 0 : undefined); validateRemoteResult(result, f.options);
  }
}));

test('a prepared but unadmitted candidate cannot export revision or stale initial evidence', () => fixture(async f => {
  await assert.rejects(f.collectRevision()); await assert.rejects(f.collect(), /Remote revision/);
}, { admitted: false }));

test('requires complete original/preparation/revision admission and exact host/attempt/job nonce', () => fixture(async f => {
  for (const input of [{ ...f.request, attempt: randomUUID() }, { ...f.request, expectedNonce: f.task.nonce },
    { ...f.request, expectedNonce: f.binding.revision.preparationNonce }, { ...f.request, expectedHost: { ...f.request.expectedHost, id: 'foreign' } },
    { ...f.request, attempt: null }, { ...f.request, extra: true }]) await assert.rejects(f.collectRevision(input));
  for (const path of [join(f.task.directory, COMPLETE), join(f.directory, COMPLETE), join(f.directory, REVISION_COMPLETE)]) {
    const original = await readFile(path); await rm(path); await assert.rejects(f.collectRevision()); await writeFile(path, original, { mode: 0o600 });
  }
  await withTaskLock(f.runtime, f.task.id, true, async () => { await assert.rejects(f.collectRevision()); });
}));

test('all original/current queue rows and attempts must be known, terminal, correctly receipted and currently available', () => fixture(async f => {
  for (const index of [0, 1]) {
    const original = structuredClone(f.rows[index]);
    for (const phase of ['RUNNING', 'QUEUED', 'PAUSED', 'STASHED', 'LOCKED', 'UNKNOWN', 'ADMISSION_UNKNOWN']) {
      f.rows[index].phase = phase; await assert.rejects(f.collectRevision());
    }
    Object.assign(f.rows[index], original);
    for (const property of ['id', 'created', 'references']) {
      f.rows[index][property] = property === 'id' ? 99 : property === 'created' ? new Date(0).toISOString() : [];
      await assert.rejects(f.collectRevision()); Object.assign(f.rows[index], structuredClone(original));
    }
    f.rows.push({ ...original }); await assert.rejects(f.collectRevision()); f.rows.pop();
  }
  f.rows.push({ id: 100, created: new Date().toISOString(), label: 'unknown-task-related-row', references: [f.task.id], phase: 'EXITED', exitCode: 0 });
  await assert.rejects(f.collectRevision()); f.rows.pop();
  await assert.rejects(f.collectRevision(f.request, { observe: async () => { throw new Error('backend unavailable'); } }));
  await assert.rejects(f.collectRevision(f.request, { observe: async () => ({ namespace: randomUUID(), tasks: f.rows }) }));
  const foreign = join(f.task.directory, 'revisions', randomUUID()); await mkdir(foreign, { mode: 0o700 }); await assert.rejects(f.collectRevision());
}));

test('each started attempt requires current stopped-scope evidence; forged scope identity refuses even with terminal rows', () => fixture(async f => {
  for (const attempt of [undefined, f.request.attempt]) {
    const directory = attempt === undefined ? f.task.directory : f.directory;
    await writeFile(join(directory, 'started.json'), '{}', { mode: 0o600 }); await assert.rejects(f.collectRevision());
    const scope = scopeName(f.task.id, attempt), bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const evidence = { version: 1, task: f.task.id, attempt: attempt ?? null, scope,
      cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi-delegates.slice/${scope}`,
      bootId, inode: 99, device: 27, recordedAt: new Date().toISOString() };
    // These synthetic scopes were never started: actual current path absence is
    // queried, not a stored stopped=true flag. No systemd/cgroup writes.
    await writeFile(join(directory, 'containment.json'), JSON.stringify(evidence), { mode: 0o600 });
    await f.collectRevision();
    await writeFile(join(directory, 'containment.json'), JSON.stringify({ ...evidence, task: randomUUID() })); await assert.rejects(f.collectRevision());
    await rm(join(directory, 'started.json')); await rm(join(directory, 'containment.json'));
  }
}));

test('changed runtime/policy/candidate/initial binding and check artifacts refuse rather than exporting a partial lifecycle', () => fixture(async f => {
  for (const path of [f.runtimePath, f.task.execution.policy.path, join(f.directory, 'brief.md')]) {
    const original = await readFile(path); await writeFile(path, original + '\nchanged'); await assert.rejects(f.collectRevision()); await writeFile(path, original);
  }
  for (const directory of [f.directory, f.task.directory]) {
    const path = join(directory, 'check-0-fixture.json'); await writeFile(path, '{}', { mode: 0o600 }); await assert.rejects(f.collectRevision()); await rm(path);
  }
}));

test('source/report/status or admission changes during export refuse stable-result claims', () => fixture(async f => {
  for (const mode of ['source', 'report', 'late-source', 'late-report', 'status', 'admission']) {
    let calls = 0;
    const config = { observe: async () => {
      calls++;
      if (calls === (mode.startsWith('late-') ? 3 : 2)) {
        if (mode.endsWith('source')) await writeFile(join(f.task.worktree, 'source.txt'), `concurrent ${mode}`);
        if (mode.endsWith('report')) await writeFile(join(f.directory, 'report.md'), `concurrent ${mode}`, { mode: 0o600 });
        if (mode === 'admission') await rm(join(f.directory, COMPLETE));
      }
      return { namespace: f.task.namespace, tasks: mode === 'status' && calls >= 3 ? [f.rows[0]] : f.rows };
    } };
    const completion = await readFile(join(f.directory, COMPLETE));
    await assert.rejects(f.collectRevision(f.request, config));
    if (mode === 'admission') await writeFile(join(f.directory, COMPLETE), completion, { mode: 0o600 });
  }
}));

test('oversized, linked, symlinked and nonprivate current artifacts refuse rather than truncating', () => fixture(async f => {
  const path = join(f.directory, 'report.md');
  await writeFile(path, 'x'.repeat(RESULT_LIMITS.artifact + 1), { mode: 0o600 }); await assert.rejects(f.collectRevision()); await rm(path);
  await symlink(join(f.task.directory, 'report.md'), path); await assert.rejects(f.collectRevision()); await rm(path);
  await link(join(f.task.directory, 'report.md'), path); await assert.rejects(f.collectRevision()); await rm(path);
  await writeFile(path, 'not private', { mode: 0o600 }); await chmod(path, 0o644);
  assert.equal((await lstat(path)).mode & 0o777, 0o644); await assert.rejects(f.collectRevision());
}));

test('controller must independently retain the exact predecessor and current binding; no initial/foreign/forged chain is accepted', () => fixture(async f => {
  const result = await f.collectRevision();
  await assert.rejects(importRemoteResult(result, { ...f.options, previous: undefined }));
  for (const mutate of [v => { v.binding.attempt = randomUUID(); }, v => { v.binding.nonce = f.task.nonce; },
    v => { v.binding.revision.previousNonce = randomUUID(); }, v => { v.binding.revision.preparationNonce = randomUUID(); },
    v => { v.binding.revision.previousFingerprint = 'a'.repeat(64); }, v => { v.version = 1; },
    v => { v.binding.revision.extra = true; }, v => { v.status.attempt = null; }, v => { v.accepted = true; }]) {
    const value = structuredClone(result); mutate(value); reseal(value); await assert.rejects(importRemoteResult(value, f.options));
  }
  for (const previous of [{ ...f.previous, version: 2 }, { ...f.previous, fingerprint: '0'.repeat(64) }, result]) {
    await assert.rejects(importRemoteResult(result, { ...f.options, previous }));
  }
  await assert.rejects(importRemoteResult(f.previous, { ...f.options, binding: f.binding }));
  assert.deepEqual(await readdir(f.mirrorRoot), []);
}));

test('revision mirrors expose original checkout drift and are separately removable without touching remote state', () => fixture(async f => {
  const result = await f.collectRevision(); await writeFile(join(f.repo, 'source.txt'), 'unrelated local edit');
  const review = await importRemoteResult(result, f.options); assert.equal(review.sourceState, 'DRIFTED'); assert.deepEqual(review.changes, []);
  const input = { expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Retained exact revision result; local mirror only.' };
  const cleaned = await cleanupReviewMirror(result, f.options, input); assert.equal(cleaned.remoteCleanup, false); await absent(review.mirror);
  assert.ok((await lstat(f.task.worktree)).isDirectory()); assert.ok((await lstat(f.directory)).isDirectory());
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost,
    expectedNonce: f.task.nonce, expectedFingerprint: f.previous.fingerprint, disposition: 'discarded', summary: 'Revision-bearing remote cleanup remains unsupported.' }, { observe: f.observe }), /Remote revision/);
}));

test('copied export requests and validated predecessor payloads cannot be retargeted by caller mutations', () => fixture(async f => {
  const request = structuredClone(f.request);
  const result = await f.collectRevision(request, { guard: () => { request.task = randomUUID(); request.expectedNonce = randomUUID(); request.expectedHost.id = 'foreign'; } });
  assert.deepEqual(result.binding, f.binding);
  const validated = validateRemoteResult(result, f.options);
  f.previous.source.baseline.length = 0; result.source.baseline.length = 0;
  assert.ok(validated.previous.source.snapshot.baseline.length > 0); assert.ok(validated.source.snapshot.baseline.length > 0);
}));

test('explicit local closing-subset cleanup retains predecessor binding even when previous.json was already removed', () => fixture(async f => {
  const result = await f.collectRevision(), review = await importRemoteResult(result, f.options);
  const input = { expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Retained predecessor/current result; exact local mirror only.' };
  let calls = 0;
  await assert.rejects(cleanupReviewMirror(result, f.options, input, { guard: () => { if (++calls === 2) throw new Error('pause closing'); } }), /pause closing/);
  await rm(join(review.mirror, 'previous.json')); await rm(join(review.mirror, 'baseline', 'source.txt'));
  const cleaned = await cleanupReviewMirror(result, f.options, input); assert.equal(cleaned.remoteCleanup, false); await absent(review.mirror);
  assert.ok((await lstat(f.directory)).isDirectory());
}));

test('changed predecessor mirror bytes or missing caller predecessor block local cleanup; no origin or remote deletion follows', () => fixture(async f => {
  const result = await f.collectRevision(), review = await importRemoteResult(result, f.options);
  const input = { expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Exact local mirror only.' };
  await assert.rejects(cleanupReviewMirror(result, { ...f.options, previous: undefined }, input));
  await writeFile(join(review.mirror, 'previous.json'), '{}'); await assert.rejects(cleanupReviewMirror(result, f.options, input));
  assert.ok((await lstat(review.mirror)).isDirectory()); assert.ok((await lstat(f.task.worktree)).isDirectory());
}));
