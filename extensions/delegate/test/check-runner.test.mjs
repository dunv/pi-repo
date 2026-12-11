// Real host metadata/preparation/admission/locks/Git and real subprocesses.
// Worker and check scopes/launcher execution are synthetic, NOT live systemd,
// namespace or Bazel qualification. No provider, network or SDK setup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, lstat, unlink, symlink, link, rm, readdir, mkdir, chmod } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { runRemoteCheck } from '../check-runner.mjs';
import { scopeName } from '../containment.mjs';
import { inspectCheckJournal } from '../check-journal.mjs';
import { openCheckBroker } from '../check-broker.mjs';
import { createCheckClient } from '../check-client.mjs';
import { collectCheckedInitialResult, validateCheckedInitialResult, checkedInitialBinding, canonicalCheckedAttemptResult, fingerprint as checkedFingerprint } from '../checked-result.mjs';
import { digest, writable } from '../core.mjs';
import { INERT_AGENT_FILES } from '../inert-source-policy.mjs';
import { taskSourceOptions, assertTaskInertSource } from '../inert-source-lifecycle.mjs';
import { exportSourceSnapshot } from '../source-transfer.mjs';
import { prepareRemoteRevision, inspectRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision, inspectRemoteRevisionAdmission, loadRemoteRevisionAdmission } from '../remote-revision-admission.mjs';
import { exportRemoteRevisionResult } from '../remote-revision-result.mjs';
import { cleanupRemoteWorkspace } from '../remote-cleanup.mjs';
import { saveCheckBrokerView, validateCheckBrokerView } from '../check-broker-view.mjs';
import { remoteCheckedWorkerContext } from '../remote-worker-context.mjs';
import { collectCheckedFirstResult, validateCheckedFirstResult, checkedFirstBinding } from '../checked-first-result.mjs';
import { withTaskLock } from '../lock.mjs';
import { importCheckedResult } from '../checked-mirror.mjs';
import { resultOriginIdentity } from '../result-transfer.mjs';
import { cleanupReviewMirror } from '../mirror-cleanup.mjs';
import { cleanupCheckedMirror } from '../checked-mirror-cleanup.mjs';
import { cleanupCheckedInitialWorkspace, cleanupCheckedFirstWorkspace, inspectCheckedInitialCleanup, inspectCheckedFirstCleanup } from '../remote-checked-cleanup.mjs';

