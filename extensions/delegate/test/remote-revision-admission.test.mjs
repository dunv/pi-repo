// Real temp Git/locks/fsync. Fake queue only: no SSH, systemd or model process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { prepareRemoteRevision, inspectRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision, inspectRemoteRevisionAdmission } from '../remote-revision-admission.mjs';
import { assertAdmissionLaunch, INTENT, RECEIPT, COMPLETE, reserveAdmissionNonce } from '../admission-records.mjs';
import { scopedRun } from '../scope.mjs';
import { run } from '../run.mjs';
import { cleanupRemoteWorkspace } from '../remote-cleanup.mjs';

async function fixture(fn, enabled = true) {
  return resultFixture(async f => {
    const result = await f.collect(), attempt = randomUUID(), preparationNonce = randomUUID();
    const preparation = { task: f.task.id, attempt, nonce: preparationNonce, expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: result.fingerprint,
      plan: { backend: 'claude', model: 'claude-sonnet-4-6', thinking: 'medium', brief: 'Explicit same-host revision; no live execution.' } };
    await prepareRemoteRevision(f.runtimePath, preparation, { observe: f.observe });
    const request = { task: f.task.id, attempt, nonce: randomUUID(), expectedHost: f.task.executionHost,
      expectedPreparationNonce: preparationNonce, expectedFingerprint: result.fingerprint };
    const directory = join(f.task.directory, 'revisions', attempt), calls = [];
    const backend = { config: { namespace: f.task.namespace, home: f.runtime.home }, check: async () => {},
      delegateGroup: async group => { calls.push(['group', group]); }, tasks: async () => f.rows,
      add: async (argv, cwd, label, group) => {
        calls.push(['add', argv, cwd, label, group]);
        f.rows.push({ id: 43, created: new Date().toISOString(), phase: 'STASHED', references: [f.task.id], label }); return 43;
      }, enqueue: async id => { calls.push(['enqueue', id]); f.rows.find(row => row.id === id).phase = 'QUEUED'; } };
    const inspectRequest = { task: f.task.id, attempt, expectedHost: f.task.executionHost };
    await fn({ ...f, result, preparation, request, directory, backend, calls,
      permanent: join(f.runtime.state, '.locks', `revision-admission-${attempt}.json`),
      admit: (req = request, options = {}) => admitRemoteRevision(f.runtimePath, req, { backend, ...options }),
      inspect: (req = inspectRequest) => inspectRemoteRevisionAdmission(f.runtimePath, req, { backend }),
      launch: (id = attempt) => assertAdmissionLaunch(f.task, f.runtimePath, f.runtime, id) });
  }, { revisionPreparation: true, revisionAdmission: enabled, fakeScope: true });
}
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const adds = f => f.calls.filter(c => c[0] === 'add').length;
const enqueues = f => f.calls.filter(c => c[0] === 'enqueue').length;

test('admits first revision once with independent nonce and exact argv; initial sealed state and output remain unchanged', () => fixture(async f => {
  const task = await readFile(join(f.task.directory, 'task.json')), receipt = await readFile(join(f.task.directory, RECEIPT));
  const brief = await readFile(join(f.task.directory, 'brief.md')), plan = await readFile(join(f.directory, 'attempt.json'));
  const identity = await lstat(f.task.worktree), head = f.remoteGit('rev-parse', 'HEAD');
  const admitted = await f.admit(); assert.equal(admitted.admission, 'CONFIRMED'); assert.equal(admitted.nonce, f.request.nonce);
  assert.equal(admitted.attempt, f.request.attempt); assert.equal(admitted.accepted, false); assert.equal(admitted.phase, 'QUEUED');
  assert.equal(adds(f), 1); assert.equal(enqueues(f), 1);
  const add = f.calls.find(c => c[0] === 'add');
  assert.deepEqual(add[1], [f.runtime.launcher, f.runtimePath, f.task.id, f.request.attempt]);
  assert.equal(add[2], f.task.worktree); assert.equal(add[3], `pi:${f.task.namespace}:${f.request.nonce}`);
  assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), task); assert.deepEqual(await readFile(join(f.task.directory, RECEIPT)), receipt);
  assert.deepEqual(await readFile(join(f.task.directory, 'brief.md')), brief); assert.deepEqual(await readFile(join(f.directory, 'attempt.json')), plan);
  assert.equal((await lstat(f.task.worktree)).ino, identity.ino); assert.equal(f.remoteGit('rev-parse', 'HEAD'), head);
  const authority = await f.launch(); assert.equal(authority.nonce, f.request.nonce); assert.equal(authority.plan.backend, 'claude');
  assert.equal(authority.plan.model, 'claude-sonnet-4-6'); assert.equal(authority.plan.thinking, 'medium');
  const prepared = await inspectRemoteRevision(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost });
  assert.equal(prepared.workerAdmitted, null); // preparation is not a statement that no worker exists
  const inspected = await f.inspect(); assert.equal(inspected.recordStage, 'ADMISSION_RECORDED'); assert.equal(inspected.receiptVerified, true);
  assert.equal(inspected.runtimeMatches, true); assert.equal(inspected.submissionBound, true); assert.equal(inspected.recovery, 'INSPECT_ONLY');
  for (const req of [f.request, { ...f.request, nonce: randomUUID() }]) await assert.rejects(f.admit(req), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(adds(f), 1); assert.equal(enqueues(f), 1);
}));

