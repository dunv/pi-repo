// Real filesystem/fsync/flock; synthetic current check scopes; no worker,
// systemd, model, preparation, network or production data access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rename, symlink, link, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { currentExecutionHost } from '../execution-host.mjs';
import { withCheckAdmissionLock, withHeavyCheckExecutionLock } from '../lock.mjs';
import { checkScopeName } from '../check-containment.mjs';
import { claimCheckRequest, dispatchCheckRequest, startCheckRequest, inspectCheckJournal, assertCheckJournalIdle, checkJournalRequest } from '../check-journal.mjs';

const missing = () => Object.assign(new Error('synthetic scope absence'), { code: 'ENOENT' });
async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'check-journal-'));
  try {
    const state = join(root, 'state'); await mkdir(state, { mode: 0o700 }); await mkdir(join(state, '.locks'), { mode: 0o700 });
    const runtime = { state, flock: execFileSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).trim(),
      executionHostId: 'journal-fixture', remoteExecutionProtocol: 4, remoteCheckProtocol: 1, workerSlice: 'pi-delegates.slice' };
    const executionHost = await currentExecutionHost(runtime), boot = randomUUID(), units = new Map(); let current;
    const cgroup = scope => `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`;
    const forPath = path => {
      for (const [scope, value] of units) if (path === '/sys/fs/cgroup' + cgroup(scope) && value.present) return value;
      throw missing();
    };
    const fs = {
      async readFile(path) {
        if (path === '/proc/self/cgroup' && current) return '0::' + cgroup(current) + '\n';
        if (path === '/proc/sys/kernel/random/boot_id') return boot + '\n';
        if (path.endsWith('/cgroup.events')) return `populated ${forPath(path.slice(0, -14)).populated ? 1 : 0}\nfrozen 0\n`;
        throw missing();
      },
      async realpath(path) { forPath(path); return path; },
      async lstat(path) { const value = forPath(path); return { ino: value.inode, dev: 42, isDirectory: () => true, isSymbolicLink: () => false }; },
    };
    const observeScopes = async () => ({ executionHost, scopes: [...units].filter(([, value]) => value.present).map(([scope]) => scope) });
    const options = { observeScopes, fs }, request = () => ({ version: 1,
      binding: { version: 1, task: randomUUID(), attempt: null, index: 0, nonce: randomUUID(), executionHost },
      workerNonce: randomUUID(), taskPlanHash: 'a'.repeat(64), runtime: { path: '/immutable/runtime.json', sha256: 'b'.repeat(64) },
      prepared: { path: '/independently-approved/remote-template.json', sha256: 'c'.repeat(64) }, policySha256: 'd'.repeat(64),
      verificationFingerprint: 'e'.repeat(64), profile: 'private', check: { kind: 'test', targets: ['//tools/devshell:bazel_action_env_test'] } });
    const query = claim => ({ nonce: claim.request.binding.nonce, expectedFingerprint: claim.fingerprint });
    const enter = binding => { const scope = checkScopeName(binding); current = scope;
      units.set(scope, { present: true, populated: true, inode: units.size + 123 }); };
    const leave = binding => { units.get(checkScopeName(binding)).present = false; current = undefined; };
    const start = claim => { enter(claim.request.binding); return startCheckRequest(runtime, query(claim), { fs }); };
    const registry = join(state, '.locks', 'checks');
    await fn({ root, runtime, registry, request, query, enter, leave, start, options, units, fs, executionHost });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('inspection leaves an absent registry absent; unsupported runtimes refuse before journal writes', async () => {
  await fixture(async f => {
    assert.deepEqual((await inspectCheckJournal(f.runtime)).checks, []);
    await assert.rejects(readFile(join(f.runtime.state, '.locks', 'check-registry.json')), { code: 'ENOENT' });
    assert.equal((await assertCheckJournalIdle(f.runtime, f.options)).idle, true);
    for (const change of [{ remoteExecutionProtocol: 3 }, { remoteCheckProtocol: undefined }, { workerSlice: 'other.slice' }]) {
      await assert.rejects(claimCheckRequest({ ...f.runtime, ...change }, f.request(), f.options));
    }
    assert.deepEqual((await readdir(join(f.runtime.state, '.locks'))).filter(name => name !== '.check-admission'), []);
  });
});

