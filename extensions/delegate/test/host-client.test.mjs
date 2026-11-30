// Fake SSH executables; these tests never contact a remote machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { sshInvocation, requestHost } from '../host-client.mjs';
import { HOST_PROTOCOL, validateRequest, validateResponse, validHost, MAX_RESPONSE_BYTES } from '../host-protocol.mjs';

const host = { version: 1, id: 'gmkEvoX2', machineIdSha256: 'a'.repeat(64) };
const request = () => ({ protocol: HOST_PROTOCOL, requestId: randomUUID(), operation: 'status', expectedHost: host, task: randomUUID(), attempt: null, nonce: randomUUID() });
async function fixture(fn, body = '') {
  const dir = await mkdtemp(join(tmpdir(), 'delegate-host-client-'));
  try {
    const capture = join(dir, 'capture.jsonl'), ssh = join(dir, 'ssh');
    await writeFile(ssh, `#!${process.execPath}\nconst fs=require('node:fs');const req=JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({args:process.argv.slice(2),env:process.env,request:req})+'\\n');
const reply={protocol:${HOST_PROTOCOL},requestId:req.requestId,operation:req.operation,host:${JSON.stringify(host)},ok:true,result:{task:req.task,attempt:req.attempt,nonce:req.nonce,phase:'QUEUED',id:42}};
${body || 'console.log(JSON.stringify(reply));'}\n`, { mode: 0o700 });
    const config = { ssh, target: 'dmzGmkTec', runner: "/operator path/runner'quote", operatorConfig: '/private/config file.json',
      home: dir, path: process.env.PATH, expectedHost: host };
    await fn({ dir, config, capture });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('SSH invocation forces host verification, disables forwarding/agents, and sends JSON only on stdin', () => fixture(async f => {
  const req = request(), plan = sshInvocation(f.config, req);
  assert.deepEqual(plan.env, { HOME: f.dir, PATH: process.env.PATH, LANG: 'C.UTF-8' });
  for (const flag of ['BatchMode=yes', 'IdentityAgent=none', 'ForwardAgent=no', 'ClearAllForwardings=yes',
    'StrictHostKeyChecking=yes', 'ConnectionAttempts=1', 'ConnectTimeout=8', 'PermitLocalCommand=no', 'ControlMaster=no', 'ControlPath=none']) {
    assert.ok(plan.args.includes(flag));
  }
  assert.equal(plan.args.at(-2), 'dmzGmkTec');
  assert.equal(plan.args.at(-1), "'/operator path/runner'\\''quote' '/private/config file.json'");
  assert.ok(!plan.args.some(a => a.includes(req.task)));
  const reply = await requestHost(f.config, req);
  assert.equal(reply.result.phase, 'QUEUED');
  const capture = JSON.parse((await readFile(f.capture, 'utf8')).trim());
  assert.deepEqual(capture.request, req);
  assert.equal(capture.env.HOME, f.dir);
  assert.equal(capture.env.SSH_AUTH_SOCK, undefined);
  assert.equal(capture.env.PI_DELEGATE_RUNTIME, undefined);
  assert.equal(capture.env.AZURE_DEVOPS_EXT_PAT, undefined);
}));

test('disconnection/nonzero exit is unavailable and never automatically repeats the request', () => fixture(async f => {
  await assert.rejects(requestHost(f.config, request()), error => error.code === 'UNAVAILABLE' && !error.message.includes('SECRET'));
  assert.equal((await readFile(f.capture, 'utf8')).trim().split('\n').length, 1);
}, "console.error('SECRET_STDERR');console.log('SECRET_STDOUT');process.exitCode=255;"));

test('oversized output fails without exposing bytes or replaying', () => fixture(async f => {
  await assert.rejects(requestHost(f.config, request()), error => error.code === 'UNAVAILABLE' && !error.message.includes('SECRET'));
  assert.equal((await readFile(f.capture, 'utf8')).trim().split('\n').length, 1);
}, `process.stdout.write('SECRET'.repeat(${Math.ceil(MAX_RESPONSE_BYTES / 6) + 10}));`));

test('wrong host, mismatched request IDs and malformed response bodies are rejected', async () => {
  for (const body of [
    "reply.host.id='other-host';console.log(JSON.stringify(reply));",
    "reply.requestId='wrong';console.log(JSON.stringify(reply));",
    "reply.result.task='wrong';console.log(JSON.stringify(reply));",
    "reply.result.stopped=true;console.log(JSON.stringify(reply));",
    "console.log('SECRET_GARBAGE');",
  ]) await fixture(async f => {
    await assert.rejects(requestHost(f.config, request()), error => ['HOST_MISMATCH', 'INVALID_RESPONSE'].includes(error.code) && !error.message.includes('SECRET'));
  }, body);
});

test('task operations require a pinned host; invalid routing/extra fields never spawn SSH', () => fixture(async f => {
  const req = request();
  for (const patch of [{ target: '-bad' }, { target: 'host\ncommand' }, { ssh: 'relative' },
    { runner: '/runner\ncommand' }, { operatorConfig: 'relative' }, { path: 'relative' },
    { expectedHost: { ...host, machineIdSha256: ['a'.repeat(64)] } }, { args: ['--unsafe'] }]) {
    assert.throws(() => sshInvocation({ ...f.config, ...patch }, req), /INVALID_REQUEST/);
  }
  assert.throws(() => sshInvocation({ ...f.config, expectedHost: undefined }, req), /HOST_MISMATCH/);
  assert.throws(() => sshInvocation(f.config, { ...req, expectedHost: { ...host, id: 'different' } }), /HOST_MISMATCH/);
  assert.throws(() => sshInvocation(f.config, { ...req, operation: 'submit' }), /INVALID_REQUEST/);
  const describe = { protocol: HOST_PROTOCOL, requestId: randomUUID(), operation: 'describe' };
  assert.equal(sshInvocation({ ...f.config, expectedHost: undefined }, describe).request.expectedHost, undefined);
  assert.deepEqual(sshInvocation(f.config, describe).request.expectedHost, host);
  await assert.rejects(readFile(f.capture), { code: 'ENOENT' });
}));

test('protocol identifiers must be strings, not coercible arrays', () => {
  const req = request();
  assert.equal(validHost({ ...host, machineIdSha256: [host.machineIdSha256] }), false);
  for (const field of ['requestId', 'task', 'nonce']) assert.throws(() => validateRequest({ ...req, [field]: [req[field]] }), /INVALID_REQUEST/);
  assert.throws(() => validateRequest({ ...req, attempt: [randomUUID()] }), /INVALID_REQUEST/);
  assert.throws(() => validateResponse({ protocol: HOST_PROTOCOL, requestId: req.requestId, operation: req.operation, host, ok: true,
    result: { task: req.task, attempt: req.attempt, nonce: req.nonce, phase: 'KILLED', id: 42, exitCode: 0 } }, req), /INVALID_RESPONSE/);
});

test('missing SSH executable is a sanitized availability failure', () => fixture(async f => {
  await assert.rejects(requestHost({ ...f.config, ssh: join(f.dir, 'missing') }, request()), error => error.code === 'UNAVAILABLE');
}));