const scopeModule = new URL('../check-scope.mjs', import.meta.url).href;
const contextModule = new URL('../check-context.mjs', import.meta.url).href;
const launchModule = new URL('../check-launch.mjs', import.meta.url).href;
async function fixture(fn, mode = 'normal', checkedChecks, inertOptions = {}) {
  return resultFixture(async f => {
    const workerScope = scopeName(f.task.id), boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    await writeFile(join(f.task.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
    await writeFile(join(f.task.directory, 'containment.json'), JSON.stringify({ version: 1, task: f.task.id, attempt: null,
      scope: workerScope, cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${workerScope}`,
      bootId: boot, inode: 123, device: 42, recordedAt: new Date().toISOString() }), { mode: 0o600 });
    const capture = join(f.runtime.home, 'check-invocations.jsonl');
    const fakeFs = `const boot = readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const group = '/user.slice/user-'+process.getuid()+'.slice/user@'+process.getuid()+'.service/pi.slice/pi-delegates.slice/'+scope;
const fs = {readFile:async path=>path==='/proc/self/cgroup'?'0::'+group+'\\n':path==='/proc/sys/kernel/random/boot_id'?boot+'\\n':'populated 1\\nfrozen 0\\n',
realpath:async path=>path,lstat:async()=>({ino:999,dev:42,isDirectory:()=>true,isSymbolicLink:()=>false})};`;
    await writeFile(f.runtime.environments['implementation-checked'].checkLauncher, `#!${process.execPath}
import {readFileSync} from 'node:fs';
import {resolveCheckLaunch} from ${JSON.stringify(launchModule)};
import {checkContext} from ${JSON.stringify(contextModule)};
const selected = await resolveCheckLaunch(process.argv.slice(2));
const [runtime,task,attempt,index,nonce,fingerprint]=selected.args;
const scope='pi-delegate-check-'+task+'-'+nonce+'.scope';
${fakeFs}
await checkContext(runtime,{task,attempt:attempt==='-'?null:attempt,index:Number(index),nonce},fingerprint,{fs});
process.stdout.write(${JSON.stringify(mode === 'large-log' ? 'x'.repeat(1024 * 1024 + 1) : mode === 'max-log' ? 'x'.repeat(1024 * 1024) : 'synthetic check output\n')});
process.exitCode=${mode === 'failed-check' ? 42 : 0};
`, { mode: 0o700 });
    const runner = join(f.runtime.home, 'synthetic-systemd-run.mjs');
    await writeFile(runner, `#!${process.execPath}
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {insideCheckScope} from ${JSON.stringify(scopeModule)};
const args=process.argv.slice(2);appendFileSync(${JSON.stringify(capture)},JSON.stringify({args,env:process.env})+'\\n',{mode:0o600});
const [node,script,runtime,task,attempt,index,nonce,fingerprint]=args.slice(args.indexOf('--')+1);
const scope=args[args.indexOf('--unit')+1];
${fakeFs}
if(${JSON.stringify(mode)}!=='ack-only') {
  const code=await insideCheckScope(runtime,{task,attempt:attempt==='-'?null:attempt,index:Number(index),nonce},fingerprint,{fs});
  const root=JSON.parse(readFileSync(runtime,'utf8')).state;
  const dir=join(root,task,...(attempt==='-'?[]:['revisions',attempt]),'checks',nonce);
  if(${JSON.stringify(mode)}==='forged-record') {
    const file=join(dir,'execution.json'), data=JSON.parse(readFileSync(file,'utf8'));data.binding.index=7;writeFileSync(file,JSON.stringify(data),{mode:0o600});
  }
  if(${JSON.stringify(mode)}==='source-after') {
    const taskData=JSON.parse(readFileSync(join(root,task,'task.json'),'utf8'));writeFileSync(join(taskData.worktree,'source.txt'),'changed after check\\n');
  }
  process.exitCode=${JSON.stringify(mode)}==='transport-error'?7:code;
}
`, { mode: 0o700 });
    // Runtime is sealed by preparation/admission. The fake systemd executable
    // must be selected BEFORE source preparation; never edit that runtime here.
    assert.equal(f.runtime.systemdRun, runner);
    const input = { task: f.task.id, attempt: null, index: 0, nonce: randomUUID() };
    const observeScopes = async () => ({ executionHost: f.task.executionHost, scopes: [] });
    const options = { observeScopes };
    if (mode === 'orphan') options.fs = { readFile: async path => path === '/proc/sys/kernel/random/boot_id' ? boot + '\n' : 'populated 1\nfrozen 0\n',
      realpath: async path => path, lstat: async () => ({ ino: 999, dev: 42, isDirectory: () => true, isSymbolicLink: () => false }) };
    await fn({ ...f, input, options, capture, run: () => runRemoteCheck(f.runtimePath, input, options) });
  }, { checkedExecution: true, checkedChecks, ...inertOptions, revisionPreparation: true, revisionAdmission: true, checkedLauncher: home => join(home, 'synthetic-check-launcher.mjs'),
    checkedSystemd: home => join(home, 'synthetic-systemd-run.mjs') });
}

test('trusted raw execution record plus current stopped scope, not transport status, proves the check', async () => {
  await fixture(async f => {
    const result = await f.run();
    assert.equal(result.state, 'COMPLETE'); assert.equal(result.passed, true); assert.equal(result.code, 0);
    assert.equal(result.stable, true); assert.equal(result.replayAllowed, false);
    const frame = JSON.parse((await readFile(f.capture, 'utf8')).trim());
    assert.equal(frame.args[frame.args.indexOf('--slice') + 1], 'pi-delegates.slice');
    assert.equal(frame.args[frame.args.indexOf('--unit') + 1], `pi-delegate-check-${f.task.id}-${f.input.nonce}.scope`);
    assert.equal(frame.env.HOME, '/nonexistent'); assert.equal(frame.env.SSH_AUTH_SOCK, undefined);
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'START_RECORDED');
    await assert.rejects(runRemoteCheck(f.runtimePath, { ...f.input, nonce: randomUUID() }, f.options));
    assert.equal((await readFile(f.capture, 'utf8')).trim().split('\n').length, 1);
  });
});

test('real broker/client reaches the trusted runner once and drains complete host evidence', async () => {
  await fixture(async f => {
    const broker = await openCheckBroker({ base: f.runtime.home, task: f.task.id, attempt: null, count: f.task.checks.length,
      execute: input => runRemoteCheck(f.runtimePath, input, f.options) });
    const client = createCheckClient(broker.environment, f.task.checks.length);
    try {
      const result = await client.check(0);
      assert.equal(result.passed, true);
      const retained = await inspectCheckJournal(f.runtime);
      assert.equal(retained.checks.length, 1);
      assert.equal(retained.checks[0].stage, 'START_RECORDED');
      const trusted = JSON.parse(await readFile(join(f.task.directory, 'checks', result.nonce, 'result.json'), 'utf8'));
      assert.equal(trusted.state, result.state); assert.equal(trusted.passed, result.passed);
      await assert.rejects(client.check(0));
      assert.equal((await readFile(f.capture, 'utf8')).trim().split('\n').length, 1);
    } finally { client.close(); await broker.close(); }
  });
});

test('systemd transport exit zero with no execution/start record is never check success', async () => {
  await fixture(async f => {
    const result = await f.run();
    assert.equal(result.transport.code, 0); assert.equal(result.state, 'INCOMPLETE'); assert.equal(result.passed, false);
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'DISPATCH_RECORDED');
  }, 'ack-only');
});

test('actual failed command outcome is preserved separately from complete evidence', async () => {
  await fixture(async f => {
    const result = await f.run(); assert.equal(result.state, 'COMPLETE'); assert.equal(result.passed, false); assert.equal(result.code, 42);
  }, 'failed-check');
});

test('a control-client error does not replace authoritative execution outcome', async () => {
  await fixture(async f => {
    const result = await f.run(); assert.equal(result.transport.code, 7); assert.equal(result.code, 0); assert.equal(result.passed, true);
  }, 'transport-error');
});

test('surviving check descendants block success and new heavy work even after the broker transport returns', async () => {
  await fixture(async f => {
    const result = await f.run(); assert.equal(result.state, 'INCOMPLETE'); assert.equal(result.passed, false);
    await assert.rejects(runRemoteCheck(f.runtimePath, { ...f.input, index: 0, nonce: randomUUID() }, f.options));
  }, 'orphan');
});

test('stale source, forged execution identity and oversized logs cannot pass', async () => {
  for (const mode of ['source-after', 'forged-record', 'large-log']) await fixture(async f => {
    const result = await f.run(); assert.equal(result.passed, false);
    assert.equal(result.state, mode === 'source-after' ? 'STALE' : 'INCOMPLETE');
    if (mode === 'large-log') assert.ok((await lstat(join(result.artifacts, 'output.log'))).size > 1024 * 1024);
  }, mode);
});

async function collectChecked(f) {
  const value = await collectCheckedInitialResult(f.runtimePath, f.request, { observe: f.observe, ...f.options });
  const binding = checkedInitialBinding(f.task, f.runtimePath, digest(await readFile(f.runtimePath)));
  return { value, validated: validateCheckedInitialResult(value, { binding, origin: f.source }), binding };
}

test('checked INITIAL collector independently validates passed/failed/stale execution and preserves every raw check artifact', async () => {
  for (const mode of ['normal', 'failed-check', 'source-after', 'transport-error']) await fixture(async f => {
    const execution = await f.run(), { value, validated, binding } = await collectChecked(f), check = value.checks[0];
    assert.equal(check.outcome.passed, ['normal', 'transport-error'].includes(mode));
    assert.equal(check.outcome.state, mode === 'source-after' ? 'STALE' : 'COMPLETE');
    assert.equal(check.outcome.code, execution.code); assert.equal(check.journal.claim.request.workerNonce, f.task.nonce);
    for (const artifact of check.artifacts) assert.deepEqual(Buffer.from(artifact.data, 'base64'), await readFile(join(execution.artifacts, artifact.name)));
    assert.deepEqual(validated.missingChecks, check.outcome.passed ? [] : [0]);
    const forged = structuredClone(value); forged.checks[0].outcome.passed = !check.outcome.passed;
    const { fingerprint: _, ...body } = forged; forged.fingerprint = digest(JSON.stringify(body));
    assert.throws(() => validateCheckedInitialResult(forged, { binding, origin: f.source }));
    assert.equal((await collectChecked(f)).value.fingerprint, value.fingerprint);
    if (mode === 'normal') {
      const uid = binding.executionUid === 1234 ? 1235 : 1234, remote = structuredClone(value);
      remote.binding.executionUid = uid;
      const startupArtifact = remote.artifacts[5], startup = JSON.parse(Buffer.from(startupArtifact.data, 'base64'));
      startup.cgroup = startup.cgroup.replace(`/user-${binding.executionUid}.slice/user@${binding.executionUid}.service/`, `/user-${uid}.slice/user@${uid}.service/`);
      const startupBytes = Buffer.from(JSON.stringify(startup));
      Object.assign(startupArtifact, { data: startupBytes.toString('base64'), bytes: startupBytes.length, sha256: digest(startupBytes) });
      remote.checks[0].journal.started.containment.cgroup = remote.checks[0].journal.started.containment.cgroup
        .replace(`/user-${binding.executionUid}.slice/user@${binding.executionUid}.service/`, `/user-${uid}.slice/user@${uid}.service/`);
      const { fingerprint: _, ...body } = remote; remote.fingerprint = digest(JSON.stringify(body));
      assert.equal(validateCheckedInitialResult(remote, { binding: { ...binding, executionUid: uid }, origin: f.source }).currentLiveness, 'UNVERIFIED');
      assert.throws(() => validateCheckedInitialResult(remote, { binding, origin: f.source }));
    }
  }, mode);
});

test('receiver rejects malformed/foreign check evidence and raw artifacts despite recomputed digests', async () => {
  await fixture(async f => {
    await f.run(); const { value, binding } = await collectChecked(f);
    const artifact = (v, index, change) => {
      const entry = v.checks[0].artifacts[index], data = JSON.parse(Buffer.from(entry.data, 'base64'));
      change(data); const bytes = Buffer.from(JSON.stringify(data));
      Object.assign(entry, { data: bytes.toString('base64'), bytes: bytes.length, sha256: digest(bytes) });
    };
    for (const change of [v => v.checks[0].journal.started = null, v => v.checks[0].journal = null,
      v => v.checks[0].journal.claim.request.profile = 'foreign', v => v.checks[0].journal.claim.request.workerNonce = randomUUID(),
      v => v.checks[0].journal.dispatch.recordedAt = 'invalid', v => v.checks[0].index = 7,
      v => artifact(v, 0, data => data.scope = 'foreign.scope'), v => artifact(v, 1, data => data.code = 42),
      v => artifact(v, 1, data => data.extra = true), v => artifact(v, 2, data => data.passed = false),
      v => artifact(v, 2, data => data.elapsedMs = -1), v => v.checks[0].artifacts[1] = null,
      v => { const entry = v.checks[0].artifacts[0], bytes = Buffer.from('null'); Object.assign(entry, { data: bytes.toString('base64'), bytes: bytes.length, sha256: digest(bytes) }); },
      v => { const entry = v.checks[0].artifacts[3], bytes = Buffer.from('altered log'); Object.assign(entry, { data: bytes.toString('base64'), bytes: bytes.length, sha256: digest(bytes) }); }]) {
      const changed = structuredClone(value); change(changed);
      const { fingerprint: _, ...body } = changed; changed.fingerprint = digest(JSON.stringify(body));
      assert.throws(() => validateCheckedInitialResult(changed, { binding, origin: f.source }));
    }
  });
});

test('missing check controls/logs are explicit INCOMPLETE, not NOT_RUN or pass; source movement invalidates old success', async () => {
  await fixture(async f => {
    const execution = await f.run();
    for (const name of ['intent.json', 'execution.json', 'result.json', 'output.log']) {
      const path = join(execution.artifacts, name), original = await readFile(path); await unlink(path);
      const { value } = await collectChecked(f);
      assert.equal(value.checks[0].outcome.state, 'INCOMPLETE'); assert.equal(value.checks[0].outcome.passed, false);
      assert.equal(value.checks[0].artifacts.findIndex(artifact => artifact === null), ['intent.json', 'execution.json', 'result.json', 'output.log'].indexOf(name));
      await writeFile(path, original, { mode: 0o600 });
    }
    await writeFile(join(f.task.worktree, 'later-edit'), 'invalidate check');
    const { value } = await collectChecked(f); assert.equal(value.checks[0].outcome.state, 'STALE'); assert.equal(value.checks[0].outcome.passed, false);
  });
});

test('checked result retains eight full maximum-sized logs without changing legacy bounds', async () => {
  const checks = Array.from({ length: 8 }, (_, index) => ({ kind: 'test', targets: [`//fixture:test${index}`] }));
  await fixture(async f => {
    for (let index = 0; index < 8; index++) await runRemoteCheck(f.runtimePath, { ...f.input, index, nonce: randomUUID() }, f.options);
    const { value, validated } = await collectChecked(f);
    assert.deepEqual(validated.missingChecks, []); assert.equal(value.checks.length, 8);
    for (const check of value.checks) {
      assert.equal(check.artifacts[3].bytes, 1024 * 1024);
      assert.equal(Buffer.from(check.artifacts[3].data, 'base64').length, 1024 * 1024);
      assert.equal(check.outcome.passed, true);
    }
    const first = await firstCandidate(f);
    assert.ok((await lstat(join(first.directory, 'initial-checked-result.json'))).size > 8 * 1024 * 1024);
    assert.equal(first.prepared.workerAdmitted, false); // complete >1MiB predecessor, never silently narrowed to a summary
  }, 'max-log', checks);
});

test('historical STALE evidence cannot be upgraded into a pass merely by restoring old source bytes', async () => {
  await fixture(async f => {
    await f.run();
    const source = f.source.baseline.find(file => file.path === 'source.txt');
    const blob = f.source.blobs.find(blob => blob.oid === source.blob);
    await writeFile(join(f.task.worktree, 'source.txt'), Buffer.from(blob.data, 'base64'));
    const { value } = await collectChecked(f);
    assert.equal(value.checks[0].outcome.current, true);
    assert.equal(value.checks[0].outcome.state, 'STALE'); assert.equal(value.checks[0].outcome.passed, false);
  }, 'source-after');
});

test('checked collection refuses surviving/uncertain scopes, forged identity and oversized logs without repair', async () => {
  for (const mode of ['orphan', 'ack-only', 'forged-record', 'large-log']) await fixture(async f => {
    const execution = await f.run(); await assert.rejects(collectChecked(f));
    if (mode === 'large-log') assert.ok((await lstat(join(execution.artifacts, 'output.log'))).size > 1024 * 1024);
  }, mode);
});

async function firstCandidate(f) {
  const { value: predecessor } = await collectChecked(f);
  const input = { task: f.task.id, attempt: randomUUID(), nonce: randomUUID(), expectedHost: f.task.executionHost,
    expectedNonce: f.task.nonce, expectedFingerprint: predecessor.fingerprint,
    plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Bounded checked FIRST fixture only.' } };
  const prepared = await prepareRemoteRevision(f.runtimePath, input, { observe: f.observe, ...f.options });
  const directory = join(f.task.directory, 'revisions', input.attempt); let adds = 0;
  const backend = { config: { namespace: f.task.namespace, home: f.runtime.home }, check: async () => {}, delegateGroup: async () => {},
    tasks: async () => f.rows, add: async (argv, cwd, label) => {
      assert.deepEqual(argv, [f.runtime.launcher, f.runtimePath, f.task.id, input.attempt]); assert.equal(cwd, f.task.worktree); adds++;
      f.rows.push({ id: 43, created: new Date().toISOString(), label, references: [f.task.id], phase: 'STASHED' }); return 43;
    }, enqueue: async () => { f.rows.at(-1).phase = 'QUEUED'; } };
  const request = { task: f.task.id, attempt: input.attempt, nonce: randomUUID(), expectedHost: f.task.executionHost,
    expectedPreparationNonce: input.nonce, expectedFingerprint: predecessor.fingerprint };
  return { predecessor, input, prepared, directory, backend, request, adds: () => adds,
    admit: () => admitRemoteRevision(f.runtimePath, request, { backend, ...f.options }) };
}

async function collectFirst(f, first, extra = {}) {
  const request = { task: f.task.id, attempt: first.input.attempt, expectedHost: f.task.executionHost, expectedNonce: first.request.nonce };
  const binding = await withTaskLock(f.runtime, f.task.id, false, async () => checkedFirstBinding(
    await loadRemoteRevisionAdmission(f.runtimePath, f.runtime, request), f.runtimePath, digest(await readFile(f.runtimePath))));
  const value = await collectCheckedFirstResult(f.runtimePath, request, { observe: f.observe, ...f.options, ...extra });
  return { value, binding, validated: validateCheckedFirstResult(value, { binding, origin: f.source, previous: first.predecessor }) };
}

async function firstWorkerProof(f, first) {
  const scope = scopeName(f.task.id, first.input.attempt), boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const group = `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`;
  await writeFile(join(first.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
  await writeFile(join(first.directory, 'containment.json'), JSON.stringify({ version: 1, task: f.task.id, attempt: first.input.attempt, scope,
    cgroup: group, bootId: boot, inode: 123, device: 42, recordedAt: new Date().toISOString() }), { mode: 0o600 });
  return { readFile: async path => path === '/proc/self/cgroup' ? `0::${group}\n` : `${boot}\n`,
    lstat: async () => ({ ino: 123, dev: 42 }) };
}

test('checked FIRST freezes full INITIAL predecessor, task/profile/workspace/output and executes fresh own-role checks', async () => {
  await fixture(async f => {
    const initial = await f.run(), taskBytes = await readFile(join(f.task.directory, 'task.json'));
    const cache = join(f.task.directory, 'build-output', 'reuse'); await writeFile(cache, 'keep cached output');
    const identity = await lstat(f.task.worktree), first = await firstCandidate(f);
    assert.equal(first.prepared.workerAdmitted, false);
    const plan = JSON.parse(await readFile(join(first.directory, 'attempt.json')));
    const retained = await readFile(join(first.directory, 'initial-checked-result.json'));
    assert.equal(digest(retained), plan.checkedInitialResult.sha256); assert.equal(retained.length, plan.checkedInitialResult.bytes);
    assert.deepEqual(JSON.parse(retained), first.predecessor);
    assert.equal((await inspectRemoteRevision(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost })).recordStage, 'PREPARATION_RECORDED');
    const admitted = await first.admit(); assert.equal(admitted.admission, 'CONFIRMED'); assert.equal(first.adds(), 1);
    f.rows.at(-1).phase = 'EXITED'; f.rows.at(-1).exitCode = 0;
    const fs = await firstWorkerProof(f, first);
    const broker = await openCheckBroker({ base: f.runtime.home, task: f.task.id, attempt: first.input.attempt, count: f.task.checks.length,
      execute: input => runRemoteCheck(f.runtimePath, input, f.options) });
    const role = { socketRoot: f.runtime.home, attempt: first.input.attempt, workerNonce: admitted.nonce };
    try {
      await saveCheckBrokerView(f.task, f.runtimePath, broker.environment, role);
      await assert.rejects(validateCheckBrokerView(f.task, f.runtimePath, broker.environment, { ...role, workerNonce: f.task.nonce }));
      await assert.rejects(validateCheckBrokerView(f.task, f.runtimePath, broker.environment));
      const context = await remoteCheckedWorkerContext(f.runtimePath, f.task.id, { ...role, environment: broker.environment, fs });
      assert.equal(context.attempt, first.input.attempt); assert.equal(context.nonce, admitted.nonce); assert.equal(context.controlFiles.length, 8);
      await writeFile(join(f.task.worktree, 'first-edit'), 'ordinary later implementation edit');
      // Startup guards refuse moved source; check context must still accept ordinary later edits.
      await assert.rejects(remoteCheckedWorkerContext(f.runtimePath, f.task.id, { ...role, environment: broker.environment, fs }));
      const client = createCheckClient(broker.environment, f.task.checks.length), result = await client.check(0);
      assert.equal(result.passed, true); await assert.rejects(client.check(0)); client.close();
      const journal = await inspectCheckJournal(f.runtime);
      assert.equal(journal.checks.length, 2);
      assert.equal(journal.checks.find(row => row.binding.attempt === first.input.attempt).binding.nonce, result.nonce);
      const trusted = JSON.parse(await readFile(join(first.directory, 'checks', result.nonce, 'intent.json')));
      assert.equal(trusted.request.workerNonce, admitted.nonce); assert.notEqual(trusted.request.workerNonce, f.task.nonce);
      assert.notEqual(trusted.request.verificationFingerprint, initial.before);
    } finally { await broker.close(); }
    assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), taskBytes);
    assert.equal((await lstat(f.task.worktree)).ino, identity.ino); assert.equal(await readFile(cache, 'utf8'), 'keep cached output');
    const collected = await collectFirst(f, first);
    assert.equal(collected.value.kind, 'remote-checked-first-result'); assert.equal(collected.value.checks[0].outcome.passed, true);
    assert.equal(collected.value.binding.revision.previousFingerprint, first.predecessor.fingerprint);
    assert.deepEqual(collected.validated.missingChecks, []); assert.equal(collected.validated.currentLiveness, 'UNVERIFIED');
    assert.equal((await collectFirst(f, first)).value.fingerprint, collected.value.fingerprint);
    await assert.rejects(collectChecked(f)); // INITIAL cannot silently become FIRST
    await assert.rejects(exportRemoteRevisionResult(f.runtimePath, { task: f.task.id, attempt: first.input.attempt,
      expectedHost: f.task.executionHost, expectedNonce: admitted.nonce }, { observe: f.observe })); // legacy result format stays closed
    await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { task: f.task.id, attempt: first.input.attempt, expectedHost: f.task.executionHost,
      expectedNonce: admitted.nonce, expectedFingerprint: first.predecessor.fingerprint, disposition: 'discarded', summary: 'Checked cleanup remains unsupported.' }, { observe: f.observe }));
    await assert.rejects(first.admit()); assert.equal(first.adds(), 1);
  });
});

test('failed/stale/never-requested initial checks can prepare FIRST, but frozen profile overrides and missing predecessors cannot admit', async () => {
  for (const mode of ['failed-check', 'source-after', 'not-run']) await fixture(async f => {
    if (mode !== 'not-run') await f.run();
    const first = await firstCandidate(f), planPath = join(first.directory, 'attempt.json'), plan = await readFile(planPath);
    const changed = JSON.parse(plan); changed.profile = 'other'; await writeFile(planPath, JSON.stringify(changed));
    await assert.rejects(first.admit()); assert.equal(first.adds(), 0); await writeFile(planPath, plan);
    const path = join(first.directory, 'initial-checked-result.json'), bytes = await readFile(path); await unlink(path);
    await assert.rejects(first.admit()); assert.equal(first.adds(), 0); await writeFile(path, bytes, { mode: 0o600 });
    const admitted = await first.admit(); assert.equal(admitted.admission, 'CONFIRMED'); assert.equal(first.adds(), 1);
  }, mode);
});

test('checked FIRST preflight refuses role collisions and source/policy drift after claim remains permanently uncertain', async () => {
  await fixture(async f => {
    const { value } = await collectChecked(f), base = { task: f.task.id, attempt: randomUUID(), nonce: randomUUID(), expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: value.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Role collision fixture.' } };
    for (const change of [r => r.nonce = r.task, r => r.nonce = r.attempt, r => r.attempt = r.expectedNonce,
      r => r.plan.checks = [], r => r.plan.profile = 'other', r => r.plan.backend = 'claude']) {
      const request = structuredClone(base); change(request);
      await assert.rejects(prepareRemoteRevision(f.runtimePath, request, { observe: f.observe, ...f.options }));
    }
    await assert.rejects(lstat(join(f.task.directory, 'revisions')), { code: 'ENOENT' });
    const execution = await f.run(); await unlink(join(execution.artifacts, 'output.log'));
    await assert.rejects(firstCandidate(f)); // known idle is not authority to repair incomplete old heavy-check outcomes
    await assert.rejects(lstat(join(f.task.directory, 'revisions')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(execution.artifacts, 'output.log')), { code: 'ENOENT' });
  });
  for (const mutation of ['source', 'policy']) await fixture(async f => {
    const { value } = await collectChecked(f), input = { task: f.task.id, attempt: randomUUID(), nonce: randomUUID(), expectedHost: f.task.executionHost,
      expectedNonce: f.task.nonce, expectedFingerprint: value.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Post-claim drift fixture.' } };
    let changed = false;
    const observe = async id => {
      if (!changed) {
        try {
          await lstat(join(f.runtime.state, '.locks', `revisions-${f.task.id}`, input.attempt + '.json'));
          changed = true;
          await writeFile(mutation === 'policy' ? f.task.execution.policy.path : join(f.task.worktree, 'late-source'), 'changed after permanent claim');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return f.observe(id);
    };
    await assert.rejects(prepareRemoteRevision(f.runtimePath, input, { ...f.options, observe }), /PREPARATION_UNKNOWN/);
    await assert.rejects(lstat(join(f.task.directory, 'revisions', input.attempt, 'revision-preparation-complete.json')), { code: 'ENOENT' });
    await assert.rejects(prepareRemoteRevision(f.runtimePath, { ...input, nonce: randomUUID() }, { ...f.options, observe }), /ALREADY_CLAIMED/);
    const inspected = await inspectRemoteRevision(f.runtimePath, { task: f.task.id, expectedHost: f.task.executionHost });
    assert.equal(inspected.revisionPreparation, 'UNCERTAIN'); assert.equal(inspected.recovery, 'INSPECT_ONLY');
  });
});

async function readyFirst(f, runInitial = true) {
  if (runInitial) await f.run();
  const first = await firstCandidate(f); await first.admit();
  f.rows.at(-1).phase = 'EXITED'; f.rows.at(-1).exitCode = 0;
  await firstWorkerProof(f, first);
  return first;
}
const firstCheck = (f, first, index = 0) => runRemoteCheck(f.runtimePath,
  { task: f.task.id, attempt: first.input.attempt, index, nonce: randomUUID() }, f.options);

test('checked FIRST missing current reports/checks stay missing, never borrowed from successful INITIAL evidence', async () => {
  await fixture(async f => {
    await writeFile(join(f.task.directory, 'report.md'), 'INITIAL report only', { mode: 0o600 });
    const first = await readyFirst(f), { value, validated } = await collectFirst(f, first);
    assert.equal(first.predecessor.checks[0].outcome.passed, true);
    assert.equal(value.artifacts[0], null); assert.equal(value.artifacts[1], null);
    assert.equal(value.checks[0].outcome.state, 'NOT_RUN'); assert.equal(value.checks[0].outcome.passed, false);
    assert.deepEqual(validated.missingChecks, [0]); assert.equal(value.status.nonce, first.request.nonce);
    await writeFile(join(first.directory, 'report.md'), Buffer.from([255, 0, 10]), { mode: 0o600 });
    const own = await collectFirst(f, first);
    assert.deepEqual(Buffer.from(own.value.artifacts[0].data, 'base64'), Buffer.from([255, 0, 10]));
    assert.equal(await readFile(join(f.task.directory, 'report.md'), 'utf8'), 'INITIAL report only');
  });
});

test('checked FIRST results preserve source inherited from INITIAL and exact FIRST binary/new/deleted/executable changes', async () => {
  await fixture(async f => {
    await writeFile(join(f.task.worktree, 'INITIAL-owned.bin'), Buffer.from([0, 255]), { mode: 0o700 });
    const first = await readyFirst(f);
    await unlink(join(f.task.worktree, 'INITIAL-owned.bin'));
    await writeFile(join(f.task.worktree, 'FIRST-owned.bin'), Buffer.from([255, 0, 42]), { mode: 0o700 });
    await firstCheck(f, first);
    const { value, validated, binding } = await collectFirst(f, first);
    assert.equal(validated.previous.source.snapshot.baseline.some(file => file.path === 'INITIAL-owned.bin'), true);
    assert.equal(validated.source.snapshot.baseline.some(file => file.path === 'INITIAL-owned.bin'), false);
    const added = validated.source.snapshot.baseline.find(file => file.path === 'FIRST-owned.bin');
    assert.equal(added.mode, '100755'); assert.deepEqual(validated.source.blobs.get(added.blob), Buffer.from([255, 0, 42]));
    assert.equal(value.binding.revision.planHash.length, 64); assert.equal(value.checks[0].journal.claim.request.workerNonce, binding.nonce);
    assert.throws(() => validateCheckedInitialResult(value, { binding: first.predecessor.binding, origin: f.source }));
  });
});

async function checkedMirrorOptions(f, binding, previous) {
  const runtime = { git: f.runtime.git, flock: f.runtime.flock, home: f.dir, path: f.runtime.path,
    state: f.runtime.state, remoteSourceRoot: f.runtime.remoteSourceRoot };
  return { binding, origin: f.source, repo: f.repo, originIdentity: await resultOriginIdentity(f.repo, runtime), runtime,
    mirrorRoot: f.mirrorRoot, ...(previous ? { previous } : {}) };
}

test('checked INITIAL/FIRST inert mirrors retain raw checks and use separate correct baselines without source integration', async () => {
  await fixture(async f => {
    await writeFile(join(f.task.worktree, 'initial-only'), 'INITIAL inherited change\n');
    const first = await readyFirst(f);
    await writeFile(join(f.task.worktree, 'FIRST-only'), 'FIRST own change\n', { mode: 0o700 });
    await firstCheck(f, first);
    const { value, binding } = await collectFirst(f, first), initialBinding = checkedInitialBinding(f.task, f.runtimePath, digest(await readFile(f.runtimePath)));
    const initialOptions = await checkedMirrorOptions(f, initialBinding), currentOptions = await checkedMirrorOptions(f, binding, first.predecessor);
    const index = await readFile(join(f.repo, '.git', 'index')), registrations = f.remoteGit('worktree', 'list', '--porcelain');
    const initial = await importCheckedResult(first.predecessor, initialOptions), current = await importCheckedResult(value, currentOptions);
    assert.deepEqual(initial.changes.map(change => change.path), ['initial-only']);
    assert.deepEqual(current.changes.map(change => change.path), ['FIRST-only']);
    assert.equal(current.changesRelativeTo, 'previous-result'); assert.equal(current.previousFingerprint, first.predecessor.fingerprint);
    assert.equal(current.checks[0].passed, true); assert.equal(current.checks[0].currentToResult, true);
    assert.equal(current.currentLiveness, 'UNVERIFIED'); assert.equal(current.accepted, false); assert.equal(current.runnable, false);
    assert.deepEqual(JSON.parse(await readFile(join(current.mirror, 'previous.json'))), first.predecessor);
    assert.equal(await readFile(join(current.mirror, 'baseline/initial-only'), 'utf8'), 'INITIAL inherited change\n');
    assert.equal(await readFile(join(current.mirror, 'current/FIRST-only'), 'utf8'), 'FIRST own change\n');
    assert.equal((await lstat(join(current.mirror, 'current/FIRST-only'))).mode & 0o111, 0);
    assert.equal((await lstat(join(current.mirror, 'current/internal-link'))).isSymbolicLink(), false);
    const evidence = value.checks[0];
    assert.deepEqual(JSON.parse(await readFile(join(current.mirror, 'checks/0/journal.json'))), evidence.journal);
    for (const artifact of evidence.artifacts) assert.deepEqual(await readFile(join(current.mirror, 'checks/0', artifact.name)), Buffer.from(artifact.data, 'base64'));
    await assert.rejects(lstat(join(current.mirror, 'task.json')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(current.mirror, '.git')), { code: 'ENOENT' });
    await assert.rejects(importCheckedResult(value, { ...currentOptions, previous: undefined }));
    await assert.rejects(cleanupReviewMirror(value, currentOptions, { expectedIdentity: current.mirrorIdentity,
      disposition: 'discarded', summary: 'Legacy cleanup remains closed for checked mirrors.' }));
    assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index); assert.equal(f.remoteGit('worktree', 'list', '--porcelain'), registrations);
    await assert.rejects(lstat(join(f.repo, 'FIRST-only')), { code: 'ENOENT' });
    const request = review => ({ expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Retained synthetic result and review evidence.' });
    await cleanupCheckedMirror(first.predecessor, initialOptions, request(initial));
    await assert.rejects(lstat(initial.mirror), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse(await readFile(join(current.mirror, 'previous.json'))), first.predecessor);
    await assert.rejects(cleanupCheckedMirror(value, currentOptions, request(current), { guard: async () => {
      try { await lstat(join(current.mirror, 'checked-mirror-cleanup.json')); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      try { await lstat(join(current.mirror, 'previous.json')); } catch (error) { if (error.code === 'ENOENT') throw new Error('pause after predecessor copy deletion'); throw error; }
    } }), /pause after predecessor/);
    await assert.rejects(cleanupCheckedMirror(value, { ...currentOptions, previous: undefined }, request(current)));
    await cleanupCheckedMirror(value, currentOptions, request(current));
    await assert.rejects(lstat(current.mirror), { code: 'ENOENT' });
    assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index); assert.equal(f.remoteGit('worktree', 'list', '--porcelain'), registrations);
  });
});

test('checked review mirror materializes every full 1MiB FIRST log as private regular data, not a truncated report', async () => {
  const checks = Array.from({ length: 8 }, (_, index) => ({ kind: 'test', targets: [`//fixture:test${index}`] }));
  await fixture(async f => {
    const first = await readyFirst(f, false);
    for (let index = 0; index < 8; index++) await firstCheck(f, first, index);
    const { value, binding } = await collectFirst(f, first), options = await checkedMirrorOptions(f, binding, first.predecessor);
    const review = await importCheckedResult(value, options);
    assert.deepEqual(review.missingChecks, []); assert.equal(review.checks.length, 8);
    for (let index = 0; index < 8; index++) {
      const log = join(review.mirror, 'checks', String(index), 'output.log');
      assert.equal((await lstat(log)).size, 1024 * 1024); assert.equal((await lstat(log)).mode & 0o777, 0o600);
      assert.deepEqual(await readFile(log), Buffer.from(value.checks[index].artifacts[3].data, 'base64'));
    }
    const removed = await cleanupCheckedMirror(value, options, { expectedIdentity: review.mirrorIdentity,
      disposition: 'discarded', summary: 'Retained all synthetic max-log evidence independently.' });
    assert.equal(removed.remoteCleanup, false); await assert.rejects(lstat(review.mirror), { code: 'ENOENT' });
  }, 'max-log', checks);
});

test('checked FIRST receiver requires exact independent INITIAL predecessor, role/plan/runtime/profile and current check bytes', async () => {
  await fixture(async f => {
    const first = await readyFirst(f); await firstCheck(f, first);
    const { value, binding } = await collectFirst(f, first), validate = (v, previous = first.predecessor) =>
      validateCheckedFirstResult(v, { binding, origin: f.source, previous });
    const seal = v => { const { fingerprint: _, ...body } = v; v.fingerprint = digest(JSON.stringify(body)); return v; };
    for (const change of [v => v.binding.attempt = randomUUID(), v => v.binding.nonce = f.task.nonce,
      v => v.binding.revision.planHash = '0'.repeat(64), v => v.binding.revision.previousFingerprint = '0'.repeat(64),
      v => v.binding.revision.predecessor.sha256 = '0'.repeat(64), v => v.binding.revision.previousAttempt = randomUUID(),
      v => v.binding.profile = 'other', v => v.binding.runtime.sha256 = '0'.repeat(64),
      v => v.checks = structuredClone(first.predecessor.checks), v => v.artifacts[4] = null,
      v => v.artifacts[5] = first.predecessor.artifacts[5], v => v.status.nonce = f.task.nonce,
      v => v.status.attempt = null, v => v.kind = 'remote-checked-initial-result', v => v.accepted = true]) {
      const changed = structuredClone(value); change(changed); assert.throws(() => validate(seal(changed)));
    }
    assert.throws(() => validate(value, null)); assert.throws(() => validate(value, value));
    assert.throws(() => validateCheckedFirstResult(value, { binding, origin: f.source }));
    const altered = structuredClone(first.predecessor); altered.status.phase = 'ABSENT'; delete altered.status.id; delete altered.status.exitCode; seal(altered);
    assert.throws(() => validate(value, altered));
  });
});

test('checked FIRST collection independently requires both worker proofs/current idle state and exact receipt identity', async () => {
  await fixture(async f => {
    const first = await readyFirst(f);
    for (const root of [f.task.directory, first.directory]) for (const name of ['started.json', 'containment.json']) {
      const path = join(root, name), data = await readFile(path); await unlink(path);
      await assert.rejects(collectFirst(f, first)); await writeFile(path, data, { mode: 0o600 });
    }
    for (const phase of ['QUEUED', 'RUNNING', 'UNKNOWN', 'ADMISSION_UNKNOWN']) {
      f.rows.at(-1).phase = phase; await assert.rejects(collectFirst(f, first));
    }
    f.rows.at(-1).phase = 'EXITED';
    for (const stoppedAttempt of [undefined, first.input.attempt]) await assert.rejects(collectFirst(f, first,
      { stopped: async (_task, attempt) => { if (attempt === stoppedAttempt) throw new Error('simulated populated worker scope'); } }));
    const created = f.rows.at(-1).created; f.rows.at(-1).created = 'foreign-row'; await assert.rejects(collectFirst(f, first)); f.rows.at(-1).created = created;
    f.rows.push({ id: 99, created, phase: 'EXITED', label: 'foreign-job', references: [f.task.id] }); await assert.rejects(collectFirst(f, first)); f.rows.pop();
    f.rows.pop(); const absent = await collectFirst(f, first); assert.equal(absent.value.status.phase, 'ABSENT'); assert.equal(absent.value.status.exitCode, undefined);
  });
});

test('checked FIRST refuses changed INITIAL controls, orphan current artifacts and late source/policy/status/report drift', async () => {
  for (const target of ['INITIAL', 'FIRST']) await fixture(async f => {
    const first = await readyFirst(f);
    if (target === 'INITIAL') await writeFile(join(f.task.directory, 'report.md'), 'changed INITIAL history', { mode: 0o600 });
    else { await writeFile(join(first.directory, 'check-unknown.json'), '{}', { mode: 0o600 }); }
    await assert.rejects(collectFirst(f, first));
  });
  for (const target of ['source', 'policy', 'status', 'report']) await fixture(async f => {
    const first = await readyFirst(f); let calls = 0;
    await assert.rejects(collectFirst(f, first, { observe: async id => {
      if (++calls === 3) {
        if (target === 'source') await writeFile(join(f.task.worktree, 'late-FIRST-source'), 'late source');
        if (target === 'policy') await writeFile(f.task.execution.policy.path, 'changed policy');
        if (target === 'report') await writeFile(join(first.directory, 'report.md'), 'late report', { mode: 0o600 });
        if (target === 'status') f.rows.at(-1).phase = 'KILLED';
      }
      return f.observe(id);
    } }));
    assert.equal(calls, 3);
  });
});

test('checked FIRST refuses oversized current logs and unsafe report aliases without truncation or borrowing', async () => {
  await fixture(async f => {
    const first = await readyFirst(f, false), execution = await firstCheck(f, first);
    await assert.rejects(collectFirst(f, first));
    assert.ok((await lstat(join(execution.artifacts, 'output.log'))).size > 1024 * 1024);
  }, 'large-log');
  await fixture(async f => {
    const first = await readyFirst(f), report = join(first.directory, 'report.md');
    await writeFile(report, Buffer.alloc(1024 * 1024 + 1), { mode: 0o600 }); await assert.rejects(collectFirst(f, first));
    assert.equal((await lstat(report)).size, 1024 * 1024 + 1);
    const other = join(f.runtime.home, 'foreign-report'); await writeFile(other, 'untouched public fixture', { mode: 0o600 });
    await unlink(report); await symlink(other, report); await assert.rejects(collectFirst(f, first)); await unlink(report);
    await link(other, report); await assert.rejects(collectFirst(f, first)); assert.equal(await readFile(other, 'utf8'), 'untouched public fixture');
  });
});

test('checked FIRST fresh failed/stale/missing outcomes are honest and never inherit INITIAL passes', async () => {
  for (const mode of ['failed-check', 'source-after', 'normal']) await fixture(async f => {
    const first = await readyFirst(f, false), execution = await firstCheck(f, first);
    if (mode === 'normal') await unlink(join(execution.artifacts, 'output.log'));
    const { value, validated } = await collectFirst(f, first);
    assert.equal(value.checks[0].outcome.state, mode === 'failed-check' ? 'COMPLETE' : mode === 'source-after' ? 'STALE' : 'INCOMPLETE');
    assert.equal(value.checks[0].outcome.passed, false); assert.deepEqual(validated.missingChecks, [0]);
  }, mode);
});

test('checked FIRST retains eight full current 1MiB logs separately from its INITIAL predecessor', async () => {
  const checks = Array.from({ length: 8 }, (_, index) => ({ kind: 'test', targets: [`//fixture:test${index}`] }));
  await fixture(async f => {
    const first = await readyFirst(f, false);
    for (let index = 0; index < 8; index++) await firstCheck(f, first, index);
    const { value, validated } = await collectFirst(f, first);
    assert.deepEqual(validated.missingChecks, []); assert.equal(value.checks.length, 8);
    for (const check of value.checks) { assert.equal(check.artifacts[3].bytes, 1024 * 1024); assert.equal(check.journal.claim.request.binding.attempt, first.input.attempt); }
    assert.equal(first.predecessor.checks.every(check => check.outcome.state === 'NOT_RUN'), true);
  }, 'max-log', checks);
});

test('checked FIRST lost enqueue reply remains permanently fenced and inspect-only, never re-adds/re-enqueues', async () => {
  await fixture(async f => {
    const first = await firstCandidate(f);
    first.backend.enqueue = async () => { f.rows.at(-1).phase = 'QUEUED'; throw new Error('lost enqueue reply'); };
    await assert.rejects(first.admit(), /ADMISSION_UNKNOWN/);
    await assert.rejects(first.admit(), /ALREADY_CLAIMED/); assert.equal(first.adds(), 1);
    const inspected = await inspectRemoteRevisionAdmission(f.runtimePath, { task: f.task.id, attempt: first.input.attempt,
      expectedHost: f.task.executionHost, nonce: first.request.nonce }, { backend: first.backend });
    assert.equal(inspected.phase, 'QUEUED'); assert.equal(inspected.admission, 'UNCERTAIN'); assert.equal(inspected.recovery, 'INSPECT_ONLY');
  });
});

async function checkedCleanupFixture(f, first = false) {
  const revision = first ? await readyFirst(f, false) : null;
  const result = first ? (await collectFirst(f, revision)).value : (await collectChecked(f)).value;
  const request = { task: f.task.id, ...(first ? { attempt: revision.input.attempt } : {}), expectedHost: f.task.executionHost,
    expectedNonce: result.binding.nonce, expectedFingerprint: result.fingerprint, disposition: 'discarded', summary: 'Complete synthetic evidence retained outside scratch.' };
  const options = { observe: f.observe, ...f.options, result, previous: revision?.predecessor ?? null };
  const cleanup = extra => (first ? cleanupCheckedFirstWorkspace : cleanupCheckedInitialWorkspace)(f.runtimePath, request, { ...options, ...extra });
  const { disposition: _disposition, summary: _summary, ...query } = request;
  const inspect = () => (first ? inspectCheckedFirstCleanup : inspectCheckedInitialCleanup)(f.runtimePath, query, options);
  return { request, options, result, cleanup, inspect, plan: join(f.task.directory, first ? 'remote-revision-cleanup.json' : 'remote-cleanup.json'),
    seal: join(f.task.directory, first ? 'remote-revision-cleanup-closing.json' : 'remote-cleanup-closing.json') };
}
const cleanupAbsent = path => assert.rejects(lstat(path), { code: 'ENOENT' });

for (const first of [false, true]) {
  test(`checked remote ${first ? 'FIRST' : 'INITIAL'} cleanup removes only three private roots and retains source, approval and permanent journal`, async () => {
    await fixture(async f => {
      if (!first) await f.run();
      const c = await checkedCleanupFixture(f, first), source = await readFile(join(f.repo, '.git', 'index'));
      const journal = await inspectCheckJournal(f.runtime), policy = await readFile(f.task.execution.policy.path);
      const result = await c.cleanup(); assert.equal(result.archived, false); assert.equal(result.localMirrorCleanup, false);
      assert.equal(result.removed.length, 3); for (const path of result.removed) await cleanupAbsent(path);
      assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), source);
      assert.deepEqual(await readFile(f.task.execution.policy.path), policy); assert.deepEqual(await inspectCheckJournal(f.runtime), journal);
      assert.ok((await lstat(f.mirrorRoot)).isDirectory());
      const seen = await c.inspect(); assert.equal(seen.cleanup, 'NO_PLAN'); assert.equal(seen.historicalCompletion, false);
      assert.deepEqual(Object.values(seen.pathsPresent), [false, false, false]);
      await assert.rejects(c.cleanup()); // absence cannot fabricate an ACK
    });
  });
  test(`checked remote ${first ? 'FIRST' : 'INITIAL'} planned interruption requires full originals and the identical cleanup intent`, async () => {
    await fixture(async f => {
      const c = await checkedCleanupFixture(f, first);
      await assert.rejects(c.cleanup({ guard: () => { if (existsSync(c.plan)) throw new Error('stop-after-plan'); } }), /stop-after-plan/);
      assert.equal((await c.inspect()).cleanup, 'PLANNED'); await cleanupAbsent(c.seal);
      const alternate = { ...c.request, summary: 'different intent' };
      await assert.rejects((first ? cleanupCheckedFirstWorkspace : cleanupCheckedInitialWorkspace)(f.runtimePath, alternate, c.options));
      await assert.rejects(cleanupRemoteWorkspace(f.runtimePath, { ...f.request, expectedFingerprint: c.result.fingerprint,
        disposition: 'discarded', summary: 'legacy must refuse checked plans' }, { observe: f.observe }));
      assert.equal((await c.cleanup()).removed.length, 3);
    });
  });
  test(`checked remote ${first ? 'FIRST' : 'INITIAL'} sealed subset resumes after worktree and task-manifest loss with fresh live gates`, async () => {
    await fixture(async f => {
      const c = await checkedCleanupFixture(f, first);
      await assert.rejects(c.cleanup({ guard: () => {
        if (existsSync(c.seal) && !existsSync(f.task.repo + '.worktrees')) throw new Error('stop-after-worktrees');
      } }), /stop-after-worktrees/);
      await cleanupAbsent(f.task.repo + '.worktrees'); assert.ok((await lstat(f.task.repo)).isDirectory());
      await unlink(join(f.task.directory, 'task.json'));
      assert.equal((await c.inspect()).closingSealed, true);
      await assert.rejects(c.cleanup({ observe: async () => ({ namespace: f.task.namespace,
        tasks: [...f.rows, { id: 99, created: new Date().toISOString(), label: 'unknown', phase: 'RUNNING', references: [f.task.id] }] }) }));
      await assert.rejects(c.cleanup({ observeScopes: async () => ({ executionHost: f.task.executionHost, scopes: ['unknown.scope'] }) }));
      assert.equal((await c.cleanup()).removed.length, 3);
    });
  });
  test(`checked remote ${first ? 'FIRST' : 'INITIAL'} closing flag without seal cannot authorize missing originals`, async () => {
    await fixture(async f => {
      const c = await checkedCleanupFixture(f, first);
      await assert.rejects(c.cleanup({ guard: () => {
        if (existsSync(c.plan) && JSON.parse(readFileSync(join(f.task.directory, 'task.json'))).closing && !existsSync(c.seal)) throw new Error('stop-before-seal');
      } }), /stop-before-seal/);
      await cleanupAbsent(c.seal);
      await rm(f.task.repo + '.worktrees', { recursive: true }); // synthetic interruption/corruption only
      await assert.rejects(c.cleanup()); await cleanupAbsent(c.seal);
      assert.ok((await lstat(c.plan)).isFile()); assert.ok((await lstat(f.task.repo)).isDirectory());
    });
  });
  test(`checked remote ${first ? 'FIRST' : 'INITIAL'} subset refuses changed or extra data and missing permanent fences`, async () => {
    await fixture(async f => {
      const c = await checkedCleanupFixture(f, first);
      await assert.rejects(c.cleanup({ guard: () => {
        if (existsSync(c.seal) && !existsSync(f.task.repo + '.worktrees')) throw new Error('stop-for-tamper');
      } }), /stop-for-tamper/);
      const extra = join(f.task.directory, 'real-operational-note'); await writeFile(extra, 'must retain');
      await assert.rejects(c.cleanup()); assert.equal(await readFile(extra, 'utf8'), 'must retain'); await unlink(extra);
      const nonce = join(f.runtime.state, '.locks', 'nonce-' + f.task.nonce); await writeFile(nonce, 'changed');
      await assert.rejects(c.cleanup()); await writeFile(nonce, '');
      assert.equal((await c.cleanup()).removed.length, 3);
    });
  });
}

for (const mode of ['normal', 'failed-check', 'source-after']) test(`checked remote cleanup permits honest ${mode} outcomes, never requires a passing test`, async () => {
  await fixture(async f => {
    await f.run(); const c = await checkedCleanupFixture(f);
    assert.equal(c.result.checks[0].outcome.state, mode === 'source-after' ? 'STALE' : 'COMPLETE');
    assert.equal((await c.cleanup()).removed.length, 3);
  }, mode);
});

test('checked remote cleanup blocks INCOMPLETE outcomes and unsafe or protected task contents without planning', async () => {
  await fixture(async f => {
    const execution = await f.run(); await unlink(join(execution.artifacts, 'output.log'));
    const c = await checkedCleanupFixture(f); assert.equal(c.result.checks[0].outcome.state, 'INCOMPLETE');
    await assert.rejects(c.cleanup()); await cleanupAbsent(c.plan);
  });
  await fixture(async f => {
    const c = await checkedCleanupFixture(f), path = join(f.task.directory, 'main-session');
    await assert.rejects(c.cleanup({ sessionFiles: [path] })); await cleanupAbsent(c.plan);
    await link(join(f.task.worktree, 'nested', 'file'), join(f.task.worktree, 'hardlink'));
    await assert.rejects(c.cleanup()); await cleanupAbsent(c.plan);
  });
});

test('checked remote FIRST cleanup validates and preserves BOTH attempts check journals and full retained logs', async () => {
  await fixture(async f => {
    const first = await readyFirst(f, true); await firstCheck(f, first);
    const { value: result } = await collectFirst(f, first), journal = await inspectCheckJournal(f.runtime);
    assert.equal(journal.checks.length, 2);
    for (const envelope of [first.predecessor, result]) assert.equal(envelope.checks[0].artifacts[3].bytes, 1024 * 1024);
    const req = { task: f.task.id, attempt: first.input.attempt, expectedHost: f.task.executionHost, expectedNonce: first.request.nonce,
      expectedFingerprint: result.fingerprint, disposition: 'discarded', summary: 'Both independent envelopes/full logs retained.' };
    const options = { observe: f.observe, ...f.options, result, previous: first.predecessor };
    await assert.rejects(cleanupCheckedFirstWorkspace(f.runtimePath, req, { ...options, previous: null }));
    const removed = await cleanupCheckedFirstWorkspace(f.runtimePath, req, options); assert.equal(removed.removed.length, 3);
    assert.deepEqual(await inspectCheckJournal(f.runtime), journal);
    for (const envelope of [first.predecessor, result]) assert.equal(envelope.checks[0].artifacts[3].bytes, 1024 * 1024);
  }, 'max-log');
});

test('checked remote cleanup protects missing session leaves and dangling symlink aliases without adopting them', async () => {
  await fixture(async f => {
    const c = await checkedCleanupFixture(f), alias = join(f.dir, 'session-alias');
    await symlink(f.task.directory, alias);
    await assert.rejects(c.cleanup({ sessionFiles: [join(alias, 'not-yet-created')] })); await cleanupAbsent(c.plan);
    await unlink(alias); await symlink(join(f.task.directory, 'not-yet-created'), alias);
    await assert.rejects(c.cleanup({ sessionFiles: [alias] })); await cleanupAbsent(c.plan);
    assert.ok((await lstat(alias)).isSymbolicLink());
  });
});

test('checked remote cleanup captures caller result/request/callback data and refuses a late permanent-fence change', async () => {
  await fixture(async f => {
    const c = await checkedCleanupFixture(f);
    const options = { ...c.options, result: structuredClone(c.result) }, request = structuredClone(c.request);
    options.guard = () => { options.result.fingerprint = '0'.repeat(64); request.expectedNonce = randomUUID(); options.observe = () => assert.fail('retargeted callback'); };
    assert.equal((await cleanupCheckedInitialWorkspace(f.runtimePath, request, options)).removed.length, 3);
  });
  await fixture(async f => {
    const c = await checkedCleanupFixture(f), nonce = join(f.runtime.state, '.locks', 'nonce-' + f.task.nonce);
    await assert.rejects(c.cleanup({ guard: () => { if (existsSync(c.plan)) writeFileSync(nonce, 'late change'); } }));
    assert.ok((await lstat(c.plan)).isFile()); assert.ok((await lstat(f.task.worktree)).isDirectory()); await cleanupAbsent(c.seal);
  });
});

test('checked remote cleanup refuses changed protected input and corrupt re-sealed role proof, retaining planned data', async () => {
  await fixture(async f => {
    const c = await checkedCleanupFixture(f);
    await assert.rejects(c.cleanup({ guard: () => { if (existsSync(c.plan)) throw new Error('planned'); } }), /planned/);
    const file = join(f.task.worktree, 'nested', 'file'); await writeFile(file, 'changed protected dependency input');
    await assert.rejects(c.cleanup()); assert.ok((await lstat(c.plan)).isFile()); await cleanupAbsent(c.seal);
  });
  await fixture(async f => {
    const c = await checkedCleanupFixture(f, true);
    await assert.rejects(c.cleanup({ guard: () => { if (existsSync(c.plan)) throw new Error('planned'); } }), /planned/);
    const plan = JSON.parse(await readFile(c.plan)); plan.revision.admission.claim.nonce = f.task.nonce;
    const { fingerprint: _fingerprint, ...body } = plan; plan.fingerprint = digest(JSON.stringify(body));
    await writeFile(c.plan, JSON.stringify(plan));
    await assert.rejects(c.cleanup()); assert.ok((await lstat(f.task.worktree)).isDirectory()); await cleanupAbsent(c.seal);
  });
});

for (const first of [false, true]) test(`checked remote ${first ? 'FIRST' : 'INITIAL'} final seal/plan-unlink ambiguity refuses without recreating evidence or ACK`, async () => {
  await fixture(async f => {
    const c = await checkedCleanupFixture(f, first);
    await assert.rejects(c.cleanup({ guard: () => {
      if (existsSync(c.seal) && !existsSync(f.task.repo + '.worktrees')) throw new Error('sealed synthetic fixture');
    } }), /sealed synthetic fixture/);
    // Synthetic final-phase crash prefix, not an actual power-cut test: payload,
    // manifest and closing seal are gone; only the original plan remains.
    const planBytes = await readFile(c.plan), planName = first ? 'remote-revision-cleanup.json' : 'remote-cleanup.json';
    await rm(f.task.repo, { recursive: true });
    for (const name of await readdir(f.task.directory)) if (name !== planName) await rm(join(f.task.directory, name), { recursive: true });
    await assert.rejects(c.cleanup()); await assert.rejects(c.inspect());
    assert.deepEqual(await readFile(c.plan), planBytes); assert.deepEqual(await readdir(f.task.directory), [planName]);
    await unlink(c.plan); // next possible crash prefix: empty root, no witness
    await assert.rejects(c.cleanup());
    const seen = await c.inspect();
    assert.equal(seen.cleanup, 'NO_PLAN'); assert.equal(seen.historicalCompletion, false); assert.equal(seen.recovery, 'INSPECT_ONLY');
    assert.deepEqual(Object.values(seen.pathsPresent), [false, false, true]);
    assert.deepEqual(await readdir(f.task.directory), []);
  });
});

test('checked remote INITIAL NO_PLAN inspection is presence-only with a syntactic nonce, never deletion authority', async () => {
  await fixture(async f => {
    const c = await checkedCleanupFixture(f), wrong = { ...f.request, expectedNonce: randomUUID(), expectedFingerprint: c.result.fingerprint };
    const seen = await inspectCheckedInitialCleanup(f.runtimePath, wrong, c.options);
    assert.deepEqual(seen, { task: f.task.id, cleanup: 'NO_PLAN', pathsPresent: { worktrees: true, repo: true, scratch: true },
      accepted: false, historicalCompletion: false, recovery: 'INSPECT_ONLY' });
    await assert.rejects(cleanupCheckedInitialWorkspace(f.runtimePath, { ...c.request, expectedNonce: wrong.expectedNonce }, c.options));
    await cleanupAbsent(c.plan); await cleanupAbsent(c.seal);
    assert.ok((await lstat(f.task.worktree)).isDirectory());
  });
});

const inertPolicy = { version: 1, inertAgentFiles: [...INERT_AGENT_FILES] };
const inertFixture = { checkedSourcePolicy: inertPolicy, prepareSource: async ({ repo, git }) => {
  for (const dir of ['.agents/skills/gitea-ci', '.agents/skills/mailhub-analysis']) await mkdir(join(repo, dir), { recursive: true, mode: 0o700 });
  const skill = join(repo, INERT_AGENT_FILES[0]);
  await writeFile(skill, 'staged inert source, not instructions\n', { mode: 0o600 }); git('add', '--', INERT_AGENT_FILES[0]);
  await writeFile(skill, 'working inert source, never instructions\n'); await chmod(skill, 0o700);
  await writeFile(join(repo, INERT_AGENT_FILES[1]), 'untracked inert skill\n', { mode: 0o600 });
  await writeFile(join(repo, INERT_AGENT_FILES[2]), '{"inert":true}\n', { mode: 0o600 });
} };

test('inert agent data preserves dirty provenance through checked INITIAL/FIRST, checks, mirrors and two-sided scratch disposal', async () => {
  await fixture(async f => {
    assert.equal(f.source.version, 2); assert.deepEqual(f.source.sourcePolicy, inertPolicy);
    assert.deepEqual(taskSourceOptions(f.task), { sourcePolicy: inertPolicy });
    assert.equal(f.source.head.files.some(file => file.path.startsWith('.agents/')), false);
    assert.equal(f.source.baseline.find(file => file.path === INERT_AGENT_FILES[0]).mode, '100755');
    const bytes = await readFile(join(f.task.worktree, INERT_AGENT_FILES[0]));
    await assert.rejects(writable(f.task, INERT_AGENT_FILES[0]), /agent\/Git configuration/);
    await assertTaskInertSource(f.task, f.runtime);
    const first = await readyFirst(f, false);
    await writeFile(join(f.task.worktree, 'ordinary-code-change'), 'normal implementation edits remain allowed');
    await firstCheck(f, first);
    const { value, binding } = await collectFirst(f, first);
    assert.equal(value.source.version, 2); assert.equal(value.checks[0].outcome.passed, true);
    const options = await checkedMirrorOptions(f, binding, first.predecessor), mirror = await importCheckedResult(value, options);
    assert.deepEqual(await readFile(join(mirror.mirror, 'current', INERT_AGENT_FILES[0])), bytes);
    assert.equal((await lstat(join(mirror.mirror, 'current', INERT_AGENT_FILES[0]))).mode & 0o111, 0);
    assert.equal(mirror.changes.some(change => change.path.startsWith('.agents/')), false);
    const result = await cleanupCheckedFirstWorkspace(f.runtimePath, { task: f.task.id, attempt: first.input.attempt, expectedHost: f.task.executionHost,
      expectedNonce: first.request.nonce, expectedFingerprint: value.fingerprint, disposition: 'discarded', summary: 'Retained v2 inert-source INITIAL/FIRST results.' },
    { observe: f.observe, ...f.options, result: value, previous: first.predecessor });
    assert.equal(result.removed.length, 3);
    await cleanupCheckedMirror(value, options, { expectedIdentity: mirror.mirrorIdentity, disposition: 'discarded', summary: 'Retained complete v2 inert mirror evidence.' });
    await cleanupAbsent(mirror.mirror);
    assert.equal((await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: inertPolicy })).fingerprint, f.source.fingerprint);
  }, 'normal', undefined, inertFixture);
});

for (const change of ['bytes', 'mode', 'delete', 'new', 'ignored', 'symlink']) test(`inert agent ${change} drift refuses checked execution and collection, never becomes instructions`, async () => {
  await fixture(async f => {
    const path = join(f.task.worktree, INERT_AGENT_FILES[0]);
    if (change === 'bytes') await writeFile(path, 'changed');
    if (change === 'mode') await chmod(path, 0o600);
    if (change === 'delete') await unlink(path);
    if (change === 'new') await writeFile(join(f.task.worktree, '.agents', 'UNAPPROVED.md'), 'not allowed');
    if (change === 'ignored') {
      await writeFile(join(f.task.worktree, '.gitignore'), '.agents/hidden\n');
      await writeFile(join(f.task.worktree, '.agents', 'hidden'), 'must not be hidden from the physical guard');
    }
    if (change === 'symlink') { await unlink(path); await symlink('../../source.txt', path); }
    await assert.rejects(assertTaskInertSource(f.task, f.runtime));
    await assert.rejects(f.run()); await assert.rejects(collectChecked(f));
    assert.ok((await lstat(f.task.directory)).isDirectory());
  }, 'normal', undefined, inertFixture);
});

test('inert nonempty policy with all files absent creates a private RO-bindable root without inventing Git entries', async () => {
  await fixture(async f => {
    assert.equal(f.source.version, 2); assert.equal(f.source.baseline.some(file => file.path.startsWith('.agents')), false);
    assert.equal((await lstat(join(f.task.worktree, '.agents'))).mode & 0o777, 0o700);
    await assertTaskInertSource(f.task, f.runtime);
    const { value } = await collectChecked(f); assert.equal(value.source.baseline.some(file => file.path.startsWith('.agents')), false);
    await mkdir(join(f.task.worktree, '.agents', 'skills', 'gitea-ci'), { recursive: true, mode: 0o700 });
    await writeFile(join(f.task.worktree, INERT_AGENT_FILES[0]), 'newly present data must refuse');
    await assert.rejects(collectChecked(f));
  }, 'normal', undefined, { checkedSourcePolicy: inertPolicy });
});

for (const firstRole of [false, true]) test(`inert agent ${firstRole ? 'FIRST' : 'INITIAL'} receiver refuses re-sealed valid source mutation, not just malformed hashes`, async () => {
  await fixture(async f => {
    const first = firstRole ? await readyFirst(f, false) : null;
    const { value, binding } = firstRole ? await collectFirst(f, first) : await collectChecked(f);
    await writeFile(join(f.task.worktree, INERT_AGENT_FILES[0]), 'changed inert content');
    const source = await exportSourceSnapshot(f.task.worktree, f.runtime, taskSourceOptions(f.task));
    const bad = { ...value, source, fingerprint: '0'.repeat(64) };
    const canonical = canonicalCheckedAttemptResult(bad, binding, bad.kind);
    bad.fingerprint = checkedFingerprint(canonical);
    const options = await checkedMirrorOptions(f, binding, first?.predecessor);
    assert.throws(() => firstRole ? validateCheckedFirstResult(bad, options) : validateCheckedInitialResult(bad, options));
    await assert.rejects(importCheckedResult(bad, options));
    assert.deepEqual(await readdir(f.mirrorRoot), []);
    const request = { task: f.task.id, ...(firstRole ? { attempt: first.input.attempt } : {}), expectedHost: f.task.executionHost,
      expectedNonce: binding.nonce, expectedFingerprint: bad.fingerprint, disposition: 'discarded', summary: 'Forged current source must not authorize cleanup.' };
    await assert.rejects((firstRole ? cleanupCheckedFirstWorkspace : cleanupCheckedInitialWorkspace)(f.runtimePath, request,
      { observe: f.observe, ...f.options, result: bad, previous: first?.predecessor ?? null }));
    await cleanupAbsent(join(f.task.directory, firstRole ? 'remote-revision-cleanup.json' : 'remote-cleanup.json'));
  }, 'normal', undefined, inertFixture);
});

for (const first of [false, true]) test(`inert agent ${first ? 'FIRST' : 'INITIAL'} sealed cleanup validates frozen v2 data after source and manifest are gone`, async () => {
  await fixture(async f => {
    const c = await checkedCleanupFixture(f, first);
    await assert.rejects(c.cleanup({ guard: () => {
      if (existsSync(c.seal) && !existsSync(f.task.repo + '.worktrees')) throw new Error('inert sealed subset');
    } }), /inert sealed subset/);
    await unlink(join(f.task.directory, 'task.json'));
    assert.equal((await c.inspect()).closingSealed, true);
    const bad = structuredClone(c.options.result); bad.source.sourcePolicy.inertAgentFiles = [];
    await assert.rejects(c.cleanup({ result: bad }));
    assert.equal((await c.cleanup()).removed.length, 3);
  }, 'normal', undefined, inertFixture);
});