test('claim, dispatch and startup are separate one-shot facts; pending dispatch is not idle', async () => {
  await fixture(async f => {
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options);
    let inspection = await inspectCheckJournal(f.runtime);
    assert.equal(inspection.checks[0].stage, 'CLAIM_RECORDED'); assert.equal(inspection.currentLiveness, 'UNVERIFIED');
    assert.equal(inspection.replayAllowed, false); await assert.rejects(assertCheckJournalIdle(f.runtime, f.options));
    let calls = 0;
    await dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send: async ticket => {
      calls++; assert.deepEqual(ticket, claim);
      // Startup re-enters the short host gate: dispatch must have released it.
      await f.start(ticket);
    } });
    assert.equal(calls, 1); inspection = await inspectCheckJournal(f.runtime);
    assert.equal(inspection.checks[0].stage, 'START_RECORDED');
    await assert.rejects(startCheckRequest(f.runtime, f.query(claim), { fs: f.fs }));
    await assert.rejects(assertCheckJournalIdle(f.runtime, f.options));
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), f.options));
    f.leave(claim.request.binding);
    const idle = await assertCheckJournalIdle(f.runtime, f.options);
    assert.equal(idle.idle, true); assert.equal(idle.completionVerified, false);
    assert.equal(idle.replayAllowed, false);
  });
});

test('lost launch reply never invokes the callback again, even with absent job/scope and new identities', async () => {
  await fixture(async f => {
    const request = f.request(), claim = await claimCheckRequest(f.runtime, request, f.options); let calls = 0;
    const send = async () => { calls++; throw new Error('lost reply'); };
    await assert.rejects(dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send }));
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'DISPATCH_RECORDED');
    await assert.rejects(dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send }));
    await assert.rejects(claimCheckRequest(f.runtime, request, f.options));
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), f.options));
    assert.equal(calls, 1);
  });
});

test('a surviving check blocks new heavy work after worker/lock parent loss; empty scope is not a pass', async () => {
  await fixture(async f => {
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options);
    await assert.rejects(dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send: async ticket => {
      await f.start(ticket); throw new Error('parent reply lost, check still alive');
    } }));
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), f.options));
    const known = f.units.get(checkScopeName(claim.request.binding)); known.populated = false;
    assert.equal((await assertCheckJournalIdle(f.runtime, f.options)).completionVerified, false);
    const next = await claimCheckRequest(f.runtime, f.request(), f.options);
    assert.notEqual(next.request.binding.nonce, claim.request.binding.nonce);
    assert.equal((await inspectCheckJournal(f.runtime)).checks.length, 2);
  });
});

test('the same attempt/index cannot be reclaimed after genuine current idle, including fresh nonce or changed source', async () => {
  await fixture(async f => {
    const request = f.request(), claim = await claimCheckRequest(f.runtime, request, f.options);
    await dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send: f.start }); f.leave(request.binding);
    for (const alternative of [request, { ...request, verificationFingerprint: 'f'.repeat(64), binding: { ...request.binding, nonce: randomUUID() } }]) {
      await assert.rejects(claimCheckRequest(f.runtime, alternative, f.options));
    }
    const first = structuredClone(request); first.binding.attempt = randomUUID(); first.binding.nonce = randomUUID(); first.workerNonce = randomUUID();
    assert.equal((await claimCheckRequest(f.runtime, first, f.options)).request.binding.attempt, first.binding.attempt);
  });
});

test('concurrent first claims serialize through the same gate and cannot both reserve a heavy slot', async () => {
  await fixture(async f => {
    const outcomes = await Promise.allSettled([claimCheckRequest(f.runtime, f.request(), f.options), claimCheckRequest(f.runtime, f.request(), f.options)]);
    assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 1);
    assert.equal((await inspectCheckJournal(f.runtime)).checks.length, 1);
  });
});

