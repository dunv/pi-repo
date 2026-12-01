// Real temp Git/locks/files and fake queue/SSH executables. No live services.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm, symlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resultFixture } from './result-transfer-fixture.mjs';
import { executable } from './source-transfer-fixture.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision } from '../remote-revision-admission.mjs';
import { reserveAdmissionNonce, INTENT, RECEIPT, COMPLETE } from '../admission-records.mjs';
import { readAdmissionLog } from '../admission-log.mjs';
import { dispatchHostRequest, handleHostInput, loadHostContext } from '../host-runner.mjs';
import { HOST_PROTOCOL, HOST_OPERATIONS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, validateRequest, validateResponse } from '../host-protocol.mjs';
import { requestHost } from '../host-client.mjs';

async function fixture(fn, mode = 'complete') {
  return resultFixture(async f => {
    const previous = await f.collect(), attempt = randomUUID(), preparationNonce = randomUUID(), nonce = randomUUID();
    await prepareRemoteRevision(f.runtimePath, { task: f.task.id, attempt, nonce: preparationNonce, expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: previous.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'PRIVATE_REVISION_BRIEF must never be in a status response.' } }, { observe: f.observe });
    const data = join(f.dir, 'backend'), logs = join(data, 'task_logs'); await mkdir(logs, { recursive: true, mode: 0o700 });
    await writeFile(join(logs, '42.log'), 'initial log\n', { mode: 0o600 });
    await writeFile(join(logs, '43.log'), 'untrusted revision log\n', { mode: 0o600 });
    const calls = { add: 0, enqueue: 0, query: 0, log: 0, check: 0 };
    const backend = { config: { namespace: f.task.namespace, home: f.runtime.home },
      check: async () => { calls.check++; }, delegateGroup: async () => {}, tasks: async () => { calls.query++; return f.rows; },
      add: async (_argv, _cwd, label) => { calls.add++; f.rows.push({ id: 43, created: new Date().toISOString(), phase: 'STASHED', references: [f.task.id], label });
        if (mode === 'lost-add') throw new Error('PRIVATE_BACKEND_DIAGNOSTIC'); return 43; },
      enqueue: async () => { calls.enqueue++; f.rows[1].phase = 'QUEUED'; if (mode === 'lost-enqueue') throw new Error('PRIVATE_BACKEND_DIAGNOSTIC'); },
      logPath: id => { calls.log++; return join(logs, `${id}.log`); } };
    if (mode === 'claim-only') await reserveAdmissionNonce(f.runtime, nonce);
    if (mode !== 'prepared') {
      const admission = admitRemoteRevision(f.runtimePath, { task: f.task.id, attempt, nonce, expectedPreparationNonce: preparationNonce,
        expectedHost: f.task.executionHost, expectedFingerprint: previous.fingerprint }, { backend });
      if (mode === 'complete') { await admission; f.rows[1].phase = 'RUNNING'; }
      else await assert.rejects(admission, e => e.code === 'ADMISSION_UNKNOWN');
    }
    const context = { runtime: f.runtime, runtimePath: f.runtimePath, backend, sourceRevision: 'a'.repeat(40), toolVersions: { pi: '1.3.0', claude: '2.1.306', pueue: '4.0.4' } };
    const request = (operation, patch = {}) => ({ protocol: HOST_PROTOCOL, requestId: randomUUID(), operation, expectedHost: f.task.executionHost,
      ...(operation === 'describe' ? {} : { task: f.task.id }),
      ...(operation === 'inspect-admission' ? { nonce: f.task.nonce } : operation === 'describe' ? {} : { attempt, nonce }), ...patch });
    let contextCalls = 0;
    const invoke = async req => JSON.parse(await handleHostInput(JSON.stringify(req), async () => { contextCalls++; return context; }));
    await fn({ ...f, attempt, nonce, preparationNonce, directory: join(f.task.directory, 'revisions', attempt), data, logs, calls, backend, context, request, invoke,
      contextCalls: () => contextCalls,
      log: (input = { task: f.task.id, attempt, nonce, expectedHost: f.task.executionHost }) => readAdmissionLog(f.runtimePath, input, { backend }) });
  }, { revisionPreparation: true, revisionAdmission: true });
}
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });

