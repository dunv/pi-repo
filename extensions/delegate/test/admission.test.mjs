// Real Git/locks/durable files, fake Pueue only. Never enqueue a real worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Backend } from '../../pueue/backend.ts';
import { prepare, snapshot, json, digest, writeTask, prepareRevision } from '../core.mjs';
import { environmentFixture } from './environment-fixture.mjs';
import { admitPreparedTask, inspectAdmission } from '../admission.mjs';
import { INTENT, RECEIPT, COMPLETE, durableRecord, admissionRecords, admissionGroup, admissionPlanHash, assertAdmissionLaunch, reserveAdmissionNonce, admissionBriefHash } from '../admission-records.mjs';
import { withTaskLock, withAdmissionLock } from '../lock.mjs';
import { assertWorkspaceIdle, cleanupWorkspace } from '../workspace.mjs';
import { scopedRun } from '../scope.mjs';
import { dispatchHostRequest, handleHostInput } from '../host-runner.mjs';
import { HOST_PROTOCOL, validateRequest, validateResponse } from '../host-protocol.mjs';
import { requestHost } from '../host-client.mjs';

const executable = name => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'delegate-admission-')), repo = join(dir, 'repo');
  try {
    const git = executable('git'); execFileSync(git, ['init', '-q', repo]);
    await writeFile(join(repo, 'source.txt'), 'baseline\n'); execFileSync(git, ['-C', repo, 'add', '.']);
    execFileSync(git, ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', 'commit', '-qm', 'fixture']);
    const policyPath = join(dir, 'policy.json'), policyText = JSON.stringify({ version: 1, operator: 'fixture', settings: {} });
    await writeFile(policyPath, policyText, { mode: 0o600 });
    const policy = { path: policyPath, sha256: digest(policyText) };
    const runtime = { git, flock: executable('flock'), node: process.execPath, pi: '/fixture/pi', claude: '/fixture/claude',
      ssh: '/fixture/ssh', home: dir, state: join(dir, 'state'), launcher: '/fixture/launcher', path: process.env.PATH,
      disposableProtocol: 1, containmentProtocol: 1, revisionProtocol: 1, systemdRun: '/fixture/systemd-run', executionHostId: 'fixture-host',
      remoteAdmissionProtocol: 1, workerSlice: 'pi-delegates.slice', profiles: { fixture: { command: '/fixture/check', args: ['{targets}'],
        prepared: { path: '/fixture/prepared.json', sha256: 'f'.repeat(64) } } } };
    Object.assign(runtime, environmentFixture(runtime, '/fixture/worker'));
    runtime.environmentProtocol = 2;
    for (const e of Object.values(runtime.environments)) Object.assign(e, { policy,
      checkLauncher: e.capabilities.checks ? '/fixture/check-launcher' : null,
      isolation: { filesystem: 'operator-allowlist', network: 'worker-host/check-none', credentials: 'access-lease-or-none' },
      routes: { pi: ['fixture/model', 'fixture/other-model'], claude: ['claude-sonnet-4-6'] } });
    const namespace = randomUUID(), who = { session: randomUUID(), file: join(dir, 'parent-session') };
    await writeFile(who.file, 'parent');
    const spec = { repo, namespace, environment: 'source-review', model: 'fixture/model', thinking: 'low', checks: [], brief: 'Read fixture only.' };
    const task = await prepare(spec, runtime, who), tasks = new Map([[task.worktree, task]]), runtimePath = join(dir, 'runtime.json');
    const writeRuntime = async () => writeFile(runtimePath, JSON.stringify(runtime), { mode: 0o600 }); await writeRuntime();
    const input = { task: task.id, attempt: null, nonce: randomUUID(), expectedHost: task.executionHost, expectedFingerprint: await snapshot(task, runtime) };
    const groups = {}, rows = {}, calls = []; let next = 41, fail, hook;
    const backend = new Backend({ binary: '/fixture/pueue', config: '/fixture/pueue.yml', data: join(dir, 'backend'), namespace, home: dir, path: process.env.PATH }, async args => {
      calls.push([...args]);
      if (args.includes('--version')) return 'pueue 4.0.4';
      if (args[0] === 'group' && args[1] === '--json') return JSON.stringify(groups);
      if (args[0] === 'group' && args[1] === 'add') {
        groups[args.at(-1)] = { parallel_tasks: Number(args[3]), status: 'Running' };
        return `New group "${args.at(-1)}" has been created`;
      }
      if (args[0] === 'status') {
        if (fail === 'status-after-enqueue' && Object.values(rows).some(r => r.status.Queued)) throw new Error('SECRET_BACKEND');
        return JSON.stringify({ tasks: rows });
      }
      if (args[0] === 'add') {
        // Durable bindings must precede the first external workload mutation.
        const selected = tasks.get(args[args.indexOf('--working-directory') + 1]); assert.ok(selected);
        const intent = await json(join(selected.directory, INTENT));
        const nonce = args[args.indexOf('--label') + 1].split(':').at(-1);
        assert.equal(intent.nonce, nonce);
        assert.equal((await json(join(selected.directory, 'submission.json'))).nonce, nonce);
        assert.equal((await json(join(selected.directory, 'task.json'))).remoteAdmission, 1);
        if (hook) await hook('add', selected);
        if (fail === 'add-before') throw new Error('SECRET_BACKEND');
        const id = ++next;
        rows[id] = { id, created_at: new Date(1700000000000 + id).toISOString(), label: args[args.indexOf('--label') + 1],
          command: args.at(-1), path: args[args.indexOf('--working-directory') + 1], envs: { SECRET: 'NEVER_RETURN' }, status: { Stashed: {} } };
        if (fail === 'add-after') throw new Error('SECRET_BACKEND');
        return String(id);
      }
      if (args[0] === 'enqueue') {
        const selected = [...tasks.values()].find(t => rows[args[1]].path === t.worktree);
        assert.ok(await json(join(selected.directory, RECEIPT)));
        if (fail === 'enqueue-before') throw new Error('SECRET_BACKEND');
        rows[args[1]].status = fail === 'locked-after-enqueue' ? { Locked: { previous_status: { Queued: {} } } } : { Queued: {} };
        if (fail === 'enqueue-after') throw new Error('SECRET_BACKEND');
        return '';
      }
      throw new Error('Unexpected fake command');
    });
    const observe = async id => ({ namespace, tasks: await backend.tasks(id) });
    const another = async () => {
      const t = await prepare(spec, runtime, who); tasks.set(t.worktree, t);
      return { task: t, input: { ...input, task: t.id, nonce: randomUUID(), expectedHost: t.executionHost, expectedFingerprint: await snapshot(t, runtime) } };
    };
    await fn({ dir, repo, runtime, runtimePath, writeRuntime, policyPath, task, input, spec, who, groups, rows, calls, backend, observe, another,
      fail: value => { fail = value; }, hook: value => { hook = value; },
      admit: (value = input, guard) => admitPreparedTask(runtimePath, value, { backend, guard }),
      inspect: (value = { task: task.id, expectedHost: task.executionHost }) => inspectAdmission(runtimePath, value, { backend }) });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const count = (f, command) => f.calls.filter(args => args[0] === command).length;

async function seedIntent(f) {
  const intent = { version: 1, task: f.task.id, attempt: null, nonce: f.input.nonce, host: f.task.executionHost, namespace: f.task.namespace,
    runtime: { path: f.runtimePath, sha256: digest(await readFile(f.runtimePath)) }, fingerprint: f.input.expectedFingerprint,
    planHash: admissionPlanHash(f.task), briefHash: await admissionBriefHash(f.task), argv: [f.runtime.launcher, f.runtimePath, f.task.id], group: admissionGroup(f.task.namespace), recordedAt: new Date().toISOString() };
  await withAdmissionLock(f.runtime, () => reserveAdmissionNonce(f.runtime, f.input.nonce));
  await durableRecord(f.task.directory, INTENT, intent);
  return intent;
}

test('initial admission persists identity before add, stashes once, receipts before enqueue, and never replays', () => fixture(async f => {
  f.hook(async () => {
    await withAdmissionLock(f.runtime, async () => {}); // global released before queue I/O
    await assert.rejects(withTaskLock(f.runtime, f.task.id, false, async () => {}), /busy/);
  });
  const result = await f.admit();
  assert.equal(result.admission, 'CONFIRMED'); assert.equal(result.phase, 'QUEUED'); assert.equal(result.accepted, false);
  assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 1);
  assert.equal(f.groups[admissionGroup(f.task.namespace)].parallel_tasks, 2);
  const bound = await json(join(f.task.directory, 'task.json')), records = await admissionRecords(bound);
  assert.ok(records.complete); assert.equal(records.intent.nonce, f.input.nonce);
  await assertAdmissionLaunch(bound, f.runtimePath, f.runtime);
  assert.equal((await f.inspect()).receiptVerified, true);
  for (const nonce of [f.input.nonce, randomUUID()]) await assert.rejects(f.admit({ ...f.input, nonce }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 1);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|command|envs/);
}));

test('lost add/enqueue replies and unavailable post-enqueue status retain uncertainty without repeating mutations', async () => {
  for (const stage of ['add-before', 'add-after', 'enqueue-before', 'enqueue-after', 'status-after-enqueue', 'locked-after-enqueue']) await fixture(async f => {
    f.fail(stage);
    await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN' && !e.message.includes('SECRET'));
    const expectedEnqueue = stage.startsWith('add') ? 0 : 1;
    assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), expectedEnqueue);
    f.fail(undefined);
    const inspected = await f.inspect(); assert.equal(inspected.admission, 'UNCERTAIN');
    if (stage === 'add-before') assert.equal(inspected.phase, 'ADMISSION_UNKNOWN');
    if (stage === 'locked-after-enqueue') assert.equal(inspected.phase, 'LOCKED');
    await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED');
    assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), expectedEnqueue);
    const bound = await json(join(f.task.directory, 'task.json'));
    await assert.rejects(assertWorkspaceIdle(bound, f.runtime, f.observe), /Admission outcome is uncertain/);
    await assert.rejects(cleanupWorkspace(f.runtime, { task: f.task.id, disposition: 'discarded', summary: 'Must not delete uncertain work.' }, f.who, f.observe), /Admission outcome is uncertain/);
  });
});