test('outer heavy execution uses one real host inode and serializes whole callbacks, separately from admission', async () => {
  await fixture(async f => {
    let releaseFirst, enteredFirst;
    const release = new Promise(resolve => { releaseFirst = resolve; }), entered = new Promise(resolve => { enteredFirst = resolve; });
    const events = [];
    const first = withHeavyCheckExecutionLock(f.runtime, async () => {
      events.push('first'); enteredFirst(); await release; return 1;
    });
    await entered;
    try {
      const lock = join(f.runtime.state, '.locks', '.check-execution');
      assert.throws(() => execFileSync(f.runtime.flock, ['--nonblock', lock, process.execPath, '-e', 'process.exit(0)']), error => error.status === 1);
      // A short admission inspection can still finish while heavy work owns its
      // separate mutex, so startup/inspection do not deadlock behind the check.
      assert.deepEqual((await inspectCheckJournal(f.runtime)).checks, []);
      const second = withHeavyCheckExecutionLock(f.runtime, async () => { events.push('second'); return 2; });
      assert.deepEqual(events, ['first']); releaseFirst();
      assert.deepEqual(await Promise.all([first, second]), [1, 2]);
      assert.deepEqual(events, ['first', 'second']);
    } finally { releaseFirst(); await first; }
    await assert.rejects(withHeavyCheckExecutionLock({ ...f.runtime, remoteExecutionProtocol: 3 }, async () => {}));
  });
});