function response(request, result, host = request.expectedHost) {
  return { protocol: HOST_PROTOCOL, requestId: request.requestId, operation: request.operation, host, ok: true, result };
}

test('protocol 3 discovers only six read-only operations, keeps all payload bounds and refuses old versions before context loading', () => fixture(async f => {
  assert.equal(HOST_PROTOCOL, 3); assert.equal(MAX_REQUEST_BYTES, 8192); assert.equal(MAX_RESPONSE_BYTES, 1024 * 1024);
  assert.deepEqual(HOST_OPERATIONS, ['describe', 'status', 'log', 'inspect-admission', 'inspect-revision-admission', 'admission-log']);
  const request = f.request('describe'), count = f.calls.query, reply = await f.invoke(request);
  validateResponse(reply, request); assert.equal(reply.result.remoteExecution, false); assert.equal(reply.result.readinessVerified, false); assert.equal(f.calls.query, count);
  for (const protocol of [1, 2]) {
    const before = f.contextCalls(); assert.equal((await f.invoke({ ...request, protocol })).error.code, 'INVALID_REQUEST'); assert.equal(f.contextCalls(), before);
  }
  assert.equal((await f.invoke({ ...f.request('inspect-revision-admission'), operation: 'submit' })).error.code, 'INVALID_REQUEST');
}));

test('revision inspection recovers only its admission JOB nonce and reports current active/unknown/killed/absent evidence without paths or false success', () => fixture(async f => {
  const request = f.request('inspect-revision-admission'); delete request.nonce;
  for (const phase of ['STASHED', 'QUEUED', 'RUNNING', 'PAUSED', 'LOCKED', 'UNKNOWN', 'KILLED', 'EXITED']) {
    f.rows[1].phase = phase; if (phase === 'EXITED') f.rows[1].exitCode = 7; else delete f.rows[1].exitCode;
    const reply = await f.invoke(request); validateResponse(reply, request);
    assert.equal(reply.result.nonce, f.nonce); assert.notEqual(reply.result.nonce, f.preparationNonce); assert.equal(reply.result.phase, phase);
    assert.equal(reply.result.exitCode, phase === 'EXITED' ? 7 : undefined); assert.equal(reply.result.accepted, false); assert.equal(reply.result.recovery, 'INSPECT_ONLY');
    assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_|\/tmp\/|argv|launcher|stopped|manifestBound/);
  }
  f.rows.pop(); const missing = await f.invoke(request); validateResponse(missing, request);
  assert.equal(missing.result.phase, 'ABSENT'); assert.equal(missing.result.id, undefined); assert.equal(missing.result.exitCode, undefined);
  assert.equal(f.calls.add, 1); assert.equal(f.calls.enqueue, 1);
}));

for (const mode of ['claim-only', 'lost-add', 'lost-enqueue']) {
  test(`${mode} inspection preserves incomplete admission; logs require a bound receipt, never repair or enqueue`, () => fixture(async f => {
    const request = f.request('inspect-revision-admission'); delete request.nonce;
    const reply = await f.invoke(request); validateResponse(reply, request);
    assert.equal(reply.result.admission, 'UNCERTAIN');
    assert.equal(reply.result.recordStage, mode === 'claim-only' ? 'CLAIM_RECORDED' : mode === 'lost-add' ? 'INTENT_RECORDED' : 'RECEIPT_RECORDED');
    assert.equal(reply.result.runtimeMatches, mode === 'claim-only' ? null : true);
    const calls = { ...f.calls }, logRequest = f.request('admission-log'), log = await f.invoke(logRequest);
    if (mode === 'lost-enqueue') { validateResponse(log, logRequest); assert.equal(log.result.status.admission, 'UNCERTAIN'); assert.equal(log.result.log.text, 'untrusted revision log\n'); }
    else { assert.equal(log.error.code, 'UNAVAILABLE'); assert.equal(f.calls.log, calls.log); }
    assert.equal(f.calls.add, calls.add); assert.equal(f.calls.enqueue, calls.enqueue); await absent(join(f.directory, COMPLETE));
  }, mode));
}