test('durable intent is inspectable after death before manifest update; absence does not authorize cleanup or replay', () => fixture(async f => {
  await seedIntent(f);
  assert.equal((await json(join(f.task.directory, 'task.json'))).nonce, undefined);
  const observed = await f.inspect();
  assert.equal(observed.nonce, f.input.nonce); assert.equal(observed.phase, 'ADMISSION_UNKNOWN'); assert.equal(observed.runtimeMatches, true);
  await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED');
  await assert.rejects(assertWorkspaceIdle(f.task, f.runtime, f.observe), /uncertain/);
  assert.equal(count(f, 'add'), 0); assert.equal(count(f, 'enqueue'), 0);
}));

test('host admission lock prevents concurrent duplicate controllers; cancellation is checked only before intent', () => fixture(async f => {
  let entered, release;
  const ready = new Promise(r => { entered = r; }), wait = new Promise(r => { release = r; });
  f.hook(async () => { entered(); await wait; });
  const first = f.admit(); await ready;
  await assert.rejects(f.admit(), e => e.code === 'UNAVAILABLE');
  release(); await first;
  assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 1);
  await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED');
}));

test('distinct tasks can enqueue concurrently after durable fences; duplicate nonces remain reserved across cleanup', () => fixture(async f => {
  const second = await f.another();
  let entered, release;
  const ready = new Promise(r => { entered = r; }), wait = new Promise(r => { release = r; });
  f.hook(async (_stage, selected) => { if (selected.id === f.task.id) { entered(); await wait; } });
  const first = f.admit(); await ready;
  await assert.rejects(f.admit({ ...second.input, nonce: f.input.nonce }), e => e.code === 'ALREADY_CLAIMED');
  await f.admit(second.input);
  release(); await first;
  assert.equal(count(f, 'add'), 2); assert.equal(count(f, 'enqueue'), 2);
  assert.equal(f.calls.filter(args => args[0] === 'group' && args[1] === 'add').length, 1);
  f.rows[42].status = { Done: { result: 'Success' } }; f.rows[43].status = { Done: { result: 'Success' } };
  await cleanupWorkspace(f.runtime, { task: f.task.id, disposition: 'discarded', summary: 'Synthetic task.' }, f.who, f.observe);
  for (const key of Object.keys(f.rows)) delete f.rows[key];
  const third = await f.another();
  await assert.rejects(f.admit({ ...third.input, nonce: f.input.nonce }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(count(f, 'add'), 2);
}));

test('global admission lock excludes a different OS process without affecting unrelated task records', () => fixture(async f => {
  const code = `import {runtimeFrom} from ${JSON.stringify(new URL('../core.mjs', import.meta.url).href)};import {withAdmissionLock} from ${JSON.stringify(new URL('../lock.mjs', import.meta.url).href)};const r=await runtimeFrom(process.argv[1]);await withAdmissionLock(r,async()=>{process.stdout.write('locked\\n');await new Promise(resolve=>process.stdin.once('data',resolve));});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.runtimePath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  const ready = new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('close', () => reject(new Error('Lock fixture exited before readiness'))); });
  try {
    await ready;
    await assert.rejects(withAdmissionLock(f.runtime, async () => {}), /busy/);
    await assert.rejects(f.admit(), e => e.code === 'UNAVAILABLE');
    assert.equal(count(f, 'add'), 0);
  } finally { child.stdin.end('release\\n'); assert.equal(await exited, 0); }
}));

test('preflight rejects wrong host/source, changed policy, legacy opt-in and incompatible group without admission intent', async () => {
  for (const mode of ['host', 'source', 'policy', 'no-opt-in', 'no-slice', 'group', 'canceled']) await fixture(async f => {
    const req = structuredClone(f.input);
    if (mode === 'host') req.expectedHost.id = 'other';
    if (mode === 'source') req.expectedFingerprint = '0'.repeat(64);
    if (mode === 'policy') await writeFile(f.policyPath, '{}');
    if (mode === 'no-opt-in') { delete f.runtime.remoteAdmissionProtocol; await f.writeRuntime(); }
    if (mode === 'no-slice') { delete f.runtime.workerSlice; await f.writeRuntime(); }
    if (mode === 'group') f.groups[admissionGroup(f.task.namespace)] = { parallel_tasks: 3, status: 'Running' };
    await assert.rejects(f.admit(req, mode === 'canceled' ? () => { throw new Error('canceled'); } : undefined));
    assert.equal(count(f, 'add'), 0); assert.equal(count(f, 'enqueue'), 0);
    await assert.rejects(readFile(join(f.task.directory, INTENT)), { code: 'ENOENT' });
    if (mode === 'group') assert.equal(f.groups[admissionGroup(f.task.namespace)].parallel_tasks, 3);
  });
});

test('worker launch seals runtime and task model plan, and blocks accidental local revisions', () => fixture(async f => {
  await f.admit(); const bound = await json(join(f.task.directory, 'task.json'));
  await assert.rejects(assertAdmissionLaunch({ ...bound, model: 'fixture/other-model' }, f.runtimePath, f.runtime), /Invalid one-shot admission intent/);
  await assert.rejects(prepareRevision(bound, {}, f.runtime), /future remote revision API/);
  f.runtime.workerSlice = 'different.slice'; await f.writeRuntime();
  await assert.rejects(assertAdmissionLaunch(bound, f.runtimePath, f.runtime), /launch binding changed/);
  await assert.rejects(scopedRun(f.runtimePath, f.task.id), /launch binding changed/);
  const observed = await f.inspect(); assert.equal(observed.runtimeMatches, false);
}));

test('queued work after a lost enqueue reply can validate its receipt, while missing/corrupt bindings fail closed', async () => {
  await fixture(async f => {
    f.fail('enqueue-after'); await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
    const bound = await json(join(f.task.directory, 'task.json'));
    await assertAdmissionLaunch(bound, f.runtimePath, f.runtime);
    await assert.rejects(assertWorkspaceIdle(bound, f.runtime, f.observe), /uncertain/);
  });
  await fixture(async f => {
    f.fail('add-after'); await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
    const bound = await json(join(f.task.directory, 'task.json'));
    await assert.rejects(assertAdmissionLaunch(bound, f.runtimePath, f.runtime), /launch binding changed/);
  });
  await fixture(async f => {
    await f.admit(); const bound = await json(join(f.task.directory, 'task.json'));
    for (const name of [INTENT, RECEIPT, COMPLETE]) await rm(join(f.task.directory, name));
    await assert.rejects(assertAdmissionLaunch(bound, f.runtimePath, f.runtime), /no intent/);
    await assert.rejects(assertWorkspaceIdle(bound, f.runtime, f.observe), /no intent/);
  });
  await fixture(async f => {
    await writeFile(join(f.task.directory, INTENT), '{partial', { mode: 0o600 });
    await assert.rejects(f.admit(), e => e.code === 'UNAVAILABLE');
    await assert.rejects(f.inspect(), e => e.code === 'UNAVAILABLE');
    assert.equal(count(f, 'add'), 0);
  });
  await fixture(async f => {
    await f.admit(); const bound = await json(join(f.task.directory, 'task.json'));
    await rm(join(f.runtime.state, '.locks', `nonce-${f.input.nonce}`));
    await assert.rejects(assertAdmissionLaunch(bound, f.runtimePath, f.runtime), /ENOENT/);
    await assert.rejects(assertWorkspaceIdle(bound, f.runtime, f.observe), /ENOENT/);
  });
});

test('existing paused two-slot group is preserved; nonce collisions and backend-ID replacement never authorize work', async () => {
  await fixture(async f => {
    f.groups[admissionGroup(f.task.namespace)] = { parallel_tasks: 2, status: 'Paused' };
    await f.admit();
    assert.equal(f.groups[admissionGroup(f.task.namespace)].status, 'Paused');
    assert.equal(f.calls.some(args => args[0] === 'group' && args[1] === 'add'), false);
    f.rows[42].created_at = '2026-11-01T00:00:00Z';
    await assert.rejects(f.inspect(), e => e.code === 'UNAVAILABLE');
    assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 1);
  });
  await fixture(async f => {
    f.rows[42] = { id: 42, created_at: '2026-11-01T00:00:00Z', label: `pi:${f.task.namespace}:${f.input.nonce}`, command: 'unrelated', status: { Running: {} } };
    await assert.rejects(f.admit(), e => e.code === 'ALREADY_CLAIMED');
    assert.equal(count(f, 'add'), 0);
  });
});

test('brief contents are sealed both before enqueue and at worker startup', async () => {
  await fixture(async f => {
    f.hook(async () => { await writeFile(join(f.task.directory, 'brief.md'), 'Changed after claim'); });
    await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN');
    assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 0);
  });
  await fixture(async f => {
    await f.admit(); const bound = await json(join(f.task.directory, 'task.json'));
    await writeFile(join(f.task.directory, 'brief.md'), 'Changed after queue');
    await assert.rejects(assertAdmissionLaunch(bound, f.runtimePath, f.runtime), /launch binding changed/);
  });
});

test('same-source clone substitution is not a registered admission worktree', () => fixture(async f => {
  const clone = join(f.dir, 'substitute'), moved = join(f.dir, 'original-worker');
  execFileSync(f.runtime.git, ['clone', '-q', '--no-local', f.repo, clone]);
  execFileSync(f.runtime.git, ['-C', clone, 'checkout', '-qb', f.task.branch, f.task.base]);
  await rename(f.task.worktree, moved); await rename(clone, f.task.worktree);
  assert.equal(await snapshot(f.task, f.runtime), f.input.expectedFingerprint, 'identical bytes alone do not establish repository identity');
  await assert.rejects(f.admit(), e => e.code === 'UNAVAILABLE');
  assert.equal(count(f, 'add'), 0);
}));

test('normal cleanup preserves host lock metadata; interrupted closing cleanup can finish with partially removed records', async () => {
  for (const interrupted of [false, true]) await fixture(async f => {
    await f.admit(); f.rows[42].status = { Done: { result: 'Success' } };
    if (interrupted) {
      const task = await json(join(f.task.directory, 'task.json'));
      await assertWorkspaceIdle(task, f.runtime, f.observe);
      await writeTask({ ...task, closing: true });
      await assert.rejects(f.inspect(), e => e.code === 'UNAVAILABLE');
      await rm(join(task.directory, INTENT));
    }
    const result = await cleanupWorkspace(f.runtime, { task: f.task.id, disposition: 'discarded', summary: 'Synthetic queued worker never ran; retained evidence in test.' }, f.who, f.observe);
    assert.equal(result.archived, false);
    await assert.rejects(readFile(join(f.task.directory, 'task.json')), { code: 'ENOENT' });
    assert.ok((await readdir(join(f.runtime.state, '.locks'))).includes('.admission'));
    assert.equal(await readFile(f.who.file, 'utf8'), 'parent');
    await assert.rejects(f.admit()); assert.equal(count(f, 'add'), 1);
  });
});

const inspectRequest = f => ({ protocol: HOST_PROTOCOL, requestId: randomUUID(), operation: 'inspect-admission',
  task: f.task.id, expectedHost: f.task.executionHost });
const hostContext = f => ({ runtime: f.runtime, runtimePath: f.runtimePath, backend: f.backend });

test('wire inspection distinguishes durable stages from queue phases across all admission crash windows', async () => {
  for (const stage of ['intent', 'add-before', 'add-after', 'enqueue-before', 'enqueue-after', 'status-after-enqueue', 'locked-after-enqueue', 'complete']) await fixture(async f => {
    if (stage === 'intent') await seedIntent(f);
    else if (stage === 'complete') await f.admit();
    else { f.fail(stage); await assert.rejects(f.admit(), e => e.code === 'ADMISSION_UNKNOWN'); f.fail(undefined); }
    const before = { adds: count(f, 'add'), enqueues: count(f, 'enqueue'), manifest: await readFile(join(f.task.directory, 'task.json'), 'utf8') };
    const req = inspectRequest(f), reply = await dispatchHostRequest(req, hostContext(f));
    validateResponse(reply, req);
    const status = reply.result, complete = stage === 'complete', receipt = !['intent', 'add-before', 'add-after'].includes(stage);
    assert.equal(status.admission, complete ? 'CONFIRMED' : 'UNCERTAIN');
    assert.equal(status.recordStage, complete ? 'ADMISSION_RECORDED' : receipt ? 'RECEIPT_RECORDED' : 'INTENT_RECORDED');
    assert.equal(status.manifestBound, stage !== 'intent'); assert.equal(status.submissionBound, stage !== 'intent');
    assert.equal(status.recovery, 'INSPECT_ONLY'); assert.equal(status.accepted, false);
    assert.equal(status.nonce, f.input.nonce); assert.equal(status.runtimeMatches, true);
    if (['intent', 'add-before'].includes(stage)) { assert.equal(status.phase, 'ADMISSION_UNKNOWN'); assert.equal(status.id, undefined); }
    if (stage === 'locked-after-enqueue') assert.equal(status.phase, 'LOCKED');
    const pinned = { ...req, nonce: f.input.nonce };
    validateResponse(await dispatchHostRequest(pinned, hostContext(f)), pinned);
    assert.equal(count(f, 'add'), before.adds); assert.equal(count(f, 'enqueue'), before.enqueues);
    assert.equal(await readFile(join(f.task.directory, 'task.json'), 'utf8'), before.manifest);
    assert.doesNotMatch(JSON.stringify(reply), /SECRET|argv|runtime.json|worktree|briefHash/);
  });
});

test('inspection preserves absence, restored KILLED and terminal evidence without authorizing reconciliation', async () => {
  for (const complete of [false, true]) await fixture(async f => {
    if (!complete) f.fail('enqueue-after');
    if (complete) await f.admit(); else await assert.rejects(f.admit());
    f.fail(undefined);
    for (const status of [{ Done: { result: 'Killed' } }, { Done: { result: { Failed: 9 } } }, { Done: { result: 'Success' } }, { unknown: {} }]) {
      f.rows[42].status = status;
      const req = inspectRequest(f), reply = await dispatchHostRequest(req, hostContext(f));
      validateResponse(reply, req);
      assert.equal(reply.result.admission, complete ? 'CONFIRMED' : 'UNCERTAIN');
      assert.equal(reply.result.recovery, 'INSPECT_ONLY');
      if (status.Done?.result === 'Killed') { assert.equal(reply.result.phase, 'KILLED'); assert.equal(reply.result.exitCode, undefined); }
    }
    delete f.rows[42];
    const req = inspectRequest(f), reply = await dispatchHostRequest(req, hostContext(f));
    validateResponse(reply, req);
    assert.equal(reply.result.phase, complete ? 'ABSENT' : 'ADMISSION_UNKNOWN');
    assert.equal(reply.result.receiptVerified, false); assert.equal(reply.result.exitCode, undefined);
    assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 1);
  });
});

test('inspection fails closed on corrupt manifest/submission bindings and unavailable backend', async () => {
  for (const mode of ['nonce', 'annotation', 'submission-missing', 'submission-wrong', 'submission-extra', 'backend']) await fixture(async f => {
    await f.admit();
    const task = await json(join(f.task.directory, 'task.json'));
    if (mode === 'nonce') await writeTask({ ...task, nonce: randomUUID() });
    if (mode === 'annotation') { delete task.remoteAdmission; await writeTask(task); }
    if (mode === 'submission-missing') await rm(join(task.directory, 'submission.json'));
    if (mode.startsWith('submission-') && mode !== 'submission-missing') await writeFile(join(task.directory, 'submission.json'),
      JSON.stringify(mode === 'submission-wrong' ? { nonce: randomUUID() } : { nonce: task.nonce, extra: true }), { mode: 0o600 });
    if (mode === 'backend') f.fail('status-after-enqueue');
    else {
      const changed = await json(join(f.task.directory, 'task.json'));
      await assert.rejects(assertAdmissionLaunch(changed, f.runtimePath, f.runtime), /binding changed/);
      await assert.rejects(assertWorkspaceIdle(changed, f.runtime, f.observe), /binding changed/);
    }
    const result = JSON.parse(await handleHostInput(JSON.stringify(inspectRequest(f)), async () => hostContext(f)));
    assert.equal(result.ok, false); assert.equal(result.error.code, 'UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(result), /SECRET|\/tmp\//);
    assert.equal(count(f, 'add'), 1); assert.equal(count(f, 'enqueue'), 1);
  });
});

test('inspection schemas bind host/task/nonce and reject invented completion or recovery authority', () => fixture(async f => {
  await seedIntent(f);
  const req = inspectRequest(f), reply = await dispatchHostRequest(req, hostContext(f));
  for (const changes of [{ protocol: 1 }, { attempt: null }, { nonce: [f.input.nonce] }, { argv: [] }, { nonce: null }]) {
    assert.throws(() => validateRequest({ ...req, ...changes }), /INVALID_REQUEST/);
  }
  for (const mutate of [
    r => { r.task = randomUUID(); }, r => { r.nonce = randomUUID(); }, r => { r.executionHost.id = 'different'; },
    r => { r.admission = 'CONFIRMED'; }, r => { r.phase = 'ABSENT'; }, r => { r.receiptVerified = true; },
    r => { r.recovery = 'RETRY'; }, r => { r.accepted = true; }, r => { r.stopped = true; },
    r => { r.exitCode = 0; }, r => { r.recordStage = 'RECEIPT_RECORDED'; },
    r => { r.submissionBound = true; },
  ]) {
    const altered = structuredClone(reply); mutate(altered.result);
    assert.throws(() => validateResponse(altered, { ...req, nonce: f.input.nonce }), /INVALID_RESPONSE/);
  }
  const before = count(f, 'status');
  await assert.rejects(dispatchHostRequest({ ...req, expectedHost: { ...req.expectedHost, id: 'foreign' } }, hostContext(f)), /HOST_MISMATCH/);
  assert.equal(count(f, 'status'), before);
  await assert.rejects(dispatchHostRequest({ ...req, nonce: randomUUID() }, hostContext(f)), /UNAVAILABLE/);
}));

test('fake SSH inspection recovers the intent nonce before manifest update without any queue mutation', () => fixture(async f => {
  await seedIntent(f);
  const binary = join(f.dir, 'pueue'), ssh = join(f.dir, 'ssh'), cfg = join(f.dir, 'operator.json');
  await writeFile(binary, `#!${process.execPath}\nif(process.argv.includes('--version'))console.log('pueue 4.0.4');else if(process.argv.includes('status'))console.log('{"tasks":{}}');else process.exitCode=99;\n`, { mode: 0o700 });
  await writeFile(cfg, JSON.stringify({ protocol: HOST_PROTOCOL, runtime: f.runtimePath,
    pueue: { ...f.backend.config, binary }, sourceRevision: 'a'.repeat(40), toolVersions: { pi: '1.3.0', claude: '2.1.306', pueue: '4.0.4' } }), { mode: 0o600 });
  const runner = new URL('../host-runner.mjs', import.meta.url).pathname;
  await writeFile(ssh, `#!${process.execPath}\nconst fs=require('node:fs');const r=require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(runner)},${JSON.stringify(cfg)}],{input:fs.readFileSync(0),encoding:'utf8',env:process.env});process.stdout.write(r.stdout||'');process.exitCode=r.status??1;\n`, { mode: 0o700 });
  const config = { ssh, target: 'fixture-host', runner: '/fixed/runner', operatorConfig: cfg, home: f.dir, path: process.env.PATH, expectedHost: f.task.executionHost };
  const reply = await requestHost(config, inspectRequest(f));
  assert.equal(reply.result.nonce, f.input.nonce); assert.equal(reply.result.phase, 'ADMISSION_UNKNOWN');
  assert.equal(reply.result.manifestBound, false); assert.equal(reply.result.submissionBound, false);
  assert.equal(count(f, 'add'), 0); assert.equal(count(f, 'enqueue'), 0);
}));

test('present non-object JSON records are corruption, never an absent or unclaimed transaction', async () => {
  for (const name of [INTENT, RECEIPT, COMPLETE, 'submission.json']) {
    for (const text of ['null', 'false', '[]', '0', '""']) await fixture(async f => {
      if (name !== INTENT) await seedIntent(f);
      await writeFile(join(f.task.directory, name), text, { mode: 0o600 });
      await assert.rejects(admissionRecords(f.task), /Invalid admission record/);
      await assert.rejects(f.inspect(), e => e.code === 'UNAVAILABLE');
      await assert.rejects(f.admit(), e => e.code === 'UNAVAILABLE');
      await assert.rejects(assertAdmissionLaunch(f.task, f.runtimePath, f.runtime), /Invalid admission record/);
      await assert.rejects(assertWorkspaceIdle(f.task, f.runtime, f.observe), /Invalid admission record/);
      assert.equal(await readFile(join(f.task.directory, name), 'utf8'), text);
      assert.equal(count(f, 'add'), 0); assert.equal(count(f, 'enqueue'), 0);
    });
  }
});
