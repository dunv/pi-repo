// Synthetic Git/workspaces and a fake Pueue CLI only. No SSH, daemon or model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, rm, chmod, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { prepare, writeTask, save } from '../core.mjs';
import { Backend } from '../../pueue/backend.ts';
import { environmentFixture } from './environment-fixture.mjs';
import { dispatchHostRequest, handleHostInput, loadHostContext, readRequest } from '../host-runner.mjs';
import { HOST_PROTOCOL, HOST_OPERATIONS, validateResponse, MAX_REQUEST_BYTES } from '../host-protocol.mjs';
import { requestHost } from '../host-client.mjs';
import { Readable } from 'node:stream';

const executable = name => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'delegate-host-runner-')), repo = join(dir, 'repo');
  try {
    const git = executable('git'); execFileSync(git, ['init', '-q', repo]);
    await writeFile(join(repo, 'source.txt'), 'baseline\n');
    execFileSync(git, ['-C', repo, 'add', '.']);
    execFileSync(git, ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', 'commit', '-qm', 'fixture']);
    const runtime = { git, flock: executable('flock'), node: process.execPath, pi: '/fixture/pi', claude: '/fixture/claude',
      ssh: '/fixture/ssh', home: dir, state: join(dir, 'state'), launcher: '/fixture/launcher', path: process.env.PATH,
      disposableProtocol: 1, containmentProtocol: 1, systemdRun: '/fixture/systemd-run', executionHostId: 'fixture-host', profiles: { fixture: { command: '/fixture/check', args: ['{targets}'] } } };
    Object.assign(runtime, environmentFixture(runtime, executable('env')));
    const namespace = randomUUID();
    const task = { ...await prepare({ repo, namespace, environment: 'source-review', model: 'fixture/model', thinking: 'low', checks: [], brief: 'Read fixture.' }, runtime,
      { session: randomUUID(), file: join(dir, 'parent-session') }), nonce: randomUUID() };
    await writeTask(task); await save(join(task.directory, 'submission.json'), { nonce: task.nonce });
    const pueue = { binary: join(dir, 'pueue'), config: join(dir, 'pueue.yml'), data: join(dir, 'backend'), namespace, home: dir, path: process.env.PATH };
    await mkdir(join(pueue.data, 'task_logs'), { recursive: true, mode: 0o700 });
    const row = { id: 42, created_at: '2026-11-01T00:00:00Z', label: `pi:${namespace}:${task.nonce}`, command: 'SECRET_COMMAND', status: { Running: {} } };
    let rows = { 42: row, 99: { ...row, id: 99, label: 'SECRET_OTHER_JOB', command: 'SECRET_OTHER_COMMAND' } }, queries = 0, onStatus;
    const run = async args => {
      if (args.includes('--version')) return 'pueue 4.0.4\n';
      assert.deepEqual(args, ['status', '--json']); queries++;
      if (onStatus) onStatus(queries);
      return JSON.stringify({ tasks: rows });
    };
    const context = { runtime, backend: new Backend(pueue, run), sourceRevision: 'a'.repeat(40), toolVersions: { pi: '1.3.0', claude: '2.1.306', pueue: '4.0.4' } };
    const request = operation => ({ protocol: HOST_PROTOCOL, requestId: randomUUID(), operation, expectedHost: task.executionHost,
      ...(operation === 'describe' ? {} : { task: task.id, attempt: null, nonce: task.nonce }) });
    const invoke = async req => JSON.parse(await handleHostInput(JSON.stringify(req), async () => context));
    await writeFile(join(pueue.data, 'task_logs', '42.log'), 'untrusted log content\n');
    await fn({ dir, task, row, runtime, pueue, context, request, invoke, queries: () => queries,
      setRows: value => { rows = value; }, onStatus: value => { onStatus = value; } });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('describe projects declared capabilities without probing models or the backend', () => fixture(async f => {
  const req = f.request('describe');
  const reply = await dispatchHostRequest(req, f.context);
  validateResponse(reply, req);
  assert.equal(reply.result.remoteExecution, false); assert.equal(reply.result.readinessVerified, false);
  assert.deepEqual(reply.result.operations, HOST_OPERATIONS);
  assert.equal(reply.result.environments.length, 3); assert.equal(f.queries(), 0);
  assert.doesNotMatch(JSON.stringify(reply), /SECRET|fixture\/launcher|fixture\/pi|parent-session/);
}));

test('v2 discovery preserves exact isolation/routes and refuses misleading capability responses', () => fixture(async f => {
  f.runtime.environmentProtocol = 2;
  f.runtime.profiles.fixture.prepared = { path: '/fixture/prepared.json', sha256: 'b'.repeat(64) };
  for (const env of Object.values(f.runtime.environments)) Object.assign(env, {
    checkLauncher: env.capabilities.checks ? '/fixture/check-launcher' : null,
    policy: { path: '/fixture/policy.json', sha256: 'c'.repeat(64) },
    routes: { pi: ['fixture/model'], claude: ['claude-sonnet-4-6'] },
    isolation: { filesystem: 'operator-allowlist', network: 'worker-host/check-none', credentials: 'access-lease-or-none' },
  });
  const req = f.request('describe'), reply = await dispatchHostRequest(req, f.context);
  validateResponse(reply, req); assert.equal(f.queries(), 0);
  for (const mutate of [
    r => { r.environments[0].capabilities.source = 'writable-worktree'; },
    r => { r.environments[0].isolation.network = 'host'; },
    r => { r.environments[0].routes.pi = ['fixture/model with-space']; },
    r => { r.environments[1].id = r.environments[0].id; },
    r => { r.remoteExecution = true; },
  ]) {
    const altered = structuredClone(reply); mutate(altered.result);
    assert.throws(() => validateResponse(altered, req), /INVALID_RESPONSE/);
  }
}));

test('status preserves active/unknown/killed/absent semantics and exposes only the selected nonce', () => fixture(async f => {
  for (const [status, phase] of [[{ Running: {} }, 'RUNNING'], [{ Queued: {} }, 'QUEUED'],
    [{ Done: { result: 'Killed' } }, 'KILLED'], [{ Done: { result: 'unrecognized' } }, 'UNKNOWN'],
    [{ Done: { result: 'Success' } }, 'EXITED'], [{ Done: { result: { Failed: 7 } } }, 'EXITED']]) {
    f.row.status = status;
    const req = f.request('status'), reply = await f.invoke(req);
    validateResponse(reply, req);
    assert.equal(reply.result.phase, phase);
    assert.equal(reply.result.exitCode, phase === 'EXITED' ? status.Done.result === 'Success' ? 0 : 7 : undefined);
    assert.doesNotMatch(JSON.stringify(reply), /SECRET|stopped|accepted|parent-session/);
  }
  f.setRows({});
  const req = f.request('status'), reply = await f.invoke(req);
  validateResponse(reply, req);
  assert.equal(reply.result.phase, 'ABSENT'); assert.equal(reply.result.id, undefined); assert.equal(reply.result.exitCode, undefined);
}));

test('wrong host, stale attempt and unsupported mutations fail before backend access', () => fixture(async f => {
  for (const changes of [
    { expectedHost: { ...f.task.executionHost, id: 'different-host' } },
    { expectedHost: { ...f.task.executionHost, machineIdSha256: '0'.repeat(64) } },
    { nonce: randomUUID() }, { attempt: randomUUID() },
    { operation: 'submit' }, { operation: 'cleanup' }, { argv: ['/bin/sh'] },
  ]) {
    const reply = await f.invoke({ ...f.request('status'), ...changes });
    assert.equal(reply.ok, false); assert.match(reply.error.code, /HOST_MISMATCH|STALE_ATTEMPT|INVALID_REQUEST/);
    assert.doesNotMatch(JSON.stringify(reply), /SECRET|\/tmp\//);
  }
  assert.equal(f.queries(), 0);
  await rm(join(f.task.directory, 'submission.json'));
  assert.equal((await f.invoke(f.request('status'))).ok, false);
  assert.equal(f.queries(), 0);
}));

test('ordinary status refuses admission-managed tasks rather than implying an absent transaction completed', () => fixture(async f => {
  await writeTask({ ...f.task, remoteAdmission: 1 });
  assert.equal((await f.invoke(f.request('status'))).error.code, 'UNAVAILABLE');
  assert.equal(f.queries(), 0);
  await writeTask(f.task);
  await writeFile(join(f.task.directory, 'admission-intent.json'), '{partial', { mode: 0o600 });
  assert.equal((await f.invoke(f.request('status'))).error.code, 'UNAVAILABLE');
  assert.equal(f.queries(), 0);
}));

test('logs are bounded, byte-addressed, untrusted and cannot select arbitrary paths', () => fixture(async f => {
  const req = { ...f.request('log'), offset: 2, limit: 5 }, reply = await f.invoke(req);
  validateResponse(reply, req);
  assert.deepEqual(reply.result.log, { start: 2, end: 7, size: 22, omittedBefore: true, omittedAfter: true, text: 'trust' });
  assert.doesNotMatch(JSON.stringify(reply), /SECRET|task_logs|\/tmp\//);
  const past = { ...f.request('log'), offset: 100, limit: 5 }, empty = await f.invoke(past);
  validateResponse(empty, past); assert.equal(empty.result.log.text, '');
  assert.equal((await f.invoke({ ...req, path: '/etc/passwd' })).error.code, 'INVALID_REQUEST');
  f.setRows({}); assert.equal((await f.invoke(f.request('log'))).error.code, 'UNAVAILABLE');
}));

test('duplicate labels, replaced numeric IDs and symlink log files never export unrelated data', async () => {
  await fixture(async f => {
    f.setRows({ 42: f.row, 43: { ...f.row, id: 43 } });
    assert.equal((await f.invoke(f.request('status'))).error.code, 'UNAVAILABLE');
  });
  await fixture(async f => {
    f.onStatus(n => { if (n === 2) f.row.created_at = '2026-11-02T00:00:00Z'; });
    const reply = await f.invoke(f.request('log'));
    assert.equal(reply.error.code, 'UNAVAILABLE'); assert.doesNotMatch(JSON.stringify(reply), /untrusted/);
  });
  await fixture(async f => {
    const path = join(f.pueue.data, 'task_logs', '42.log'); await rm(path);
    const secret = join(f.dir, 'secret'); await writeFile(secret, 'SECRET_FILE'); await symlink(secret, path);
    const reply = await f.invoke(f.request('log'));
    assert.equal(reply.error.code, 'UNAVAILABLE'); assert.doesNotMatch(JSON.stringify(reply), /SECRET/);
  });
  await fixture(async f => {
    const path = join(f.pueue.data, 'task_logs', '42.log'); await rm(path);
    execFileSync(executable('mkfifo'), [path]);
    assert.equal((await f.invoke(f.request('log'))).error.code, 'UNAVAILABLE');
  });
});

test('malformed/oversized input never loads operator context and errors never serialize exceptions', async () => {
  let calls = 0;
  for (const text of ['{SECRET', '{}', 'x'.repeat(MAX_REQUEST_BYTES + 1), JSON.stringify({ protocol: 1, requestId: randomUUID(), operation: 'describe' })]) {
    const reply = JSON.parse(await handleHostInput(text, async () => { calls++; throw new Error('SECRET'); }));
    assert.equal(reply.error.code, 'INVALID_REQUEST'); assert.doesNotMatch(JSON.stringify(reply), /SECRET/);
  }
  assert.equal(calls, 0);
  const req = { protocol: HOST_PROTOCOL, requestId: randomUUID(), operation: 'describe' };
  const reply = JSON.parse(await handleHostInput(JSON.stringify(req), async () => { throw new Error('SECRET_STDERR'); }));
  assert.equal(reply.error.code, 'UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(reply), /SECRET/);
  await assert.rejects(readRequest(Readable.from([Buffer.alloc(MAX_REQUEST_BYTES), Buffer.alloc(1)])), /INVALID_REQUEST/);
});

async function operatorFiles(f) {
  const status = join(f.dir, 'backend.json'); await writeFile(status, JSON.stringify({ tasks: { 42: f.row } }));
  await writeFile(f.pueue.binary, `#!${process.execPath}\nif(process.argv.includes('--version'))console.log('pueue 4.0.4');else if(process.argv.includes('status'))console.log(require('node:fs').readFileSync(${JSON.stringify(status)},'utf8'));else process.exitCode=99;\n`, { mode: 0o700 });
  const runtime = join(f.dir, 'runtime.json'); await writeFile(runtime, JSON.stringify(f.runtime));
  const cfg = join(f.dir, 'operator.json');
  await writeFile(cfg, JSON.stringify({ protocol: HOST_PROTOCOL, runtime, pueue: f.pueue, sourceRevision: f.context.sourceRevision, toolVersions: f.context.toolVersions }), { mode: 0o600 });
  return cfg;
}

test('private operator bootstrap and real stdin/stdout CLI use only configured fake tools', () => fixture(async f => {
  const cfg = await operatorFiles(f);
  const context = await loadHostContext(cfg), req = f.request('status');
  validateResponse(await dispatchHostRequest(req, context), req);
  const text = execFileSync(process.execPath, [new URL('../host-runner.mjs', import.meta.url).pathname, cfg], { input: JSON.stringify(req), encoding: 'utf8' });
  validateResponse(JSON.parse(text), req);
  await chmod(cfg, 0o644); await assert.rejects(loadHostContext(cfg), /Unsafe\/oversized/);
}));

test('fake SSH round-trip exercises client, private bootstrap, runner and projected backend without live services', () => fixture(async f => {
  const cfg = await operatorFiles(f), ssh = join(f.dir, 'ssh');
  const runner = new URL('../host-runner.mjs', import.meta.url).pathname;
  await writeFile(ssh, `#!${process.execPath}\nconst fs=require('node:fs');const result=require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(runner)},${JSON.stringify(cfg)}],{input:fs.readFileSync(0),encoding:'utf8',env:process.env});process.stdout.write(result.stdout||'');process.exitCode=result.status??1;\n`, { mode: 0o700 });
  const config = { ssh, target: 'fixture-host', runner: '/fixed/operator-wrapper', operatorConfig: cfg, home: f.dir, path: process.env.PATH };
  const discovered = await requestHost(config, { protocol: HOST_PROTOCOL, requestId: randomUUID(), operation: 'describe' });
  assert.equal(config.expectedHost, undefined, 'discovery must not install a machine pin');
  assert.deepEqual(discovered.host, f.task.executionHost);
  const pinned = { ...config, expectedHost: discovered.host };
  const status = await requestHost(pinned, f.request('status'));
  assert.equal(status.result.phase, 'RUNNING');
  assert.doesNotMatch(JSON.stringify(status), /SECRET/);
  const log = await requestHost(pinned, { ...f.request('log'), limit: 5 });
  assert.equal(log.result.log.text, 'tent\n');
  await assert.rejects(requestHost(pinned, { ...f.request('status'), nonce: randomUUID() }), error => error.code === 'STALE_ATTEMPT');
}));