test('scratch loss leaves claim-only status inspectable but never returns historical logs without receipt evidence', () => fixture(async f => {
  await rm(f.task.directory, { recursive: true }); const request = f.request('inspect-revision-admission'); delete request.nonce;
  const reply = await f.invoke(request); validateResponse(reply, request); assert.equal(reply.result.recordStage, 'CLAIM_RECORDED');
  assert.equal(reply.result.phase, 'ADMISSION_UNKNOWN'); assert.equal(reply.result.runtimeMatches, null);
  assert.equal((await f.invoke(f.request('admission-log'))).error.code, 'UNAVAILABLE'); assert.equal(f.calls.log, 0); await absent(f.task.directory);
}));

test('explicit initial and revision log handles read only their own receipted job, bounded by bytes and never ordinary log fallback', () => fixture(async f => {
  const original = await readFile(join(f.logs, '43.log'));
  const request = f.request('admission-log', { offset: 2, limit: 5 }), reply = await f.invoke(request); validateResponse(reply, request);
  assert.deepEqual(reply.result.log, { start: 2, end: 7, size: original.length, omittedBefore: true, omittedAfter: true, text: 'trust' });
  assert.equal(reply.result.status.attempt, f.attempt); assert.equal(reply.result.status.nonce, f.nonce);
  const initial = f.request('admission-log', { attempt: null, nonce: f.task.nonce }), previous = await f.invoke(initial); validateResponse(previous, initial);
  assert.equal(previous.result.status.attempt, null); assert.equal(previous.result.log.text, 'initial log\n');
  const past = f.request('admission-log', { offset: 999, limit: 5 }), empty = await f.invoke(past); validateResponse(empty, past); assert.equal(empty.result.log.text, '');
  assert.deepEqual(await readFile(join(f.logs, '43.log')), original);
  assert.equal((await f.invoke(f.request('log'))).error.code, 'UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_|\/tmp\/|task_logs/);
  await writeFile(join(f.task.worktree, 'source.txt'), 'active worker source change does not prevent status/log queries');
  assert.equal((await f.log()).status.phase, 'RUNNING');
}));

test('log phases may progress while reading, but receipt identity, namespace and admission state cannot', () => fixture(async f => {
  const logPath = f.backend.logPath;
  f.backend.logPath = id => { f.rows[1].phase = 'EXITED'; f.rows[1].exitCode = 9; return logPath(id); };
  const progressed = await f.log(); assert.equal(progressed.status.phase, 'EXITED'); assert.equal(progressed.status.exitCode, 9); assert.equal(progressed.status.accepted, false);
  for (const change of ['id', 'created', 'duplicate', 'runtime']) {
    const original = structuredClone(f.rows[1]), runtime = await readFile(f.runtimePath);
    f.backend.logPath = id => {
      if (change === 'id') f.rows[1].id = 99;
      if (change === 'created') f.rows[1].created = new Date(0).toISOString();
      if (change === 'duplicate') f.rows.push({ ...f.rows[1] });
      if (change === 'runtime') execFileSync(process.execPath, ['-e', `require('node:fs').appendFileSync(${JSON.stringify(f.runtimePath)},'\\n')`]);
      return logPath(id);
    };
    await assert.rejects(f.log(), e => e.code === 'UNAVAILABLE');
    f.rows.splice(1, f.rows.length - 1, original); await writeFile(f.runtimePath, runtime);
  }
  f.backend.logPath = logPath; f.backend.config.namespace = randomUUID(); await assert.rejects(f.log());
}));

test('historical runtime mismatch remains explicit and permits only stable read-only receipt-bound logs', () => fixture(async f => {
  await writeFile(f.runtimePath, (await readFile(f.runtimePath)) + '\n');
  const request = f.request('inspect-revision-admission'), status = await f.invoke(request); validateResponse(status, request); assert.equal(status.result.runtimeMatches, false);
  const log = await f.log(); assert.equal(log.status.runtimeMatches, false); assert.equal(log.status.recovery, 'INSPECT_ONLY');
  assert.equal(f.calls.add, 1); assert.equal(f.calls.enqueue, 1);
}));

test('foreign host/attempt/nonce, malformed bounds, paths and unsupported actions refuse before log access; errors never disclose diagnostics', () => fixture(async f => {
  for (const patch of [{ expectedHost: { ...f.task.executionHost, id: 'foreign' } }, { attempt: randomUUID() }, { nonce: f.task.nonce }, { nonce: f.preparationNonce },
    { limit: 16385 }, { limit: 0 }, { limit: 1.5 }, { offset: -1 }, { path: '/etc/passwd' }, { argv: ['/bin/sh'] }, { recovery: 'enqueue' }]) {
    const reply = await f.invoke(f.request('admission-log', patch)); assert.equal(reply.ok, false); assert.equal(f.calls.log, 0);
    assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_|\/tmp\/|untrusted|passwd|argv/);
  }
  for (const patch of [{ attempt: null }, { attempt: f.task.id }, { nonce: [f.nonce] }, { limit: 1 }, { path: '/etc/passwd' }]) {
    assert.throws(() => validateRequest(f.request('inspect-revision-admission', patch)), /INVALID_REQUEST/);
  }
  f.backend.tasks = async () => { throw new Error('PRIVATE_BACKEND_DIAGNOSTIC'); };
  const reply = await f.invoke(f.request('admission-log')); assert.equal(reply.error.code, 'UNAVAILABLE'); assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_/);
}));