test('initial and foreign attempts cannot launch; ordinary collection/cleanup remain blocked after revision admission', () => fixture(async f => {
  await assert.rejects(f.launch(), /Remote revision/); await f.admit();
  await assert.rejects(assertAdmissionLaunch(f.task, f.runtimePath, f.runtime), /Remote revision/);
  await assert.rejects(f.launch(randomUUID()), /Remote revision/);
  await assert.rejects(scopedRun(f.runtimePath, f.task.id), /Remote revision/);
  await assert.rejects(run(f.runtimePath, f.task.id), /Remote revision/);
  await assert.rejects(f.collect(), /Remote revision/);
  await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost,
    expectedNonce: f.task.nonce, expectedFingerprint: f.result.fingerprint, disposition: 'discarded', summary: 'Retain revision state.' }, { observe: f.observe }), /Remote revision/);
}));

test('receipted revision scope uses the frozen aggregate slice/attempt; direct run still requires real containment', () => fixture(async f => {
  await f.admit();
  assert.equal(await scopedRun(f.runtimePath, f.task.id, f.request.attempt), 23); // fake recorder, never systemd
  const args = JSON.parse(await readFile(join(f.runtime.home, 'scope-argv.json')));
  assert.ok(args.includes(`pi-delegate-${f.task.id}-${f.request.attempt}.scope`));
  assert.equal(args[args.indexOf('--slice') + 1], 'pi-delegates.slice');
  assert.deepEqual(args.slice(-4), ['--inside', f.runtimePath, f.task.id, f.request.attempt]);
  await assert.rejects(run(f.runtimePath, f.task.id, f.request.attempt), /Worker scope evidence unavailable/);
  await absent(join(f.directory, 'started.json'));
}));

test('requires admission opt-in in the original runtime, not a later flag upgrade', () => fixture(async f => {
  await assert.rejects(f.admit()); await absent(f.permanent);
  const runtime = JSON.parse(await readFile(f.runtimePath, 'utf8')); runtime.remoteRevisionAdmissionProtocol = 1;
  await writeFile(f.runtimePath, JSON.stringify(runtime)); await assert.rejects(f.admit());
  assert.equal(adds(f), 0); await absent(f.permanent);
}, false));

test('preflight rejects wrong identity/fingerprint/nonce, changed source, active original job and unsupported extra fields without claiming', () => fixture(async f => {
  for (const change of [r => { r.expectedHost.id = 'foreign'; }, r => { r.attempt = randomUUID(); }, r => { r.expectedPreparationNonce = randomUUID(); },
    r => { r.expectedFingerprint = '0'.repeat(64); }, r => { r.nonce = f.task.nonce; }, r => { r.nonce = r.expectedPreparationNonce; },
    r => { r.model = 'guess'; }]) { const req = structuredClone(f.request); change(req); await assert.rejects(f.admit(req)); }
  for (const phase of ['RUNNING', 'QUEUED', 'LOCKED', 'UNKNOWN', 'ADMISSION_UNKNOWN']) { f.rows[0].phase = phase; await assert.rejects(f.admit()); }
  f.rows[0].phase = 'EXITED'; await writeFile(join(f.task.worktree, 'source.txt'), 'concurrent edit');
  await assert.rejects(f.admit(), e => e.code === 'STALE_SOURCE');
  assert.equal(adds(f), 0); await absent(f.permanent);
}));