test('a replaced gate inode is refused after blocking acquisition, before the second callback', async () => {
  await fixture(async f => {
    let releaseFirst, enteredFirst, notify, secondEntered = false;
    const release = new Promise(resolve => { releaseFirst = resolve; });
    const entered = new Promise(resolve => { enteredFirst = resolve; });
    const notified = new Promise(resolve => { notify = resolve; });
    const first = withCheckAdmissionLock(f.runtime, async () => { enteredFirst(); await release; });
    const firstResult = first.then(() => 'success', () => 'refused');
    await entered;
    const wrapper = join(f.root, 'waiting-flock.mjs'), notification = join(f.root, 'waiting');
    await writeFile(wrapper, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nimport { spawnSync } from 'node:child_process';\nwriteFileSync(${JSON.stringify(notification)}, '', {flag:'wx',mode:0o600});\nconst result = spawnSync(${JSON.stringify(f.runtime.flock)}, process.argv.slice(2), {stdio:['ignore','ignore','ignore',3]});\nprocess.exitCode = result.status ?? 1;\n`, { mode: 0o700 });
    const watcher = watch(f.root, (_event, file) => { if (String(file) === 'waiting') notify(); });
    let secondResult;
    try {
      const second = withCheckAdmissionLock({ ...f.runtime, flock: wrapper }, async () => { secondEntered = true; });
      secondResult = second.then(() => 'success', () => 'refused');
      // Notification occurs only after the parent opened its lock FD, before
      // the helper blocks on the same inode held by the first operation.
      await notified;
      const path = join(f.runtime.state, '.locks', '.check-admission');
      await rename(path, join(f.runtime.state, '.locks', 'retained-old-gate'));
      await writeFile(path, '', { flag: 'wx', mode: 0o600 });
    } finally { watcher.close(); releaseFirst(); }
    assert.equal(await firstResult, 'refused');
    assert.equal(await secondResult, 'refused');
    assert.equal(secondEntered, false);
  });
});

test('unknown scopes, foreign observations and inventory movement block claim and dispatch', async () => {
  await fixture(async f => {
    const unknown = f.request().binding; f.enter(unknown);
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), f.options)); f.leave(unknown);
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options); f.enter(unknown); let calls = 0;
    await assert.rejects(dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send: async () => { calls++; } }));
    assert.equal(calls, 0); assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'CLAIM_RECORDED');
  });
  await fixture(async f => {
    const foreign = async () => ({ executionHost: { ...f.executionHost, id: 'foreign' }, scopes: [] });
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), { ...f.options, observeScopes: foreign }));
    let reads = 0; const moving = async () => ({ executionHost: f.executionHost, scopes: reads++ ? [checkScopeName(f.request().binding)] : [] });
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), { ...f.options, observeScopes: moving }));
  });
});

test('startup in a different check scope refuses before writing startup evidence', async () => {
  await fixture(async f => {
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options);
    await assert.rejects(dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, send: async () => {
      f.enter(f.request().binding);
      await startCheckRequest(f.runtime, f.query(claim), { fs: f.fs });
    } }));
    assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'DISPATCH_RECORDED');
    await assert.rejects(readFile(join(f.registry, `started-${claim.request.binding.nonce}.json`)), { code: 'ENOENT' });
  });
});

test('guard failure before a fence never dispatches, repairs or fabricates a later stage', async () => {
  await fixture(async f => {
    const guard = () => { throw new Error('explicit pre-dispatch stop'); };
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), { ...f.options, guard }));
    assert.deepEqual((await inspectCheckJournal(f.runtime)).checks, []);
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options); let calls = 0;
    await assert.rejects(dispatchCheckRequest(f.runtime, f.query(claim), { ...f.options, guard, send: async () => { calls++; } }));
    assert.equal(calls, 0); assert.equal((await inspectCheckJournal(f.runtime)).checks[0].stage, 'CLAIM_RECORDED');
  });
});

test('oversized present records refuse before parsing and are never truncated/repaired', async () => {
  await fixture(async f => {
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options);
    const file = join(f.registry, `claim-${claim.request.binding.nonce}.json`);
    await writeFile(file, 'x'.repeat(64 * 1024 + 1));
    await assert.rejects(inspectCheckJournal(f.runtime));
    assert.equal((await readFile(file)).length, 64 * 1024 + 1);
  });
});

test('orphaned slots, malformed records and altered nonce fences remain uncertain without repair', async () => {
  for (const damage of ['claim', 'null', 'fence']) await fixture(async f => {
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options), nonce = claim.request.binding.nonce;
    const file = join(f.registry, `claim-${nonce}.json`);
    if (damage === 'claim') await rm(file);
    if (damage === 'null') await writeFile(file, 'null');
    if (damage === 'fence') await writeFile(join(f.runtime.state, '.locks', `nonce-${nonce}`), 'not-zero');
    await assert.rejects(inspectCheckJournal(f.runtime));
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), f.options));
  });
});

test('registry root identity survives across calls; missing/replaced/aliased evidence is never recreated', async () => {
  for (const damage of ['root', 'marker', 'symlink']) await fixture(async f => {
    await claimCheckRequest(f.runtime, f.request(), f.options);
    const old = join(f.root, 'retained-old-registry'); await rename(f.registry, old);
    if (damage === 'root') await mkdir(f.registry, { mode: 0o700 });
    if (damage === 'marker') await rm(join(f.runtime.state, '.locks', 'check-registry.json'));
    if (damage === 'symlink') await symlink(old, f.registry);
    await assert.rejects(inspectCheckJournal(f.runtime));
    await assert.rejects(claimCheckRequest(f.runtime, f.request(), f.options));
    assert.ok((await readdir(old)).length > 0);
  });
});

test('shared record hardlinks and non-regular control entries refuse', async () => {
  await fixture(async f => {
    const claim = await claimCheckRequest(f.runtime, f.request(), f.options);
    const file = join(f.registry, `claim-${claim.request.binding.nonce}.json`); await link(file, join(f.root, 'shared-claim'));
    await assert.rejects(inspectCheckJournal(f.runtime));
  });
  await fixture(async f => {
    await claimCheckRequest(f.runtime, f.request(), f.options); await mkdir(join(f.registry, 'unknown'));
    await assert.rejects(inspectCheckJournal(f.runtime));
  });
});

test('strict request and selected-claim binding reject stale fingerprints, arbitrary commands and caller mutations', async () => {
  await fixture(async f => {
    const input = f.request(), expected = structuredClone(input);
    const claim = await claimCheckRequest(f.runtime, input, { ...f.options, observeScopes: async () => {
      input.verificationFingerprint = '0'.repeat(64); input.binding.index = 7; return f.options.observeScopes();
    } });
    assert.deepEqual(claim.request, expected);
    let calls = 0;
    await assert.rejects(dispatchCheckRequest(f.runtime, { ...f.query(claim), expectedFingerprint: '0'.repeat(64) }, { ...f.options, send: async () => { calls++; } }));
    assert.equal(calls, 0);
    for (const change of [r => { r.command = '/arbitrary'; }, r => { r.check.targets = ['--flag']; },
      r => { r.workerNonce = r.binding.nonce; }, r => { r.runtime.path = '/a/../b'; },
      r => { r.check.targets.push(r.check.targets[0]); }, r => { r.prepared.token = 'not-allowed'; }]) {
      const request = f.request(); change(request); assert.throws(() => checkJournalRequest(request));
    }
  });
});