test('symlink, FIFO, missing and malformed log slices refuse; UTF-8 replacement retains byte bounds and the 16 KiB ceiling', () => fixture(async f => {
  const path = join(f.logs, '43.log'), request = f.request('admission-log');
  await rm(path); assert.equal((await f.invoke(request)).error.code, 'UNAVAILABLE');
  await symlink(join(f.logs, '42.log'), path); assert.equal((await f.invoke(request)).error.code, 'UNAVAILABLE'); await rm(path);
  execFileSync(executable('mkfifo'), [path]); assert.equal((await f.invoke(request)).error.code, 'UNAVAILABLE'); await rm(path);
  await writeFile(path, Buffer.alloc(20000, 255), { mode: 0o600 });
  const bounded = f.request('admission-log', { limit: 16384 }), reply = await f.invoke(bounded); validateResponse(reply, bounded);
  assert.equal(reply.result.log.end - reply.result.log.start, 16384); assert.equal(Buffer.byteLength(reply.result.log.text), 3 * 16384);
  for (const mutate of [r => { r.log.end++; }, r => { r.log.text = 'x'.repeat(3 * 16384 + 1); }, r => { r.log.path = '/private/log'; },
    r => { r.status.receiptVerified = false; }, r => { r.status.phase = 'KILLED'; r.status.exitCode = 0; }]) {
    const changed = structuredClone(reply); mutate(changed.result); assert.throws(() => validateResponse(changed, bounded), /INVALID_RESPONSE/);
  }
}));

test('revision wire validation rejects invented completion, wrong attempt/nonce, initial manifest fields and contradictory receipt claims', () => fixture(async f => {
  const request = f.request('inspect-revision-admission'), reply = await f.invoke(request); validateResponse(reply, request);
  for (const mutate of [r => { r.attempt = null; }, r => { r.nonce = f.preparationNonce; }, r => { r.manifestBound = true; },
    r => { r.runtimeMatches = null; }, r => { r.recordStage = 'INTENT_RECORDED'; }, r => { r.submissionBound = false; },
    r => { r.receiptVerified = false; }, r => { r.accepted = true; }, r => { r.recovery = 'RETRY'; }, r => { r.stopped = true; }]) {
    const changed = structuredClone(reply); mutate(changed.result); assert.throws(() => validateResponse(changed, request), /INVALID_RESPONSE/);
  }
  const claim = { ...reply.result, admission: 'UNCERTAIN', recordStage: 'CLAIM_RECORDED', phase: 'ADMISSION_UNKNOWN',
    runtimeMatches: null, submissionBound: false, receiptVerified: false }; delete claim.id;
  validateResponse(response(request, claim), request);
  for (const mutate of [r => { r.runtimeMatches = true; }, r => { r.phase = 'ABSENT'; }, r => { r.admission = 'CONFIRMED'; }, r => { r.receiptVerified = true; }]) {
    const changed = structuredClone(claim); mutate(changed); assert.throws(() => validateResponse(response(request, changed), request), /INVALID_RESPONSE/);
  }
}));