test('cancellation before claim leaves preparation intact and no new admission fence; caller input is copied', () => fixture(async f => {
  await assert.rejects(f.admit(f.request, { guard: () => { throw new Error('cancel'); } }));
  await absent(f.permanent); await absent(join(f.runtime.state, '.locks', `nonce-${f.request.nonce}`));
  const nonce = f.request.nonce;
  const result = await f.admit(f.request, { guard: () => { f.request.nonce = randomUUID(); } });
  assert.equal(result.nonce, nonce); assert.equal(adds(f), 1);
}));

test('concurrent controllers admit at most one worker', () => fixture(async f => {
  const results = await Promise.allSettled([f.admit(), f.admit()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.equal(adds(f), 1); assert.equal(enqueues(f), 1);
}));

test('nonce collision burns permanent admission claim; scratch loss does not authorize another add', () => fixture(async f => {
  await reserveAdmissionNonce(f.runtime, f.request.nonce);
  await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
  let inspection = await f.inspect(); assert.equal(inspection.recordStage, 'CLAIM_RECORDED'); assert.equal(inspection.phase, 'ADMISSION_UNKNOWN');
  assert.equal(inspection.runtimeMatches, null); assert.equal(adds(f), 0);
  await rm(f.task.directory, { recursive: true }); inspection = await f.inspect(); assert.equal(inspection.admission, 'UNCERTAIN');
  await assert.rejects(f.admit({ ...f.request, nonce: randomUUID() })); assert.equal(adds(f), 0); await absent(f.task.directory);
}));

test('lost add reply leaves intent and stashed job; inspection never enqueues or permits worker launch/replay', () => fixture(async f => {
  const add = f.backend.add; f.backend.add = async (...args) => { await add(...args); throw new Error('lost add reply'); };
  await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
  const inspected = await f.inspect(); assert.equal(inspected.recordStage, 'INTENT_RECORDED'); assert.equal(inspected.phase, 'STASHED');
  assert.equal(inspected.admission, 'UNCERTAIN'); assert.equal(inspected.receiptVerified, false);
  await assert.rejects(f.launch()); await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(adds(f), 1); assert.equal(enqueues(f), 0); await absent(join(f.directory, RECEIPT));
}));

test('lost enqueue reply retains receipt and permits exact authorized worker but not replay or fabricated completion', () => fixture(async f => {
  const enqueue = f.backend.enqueue; f.backend.enqueue = async id => { await enqueue(id); throw new Error('lost enqueue reply'); };
  await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
  const inspected = await f.inspect(); assert.equal(inspected.recordStage, 'RECEIPT_RECORDED'); assert.equal(inspected.phase, 'QUEUED');
  assert.equal(inspected.admission, 'UNCERTAIN'); assert.equal(inspected.receiptVerified, true);
  assert.equal((await f.launch()).nonce, f.request.nonce); await absent(join(f.directory, COMPLETE));
  await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED'); assert.equal(adds(f), 1); assert.equal(enqueues(f), 1);
}));

test('source drift after add retains stashed receipt and forbids enqueue or launch', () => fixture(async f => {
  const add = f.backend.add; f.backend.add = async (...args) => { const id = await add(...args); await writeFile(join(f.task.worktree, 'source.txt'), 'drift after add'); return id; };
  await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
  assert.equal((await f.inspect()).recordStage, 'RECEIPT_RECORDED'); assert.equal(enqueues(f), 0);
  await assert.rejects(f.launch(), e => e.code === 'STALE_SOURCE'); await assert.rejects(f.admit());
}));

test('changed runtime/brief/plan/initial manifest and missing submission/fences cannot launch an admitted revision', () => fixture(async f => {
  await f.admit();
  await assert.rejects(assertAdmissionLaunch(f.task, f.runtimePath, { ...f.runtime, workerSlice: 'unsealed.slice' }, f.request.attempt));
  for (const [path, mutate] of [[f.runtimePath, text => JSON.stringify({ ...JSON.parse(text), workerSlice: 'changed.slice' })],
    [join(f.directory, 'brief.md'), text => text + 'changed'], [join(f.directory, 'attempt.json'), text => JSON.stringify({ ...JSON.parse(text), model: 'guess' })],
    [join(f.task.directory, 'task.json'), text => JSON.stringify({ ...JSON.parse(text), model: 'guess' })],
    [join(f.task.directory, 'brief.md'), text => text + 'changed original'],
    [f.task.execution.policy.path, text => text + '\n'],
    [join(f.directory, 'submission.json'), () => JSON.stringify({ nonce: randomUUID() })]]) {
    const bytes = await readFile(path); await writeFile(path, mutate(bytes.toString())); await assert.rejects(f.launch()); await writeFile(path, bytes);
  }
  const submission = join(f.directory, 'submission.json'), bytes = await readFile(submission); await rm(submission); await assert.rejects(f.launch()); await writeFile(submission, bytes, { mode: 0o600 });
  await rm(join(f.runtime.state, '.locks', `nonce-${f.request.nonce}`)); await assert.rejects(f.launch()); await assert.rejects(f.inspect());
}));

test('absence/UNKNOWN/KILLED are evidence only, not success or authorization to repeat; replaced/duplicate receipts refuse', () => fixture(async f => {
  await f.admit(); const row = f.rows[1]; delete row.exitCode;
  for (const phase of ['UNKNOWN', 'KILLED', 'LOCKED']) { row.phase = phase; const seen = await f.inspect(); assert.equal(seen.phase, phase); assert.equal(seen.exitCode, undefined); }
  f.rows.pop(); const missing = await f.inspect(); assert.equal(missing.phase, 'ABSENT'); assert.equal(missing.exitCode, undefined);
  await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED'); f.rows.push(row);
  row.id = 99; await assert.rejects(f.inspect()); row.id = 43;
  f.rows.push({ ...row }); await assert.rejects(f.inspect()); assert.equal(adds(f), 1); assert.equal(enqueues(f), 1);
}));

test('partial/corrupt admission evidence and erased mutable records never make a permanent claim reusable', () => fixture(async f => {
  await f.admit();
  for (const name of [INTENT, RECEIPT, COMPLETE]) {
    const path = join(f.directory, name), original = await readFile(path); await writeFile(path, 'null');
    await assert.rejects(f.inspect()); await assert.rejects(f.launch()); await writeFile(path, original);
  }
  for (const name of [INTENT, RECEIPT, COMPLETE, 'submission.json']) await rm(join(f.directory, name));
  assert.equal((await f.inspect()).recordStage, 'CLAIM_RECORDED'); await assert.rejects(f.launch());
  await assert.rejects(f.admit({ ...f.request, nonce: randomUUID() }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(adds(f), 1);
}));

for (const drift of ['QUEUED', 'RUNNING', 'LOCKED', 'KILLED', 'duplicate', 'references']) {
  test(`receipt row ${drift} before enqueue cannot be hidden by the original-idle check`, () => fixture(async f => {
    const tasks = f.backend.tasks; let altered = false;
    f.backend.tasks = async (...args) => {
      const rows = await tasks(...args);
      const receipted = await lstat(join(f.directory, RECEIPT)).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
      if (receipted && !altered) {
        altered = true;
        if (drift === 'duplicate') rows.push({ ...rows[1] });
        else if (drift === 'references') rows[1].references = [];
        else rows[1].phase = drift;
      }
      return rows;
    };
    await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
    assert.equal(altered, true); assert.equal(adds(f), 1); assert.equal(enqueues(f), 0);
    await absent(join(f.directory, COMPLETE)); await assert.rejects(f.admit());
  }));
}

for (const corruption of ['runtime', 'manifest', 'admission-claim', 'admission-intent', 'initial-active']) {
  test(`post-add ${corruption} drift refuses enqueue and retains one stashed submission`, () => fixture(async f => {
    const add = f.backend.add;
    f.backend.add = async (...args) => {
      const id = await add(...args);
      if (corruption === 'runtime') {
        const runtime = JSON.parse(await readFile(f.runtimePath)); runtime.workerSlice = 'changed.slice'; await writeFile(f.runtimePath, JSON.stringify(runtime));
      } else if (corruption === 'manifest') {
        const path = join(f.task.directory, 'task.json'), task = JSON.parse(await readFile(path)); task.thinking = 'high'; await writeFile(path, JSON.stringify(task));
      } else if (corruption === 'admission-claim') await rm(f.permanent);
      else if (corruption === 'admission-intent') await writeFile(join(f.directory, INTENT), 'null');
      else f.rows[0].phase = 'RUNNING';
      return id;
    };
    await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
    assert.equal(adds(f), 1); assert.equal(enqueues(f), 0); assert.equal(f.rows[1].phase, 'STASHED');
    if (corruption !== 'initial-active') await assert.rejects(f.launch());
    if (corruption === 'admission-claim') {
      assert.equal((await inspectRemoteRevision(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost })).workerAdmitted, null);
    }
  }));
}
