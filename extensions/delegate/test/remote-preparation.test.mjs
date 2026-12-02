// Private temporary source/remote roots, real Git/fsync/locks, fake admission.
// Never contact SSH, a model, Pueue or a real execution/deployment service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sourceFixture, executable } from './source-transfer-fixture.mjs';
import { environmentFixture } from './environment-fixture.mjs';
import { prepareRemoteSource, inspectPreparation } from '../remote-preparation.mjs';
import { currentExecutionHost } from '../execution-host.mjs';
import { digest, json, snapshot, prepareRevision, assertWorktree, writeTask } from '../core.mjs';
import { assertPreparationReady, preparationRecord, preparationClaimName, PREP_INTENT, PREP_COMPLETE } from '../preparation-records.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { assertAdmissionLaunch } from '../admission-records.mjs';
import { loadWorkspace, cleanupWorkspace, assertWorkspaceIdle } from '../workspace.mjs';
import { withTaskLock, withAdmissionLock } from '../lock.mjs';
import { SOURCE_LIMITS, validateSourceSnapshot } from '../source-transfer.mjs';

async function fixture(fn) {
  return sourceFixture(async source => {
    const home = join(source.dir, 'remote'); await mkdir(home, { mode: 0o700 });
    const root = join(home, 'sources'); await mkdir(root, { mode: 0o700 });
    const policyPath = join(home, 'policy.json'), policyText = JSON.stringify({ version: 1, operator: 'fixture', settings: {} });
    await writeFile(policyPath, policyText, { mode: 0o600 });
    const policy = { path: policyPath, sha256: digest(policyText) };
    const runtime = { git: source.runtime.git, flock: executable('flock'), node: process.execPath, pi: '/fixture/pi', claude: '/fixture/claude',
      ssh: '/fixture/ssh', home, state: join(home, 'state'), launcher: '/fixture/launcher', path: process.env.PATH,
      disposableProtocol: 1, containmentProtocol: 1, revisionProtocol: 1, systemdRun: '/fixture/systemd-run', executionHostId: 'fixture-remote',
      remoteAdmissionProtocol: 1, remotePreparationProtocol: 1, remoteSourceRoot: root, workerSlice: 'pi-delegates.slice',
      profiles: { fixture: { command: '/fixture/check', args: ['{targets}'], prepared: { path: '/fixture/prepared.json', sha256: 'f'.repeat(64) } } } };
    Object.assign(runtime, environmentFixture(runtime, '/fixture/worker')); runtime.environmentProtocol = 2;
    for (const e of Object.values(runtime.environments)) Object.assign(e, { policy,
      checkLauncher: e.capabilities.checks ? '/fixture/check-launcher' : null,
      isolation: { filesystem: 'operator-allowlist', network: 'worker-host/check-none', credentials: 'access-lease-or-none' },
      routes: { pi: ['fixture/model'], claude: ['claude-sonnet-4-6'] } });
    await mkdir(runtime.state, { mode: 0o700 });
    const runtimePath = join(home, 'runtime.json'), namespace = randomUUID();
    const writeRuntime = () => writeFile(runtimePath, JSON.stringify(runtime), { mode: 0o600 }); await writeRuntime();
    const input = { task: randomUUID(), nonce: randomUUID(), expectedHost: await currentExecutionHost(runtime), source: source.source,
      plan: { environment: 'source-review', backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Read temporary fixture only.', checks: [] }, owner: { session: randomUUID(), name: 'Fixture controller' } };
    const observe = async () => ({ namespace, tasks: [] });
    await fn({ ...source, runtime, runtimePath, root, namespace, input, writeRuntime, observe,
      prepare: (req = input, options = {}) => prepareRemoteSource(runtimePath, req, { namespace, ...options }),
      inspect: (req = { task: input.task, expectedHost: input.expectedHost }) => inspectPreparation(runtimePath, req) });
  });
}

test('private shallow import preserves the exact baseline, registered identity and frozen runtime without inherited Git configuration/history', () => fixture(async f => {
  const localIndex = await readFile(join(f.repo, '.git', 'index'));
  const result = await f.prepare(); assert.equal(result.preparation, 'PREPARED'); assert.equal(result.accepted, false); assert.equal(result.admissionRequired, true);
  const task = await loadWorkspace(f.runtime, f.input.task);
  await assertWorktree(task, f.runtime, true); await assertPreparationReady(task, f.runtime, f.runtimePath);
  assert.equal(await readFile(join(task.worktree, 'source.txt'), 'utf8'), 'working\r\n');
  assert.deepEqual(await readFile(join(task.worktree, 'binary')), Buffer.from([0, 255, 5, 0]));
  assert.equal(await readFile(join(task.worktree, 'ignored-tracked'), 'utf8'), 'staged ignored new\n');
  await assert.rejects(readFile(join(task.worktree, 'deleted')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(task.worktree, 'cache', 'secret')), { code: 'ENOENT' });
  await assert.rejects(readFile(f.trap), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), localIndex);
  const git = (...args) => execFileSync(f.runtime.git, ['-C', task.repo, ...args], { encoding: 'utf8' });
  assert.equal(git('rev-list', '--count', task.base).trim(), '2');
  assert.throws(() => git('cat-file', '-e', f.ancestor), /Command failed/);
  assert.equal(git('remote', '-v'), '');
  assert.doesNotMatch(await readFile(join(task.repo, '.git', 'config'), 'utf8'), /filter\.trap|credential|include|sshCommand|origin/);
  assert.deepEqual(await readdir(join(task.repo, '.git', 'hooks')).catch(e => { if (e.code === 'ENOENT') return []; throw e; }), []);
  const inspection = await f.inspect();
  assert.equal(inspection.recordStage, 'PREPARATION_RECORDED'); assert.equal(inspection.runtimeMatches, true); assert.equal(inspection.recovery, 'INSPECT_ONLY');
  assert.equal(inspection.nonce, f.input.nonce); assert.equal(inspection.sourceFingerprint, f.source.fingerprint);
  await assert.rejects(assertAdmissionLaunch(task, f.runtimePath, f.runtime), /requires explicit one-shot admission/);
  await assert.rejects(prepareRevision(task, {}, f.runtime), /future remote revision API/);
  await assert.rejects(cleanupWorkspace(f.runtime, { task: task.id, disposition: 'discarded', summary: 'Must retain full private source repository.' }, {}, f.observe), /dedicated cleanup/);
  await assert.rejects(f.prepare(), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(f.prepare({ ...f.input, nonce: randomUUID() }), e => e.code === 'ALREADY_CLAIMED');
  assert.deepEqual(await readdir(f.root), [f.input.task, f.input.task + '.worktrees']);
}));

test('named Pi owner sessions are descriptive metadata; task, nonce and namespace IDs remain UUIDs', () => fixture(async f => {
  const session = 'tb-815105884b414450a18ab39444cbdc98-explain';
  const owner = { session, name: 'Taskboard explanation session' };
  for (const patch of [{ task: session }, { nonce: session }, { owner: { session: 'bad/path' } }, { owner: { session, file: '/never-transferred/session' } }]) {
    await assert.rejects(f.prepare({ ...f.input, owner, ...patch }), error => error.code === 'INVALID_INPUT');
  }
  await assert.rejects(f.prepare({ ...f.input, owner }, { namespace: session }), error => error.code === 'INVALID_INPUT');
  assert.deepEqual(await readdir(f.root), []);
  await f.prepare({ ...f.input, owner });
  const task = await loadWorkspace(f.runtime, f.input.task);
  assert.deepEqual(task.owner, owner);
  await assertPreparationReady(task, f.runtime, f.runtimePath);
}));

test('prepared source can enter the existing one-shot admission API with a distinct admission nonce; no real worker executes', () => fixture(async f => {
  await f.prepare(); const task = await loadWorkspace(f.runtime, f.input.task);
  let row, adds = 0, enqueues = 0;
  const backend = { config: { namespace: f.namespace, home: f.runtime.home }, check: async () => {}, delegateGroup: async () => {},
    tasks: async () => row ? [row] : [], add: async () => { adds++; row = { id: 42, created: new Date().toISOString(), phase: 'STASHED',
      references: [task.id], label: `pi:${f.namespace}:${nonce}` }; return 42; }, enqueue: async () => { enqueues++; row.phase = 'QUEUED'; } };
  const nonce = randomUUID();
  const result = await admitPreparedTask(f.runtimePath, { task: task.id, attempt: null, nonce, expectedHost: task.executionHost, expectedFingerprint: await snapshot(task, f.runtime) }, { backend });
  assert.equal(result.admission, 'CONFIRMED'); assert.equal(adds, 1); assert.equal(enqueues, 1);
  const admitted = await loadWorkspace(f.runtime, task.id);
  await assertAdmissionLaunch(admitted, f.runtimePath, f.runtime); await assertPreparationReady(admitted, f.runtime, f.runtimePath);
  assert.equal((await f.inspect()).preparation, 'PREPARED');
}));

test('readback does not double-count a large valid dirty baseline as both original HEAD and final source', () => fixture(async f => {
  const source = structuredClone(f.source), id = source.head.files.find(e => e.path === 'source.txt').blob;
  source.baseline = Array.from({ length: SOURCE_LIMITS.entries / 2 + 1 }, (_, i) => ({ path: `file-${String(i).padStart(5, '0')}`, mode: '100644', blob: id }));
  const needed = new Set([...source.head.files, ...source.baseline].map(e => e.blob)); source.blobs = source.blobs.filter(b => needed.has(b.oid));
  const { fingerprint: _fingerprint, ...content } = source; source.fingerprint = digest(JSON.stringify(content));
  validateSourceSnapshot(source);
  const result = await f.prepare({ ...f.input, source }); assert.equal(result.preparation, 'PREPARED');
  const task = await loadWorkspace(f.runtime, f.input.task); await assertWorktree(task, f.runtime, true);
  assert.equal((await readdir(task.worktree)).length, source.baseline.length + 1); // plus .git pointer
}));

test('canonical source/plan/owner/identity copies cannot be changed by a caller after preflight', () => fixture(async f => {
  const id = f.input.task, nonce = f.input.nonce, fingerprint = f.input.source.fingerprint, owner = f.input.owner.session;
  const result = await f.prepare(f.input, { guard: () => {
    f.input.task = randomUUID(); f.input.nonce = randomUUID(); f.input.owner.session = randomUUID();
    f.input.plan.model = 'fixture/unapproved'; f.input.source.fingerprint = '0'.repeat(64); f.input.source.baseline.length = 0;
  } });
  assert.equal(result.task, id); assert.equal(result.nonce, nonce); assert.equal(result.sourceFingerprint, fingerprint);
  const task = await loadWorkspace(f.runtime, id); assert.equal(task.model, 'fixture/model'); assert.equal(task.owner.session, owner);
}));

test('implementation with the explicit Claude route preserves the selected backend/environment without any model execution', () => fixture(async f => {
  const req = { ...f.input, plan: { ...f.input.plan, environment: 'implementation', backend: 'claude', model: 'claude-sonnet-4-6', thinking: 'medium' } };
  await f.prepare(req); const task = await loadWorkspace(f.runtime, req.task);
  assert.equal(task.environment, 'implementation'); assert.equal(task.backend, 'claude'); assert.equal(task.model, req.plan.model); assert.equal(task.thinking, 'medium');
}));

test('concurrent same-task preparation never creates a second repository/worktree or changes the retained source', () => fixture(async f => {
  const results = await Promise.allSettled([f.prepare(), f.prepare()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.deepEqual(await readdir(f.root), [f.input.task, f.input.task + '.worktrees']);
  assert.equal((await f.inspect()).preparation, 'PREPARED');
}));

test('crashes/failures during Git import retain uncertain evidence and never resume or recreate on repeated requests', async () => {
  for (const stage of ['init', 'hash-object', 'worktree']) await fixture(async f => {
    const wrapper = join(f.dir, 'failing-git');
    await writeFile(wrapper, `#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process');const args=process.argv.slice(2);if(args.includes(${JSON.stringify(stage)})){process.exitCode=77;}else{const r=cp.spawnSync(${JSON.stringify(f.runtime.git)},args,{input:args.includes('--stdin')||args.some(a=>a.startsWith('--batch'))?fs.readFileSync(0):undefined,env:process.env});process.stdout.write(r.stdout||'');process.exitCode=r.status??1;}\n`, { mode: 0o700 });
    f.runtime.git = wrapper; await f.writeRuntime();
    await assert.rejects(f.prepare(), e => e.code === 'PREPARATION_UNKNOWN');
    const inspection = await f.inspect(); assert.equal(inspection.preparation, 'UNCERTAIN'); assert.equal(inspection.recordStage, 'INTENT_RECORDED');
    assert.equal(inspection.nonce, f.input.nonce); assert.equal(inspection.recovery, 'INSPECT_ONLY');
    assert.equal(inspection.runtimeMatches, true);
    await assert.rejects(f.prepare(), e => e.code === 'ALREADY_CLAIMED');
    await assert.rejects(readFile(join(f.runtime.state, f.input.task, PREP_COMPLETE)), { code: 'ENOENT' });
    if (stage === 'worktree') await assert.rejects(loadWorkspace(f.runtime, f.input.task));
  });
});

test('a permanent claim without intent remains inspectable and blocks replay even before nonce reservation', () => fixture(async f => {
  await withAdmissionLock(f.runtime, () => withTaskLock(f.runtime, f.input.task, false, async () => {
    await preparationRecord(join(f.runtime.state, '.locks'), preparationClaimName(f.input.task), {
      version: 1, task: f.input.task, nonce: f.input.nonce, host: f.input.expectedHost, requestHash: 'a'.repeat(64), recordedAt: new Date().toISOString() });
  }));
  const inspection = await f.inspect(); assert.equal(inspection.preparation, 'UNCERTAIN'); assert.equal(inspection.recordStage, 'CLAIM_RECORDED');
  assert.equal(inspection.nonceReserved, false); assert.equal(inspection.runtimeMatches, null);
  await assert.rejects(f.prepare(), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(f.inspect({ task: f.input.task, expectedHost: f.input.expectedHost, nonce: randomUUID() }), e => e.code === 'UNAVAILABLE');
}));

test('changed/missing bindings and policy/runtime drift never authorize launch, admission, idle handoff or reconstruction', async () => {
  for (const mode of ['marker', 'task', 'annotation', 'nonce-fence', 'runtime', 'claim-null', 'intent-null']) await fixture(async f => {
    await f.prepare(); const task = await loadWorkspace(f.runtime, f.input.task);
    if (mode === 'marker') await rm(join(task.directory, PREP_COMPLETE));
    if (mode === 'task') await writeTask({ ...task, model: 'fixture/other' });
    if (mode === 'annotation') { const changed = { ...task }; delete changed.remotePreparation; await writeTask(changed); }
    if (mode === 'nonce-fence') await rm(join(f.runtime.state, '.locks', `nonce-${f.input.nonce}`));
    if (mode === 'runtime') { f.runtime.workerSlice = 'other.slice'; await f.writeRuntime(); }
    if (mode === 'claim-null') await writeFile(join(f.runtime.state, '.locks', preparationClaimName(task.id)), 'null');
    if (mode === 'intent-null') await writeFile(join(task.directory, PREP_INTENT), 'null');
    const current = await json(join(task.directory, 'task.json'));
    await assert.rejects(assertAdmissionLaunch(current, f.runtimePath, f.runtime));
    if (mode === 'runtime') assert.equal((await f.inspect()).runtimeMatches, false);
    else {
      if (mode === 'marker') assert.equal((await f.inspect()).preparation, 'UNCERTAIN');
      else await assert.rejects(f.inspect(), e => e.code === 'UNAVAILABLE');
      await assert.rejects(loadWorkspace(f.runtime, task.id));
      await assert.rejects(assertWorkspaceIdle(current, f.runtime, f.observe));
    }
    await assert.rejects(f.prepare(), e => e.code === 'ALREADY_CLAIMED');
  });
});

test('preflight refuses malformed payload/route/host/root and cancellation before claiming', async () => {
  for (const mode of ['payload', 'route', 'host', 'no-opt-in', 'no-slice', 'root-symlink', 'overlap', 'canceled']) await fixture(async f => {
    const input = structuredClone(f.input);
    if (mode === 'payload') input.source.fingerprint = '0'.repeat(64);
    if (mode === 'route') input.plan.model = 'fixture/unapproved';
    if (mode === 'host') input.expectedHost.id = 'foreign';
    if (mode === 'no-opt-in') { delete f.runtime.remotePreparationProtocol; await f.writeRuntime(); }
    if (mode === 'no-slice') { delete f.runtime.workerSlice; await f.writeRuntime(); }
    if (mode === 'root-symlink') { const alias = join(f.runtime.home, 'alias'); await symlink(f.root, alias); f.runtime.remoteSourceRoot = alias; await f.writeRuntime(); }
    if (mode === 'overlap') { f.runtime.remoteSourceRoot = f.runtime.state; await f.writeRuntime(); }
    await assert.rejects(f.prepare(input, mode === 'canceled' ? { guard: () => { throw new Error('canceled'); } } : {}));
    await assert.rejects(readFile(join(f.runtime.state, '.locks', preparationClaimName(f.input.task))), { code: 'ENOENT' });
    assert.deepEqual(await readdir(f.root), []);
  });
});

test('permanent task fences survive loss/removal of all temporary source/result data and forbid task-ID reuse', () => fixture(async f => {
  await f.prepare();
  const task = await loadWorkspace(f.runtime, f.input.task);
  await rm(task.repo + '.worktrees', { recursive: true }); await rm(task.repo, { recursive: true }); await rm(task.directory, { recursive: true });
  const inspected = await f.inspect(); assert.equal(inspected.preparation, 'UNCERTAIN'); assert.equal(inspected.recordStage, 'CLAIM_RECORDED');
  await assert.rejects(f.prepare({ ...f.input, nonce: randomUUID() }), e => e.code === 'ALREADY_CLAIMED');
  assert.deepEqual(await readdir(f.root), []);
}));

test('nonce reuse burns the second task claim but never prepares a second source or changes the first', () => fixture(async f => {
  await f.prepare(); const second = { ...f.input, task: randomUUID() };
  await assert.rejects(f.prepare(second), e => e.code === 'PREPARATION_UNKNOWN');
  const inspected = await f.inspect({ task: second.task, expectedHost: second.expectedHost });
  assert.equal(inspected.preparation, 'UNCERTAIN'); assert.equal(inspected.recordStage, 'CLAIM_RECORDED');
  assert.equal((await f.inspect()).preparation, 'PREPARED');
  await assert.rejects(f.prepare({ ...second, nonce: randomUUID() }), e => e.code === 'ALREADY_CLAIMED');
  assert.deepEqual(await readdir(f.root), [f.input.task, f.input.task + '.worktrees']);
}));