test('corrupt present evidence is never treated as an absent or ordinary job', () => fixture(async f => {
  for (const name of [INTENT, RECEIPT, COMPLETE]) {
    const path = join(f.directory, name), original = await readFile(path); await writeFile(path, 'null');
    assert.equal((await f.invoke(f.request('inspect-revision-admission'))).error.code, 'UNAVAILABLE');
    assert.equal((await f.invoke(f.request('admission-log'))).error.code, 'UNAVAILABLE'); await writeFile(path, original);
  }
  assert.equal(f.calls.log, 0);
}));

async function transport(f) {
  const pueue = { binary: join(f.dir, 'pueue-fixture'), config: join(f.dir, 'pueue.yml'), data: f.data,
    namespace: f.task.namespace, home: f.runtime.home, path: process.env.PATH };
  const tasks = Object.fromEntries(f.rows.map(row => [row.id, { id: row.id, created_at: row.created, label: row.label,
    command: `/PRIVATE_COMMAND ${f.task.id}`, status: row.phase === 'EXITED' ? { Done: { result: 'Success' } } : { [row.phase === 'RUNNING' ? 'Running' : 'Queued']: {} } }]));
  const state = join(f.dir, 'backend.json'); await writeFile(state, JSON.stringify({ tasks }));
  await writeFile(pueue.binary, `#!${process.execPath}\nif(process.argv.includes('--version'))console.log('pueue 4.0.4');else if(process.argv.includes('status'))console.log(require('node:fs').readFileSync(${JSON.stringify(state)},'utf8'));else process.exitCode=99;\n`, { mode: 0o700 });
  const operator = join(f.dir, 'operator.json'); await writeFile(operator, JSON.stringify({ protocol: HOST_PROTOCOL, runtime: f.runtimePath,
    pueue, sourceRevision: f.context.sourceRevision, toolVersions: f.context.toolVersions }), { mode: 0o600 });
  const ssh = join(f.dir, 'ssh-fixture'), runner = new URL('../host-runner.mjs', import.meta.url).pathname, count = join(f.dir, 'ssh-calls');
  await writeFile(ssh, `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(count)},'call\\n');const r=require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(runner)},${JSON.stringify(operator)}],{input:fs.readFileSync(0),env:process.env,encoding:'utf8'});process.stdout.write(r.stdout||'');process.exitCode=r.status??1;\n`, { mode: 0o700 });
  return { operator, ssh, count, config: { ssh, target: 'fixture-host', runner: '/fixed/operator-runner', operatorConfig: operator,
    expectedHost: f.task.executionHost, home: f.runtime.home, path: process.env.PATH } };
}

test('fixed fake SSH/bootstrap/backend round trip supports revision inspection and initial/revision receipt logs without live services', () => fixture(async f => {
  const t = await transport(f), context = await loadHostContext(t.operator);
  const inspect = f.request('inspect-revision-admission'); delete inspect.nonce;
  validateResponse(await dispatchHostRequest(inspect, context), inspect);
  const status = await requestHost(t.config, inspect); assert.equal(status.result.nonce, f.nonce); assert.equal(status.result.phase, 'RUNNING');
  const revision = await requestHost(t.config, f.request('admission-log', { limit: 4 })); assert.equal(revision.result.log.text, 'log\n');
  const initial = await requestHost(t.config, f.request('admission-log', { attempt: null, nonce: f.task.nonce })); assert.equal(initial.result.log.text, 'initial log\n');
  assert.equal((await readFile(t.count, 'utf8')).trim().split('\n').length, 3);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_|\/tmp\//);
  const cfg = JSON.parse(await readFile(t.operator)); cfg.protocol = 2; await writeFile(t.operator, JSON.stringify(cfg)); await assert.rejects(loadHostContext(t.operator));
}));

test('a lost SSH log reply never repeats the query or admits another worker', () => fixture(async f => {
  const t = await transport(f);
  await writeFile(t.ssh, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(t.count)},'call\\n');console.error('PRIVATE_SSH_DIAGNOSTIC');process.exitCode=255;\n`);
  await assert.rejects(requestHost(t.config, f.request('admission-log')), e => e.code === 'UNAVAILABLE' && !e.message.includes('PRIVATE_'));
  assert.equal((await readFile(t.count, 'utf8')).trim().split('\n').length, 1); assert.equal(f.calls.add, 1); assert.equal(f.calls.enqueue, 1);
}));
