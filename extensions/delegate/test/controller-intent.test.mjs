// Local temp journals and fake transport callbacks. No SSH/model/queue calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, rm, readdir, lstat, chmod, symlink, rename, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setupController as setup, controllerFixture as fixture, preparationReply as reply } from './controller-fixture.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';
import { dispatchControllerPreparation, assertControllerStorageDisjoint, CONTROLLER_LIMITS } from '../controller-intent.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { reserveAdmissionNonce } from '../admission-records.mjs';
import { withTaskLock } from '../lock.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });

test('storage placement resolves ancestor bind aliases and subvolume roots without mounting or scanning source/cache trees', () => {
  const root = '1 0 8:1 / / rw - ext4 /dev/fixture rw\n';
  const bind = root + '2 1 8:1 /work/repo/subdir /alias rw - ext4 /dev/fixture rw\n';
  assert.throws(() => assertControllerStorageDisjoint('/alias/controller', ['/work/repo'], bind));
  assert.throws(() => assertControllerStorageDisjoint('/work/repo/subdir/controller', ['/alias'], bind));
  const reverse = root + '3 1 8:1 /durable/nested /scratch-alias rw - ext4 /dev/fixture rw\n';
  assert.throws(() => assertControllerStorageDisjoint('/durable', ['/scratch-alias/worker'], reverse));
  const escaped = root + String.raw`4 1 8:1 /work/repo/sub\040dir /alias\040space rw - ext4 /dev/fixture rw` + '\n';
  assert.throws(() => assertControllerStorageDisjoint('/alias space/controller', ['/work/repo'], escaped));
  const subvolumes = root + '5 1 0:44 /@home /home rw - btrfs /dev/fixture rw\n6 1 0:44 /@other /other rw - btrfs /dev/fixture rw\n';
  assert.doesNotThrow(() => assertControllerStorageDisjoint('/home/user/controller', ['/home/user/source', '/other/user/cache'], subvolumes));
  assert.doesNotThrow(() => assertControllerStorageDisjoint('/durable/controller', ['/work/repo', '/worker-state'], root));
  const pseudo = root + '8 1 0:4 net:[123] /run/ns rw - nsfs nsfs rw\n';
  assert.doesNotThrow(() => assertControllerStorageDisjoint('/durable/controller', ['/work/repo'], pseudo));
  assert.throws(() => assertControllerStorageDisjoint('/run/ns/controller', ['/work/repo'], pseudo));
  assert.throws(() => assertControllerStorageDisjoint('/durable', ['/'], root));
  assert.throws(() => assertControllerStorageDisjoint('/alias/../controller', ['/work/repo'], bind));
  assert.throws(() => assertControllerStorageDisjoint('/durable', ['/work/repo'], 'malformed'));
  assert.throws(() => assertControllerStorageDisjoint('/durable', ['/work/repo'], root + '7 1 8:1 /other / rw - ext4 /dev/fixture rw\n'));
});

test('persists exact dirty source, independent origin and fixed host/transport before dispatch, without modifying original index/HEAD or copying runtime credentials', () => fixture(async f => {
  const index = await readFile(join(f.repo, '.git', 'index')), head = f.git('rev-parse', 'HEAD');
  const created = await f.create(); assert.equal(created.localIntent, 'READY'); assert.equal(created.remoteState, 'UNVERIFIED'); assert.equal(created.accepted, false);
  const intent = JSON.parse(await readFile(join(f.directory, 'intent.json'))), source = JSON.parse(await readFile(join(f.directory, 'source.json')));
  assert.deepEqual(source, f.source); assert.equal(intent.originIdentity.path, f.repo); assert.equal(intent.sourceFingerprint, f.source.fingerprint);
  assert.deepEqual(intent.transport.expectedHost, f.input.expectedHost); assert.equal(intent.plan.model, 'fixture/model');
  assert.equal((await lstat(f.directory)).mode & 0o777, 0o700);
  for (const name of await readdir(f.directory)) assert.equal((await lstat(join(f.directory, name))).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(join(f.directory, 'intent.json'), 'utf8'), /MUST_NOT_COPY_CREDENTIALS/);
  assert.equal(f.git('rev-parse', 'HEAD'), head); assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index); await absent(f.trap);
  const inspected = await f.inspect(); assert.equal(inspected.localIntent, 'READY'); assert.equal(inspected.preparationDispatch, 'NOT_CLAIMED');
  assert.equal(inspected.recovery, 'INSPECT_ONLY'); assert.equal(inspected.remoteState, 'UNVERIFIED');
  assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE_BRIEF|source.txt|operator.json|\/tmp\//);
  await assert.rejects(f.create(), e => e.code === 'ALREADY_CLAIMED');
}));

test('native Claude selection is frozen as metadata without requiring local CLI/auth or changing providers', () => fixture(async f => {
  f.input.plan = { ...f.input.plan, backend: 'claude', model: 'claude-sonnet-4-6', thinking: 'medium' };
  const created = await f.create();
  await f.send(created.fingerprint, frame => {
    const request = JSON.parse(frame.requestBytes); assert.equal(request.plan.backend, 'claude');
    assert.equal(request.plan.model, 'claude-sonnet-4-6'); assert.equal(request.plan.thinking, 'medium'); return reply(frame);
  });
  assert.equal((await f.inspect()).remoteState, 'UNVERIFIED');
}));

test('durable send fence and intent precede the single callback; valid request-bound acknowledgement is not worker admission', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  const result = await f.send(created.fingerprint, async frame => {
    calls++; assert.equal(frame.operation, 'prepare'); assert.equal(typeof frame.requestBytes, 'string');
    assert.ok((await lstat(f.fencePath)).isFile()); assert.ok((await lstat(join(f.directory, 'prepare-send.json'))).isFile());
    const request = JSON.parse(frame.requestBytes); assert.equal(request.task, f.input.task); assert.equal(request.nonce, f.input.preparationNonce); assert.deepEqual(request.source, f.source);
    assert.equal(frame.transport.target, f.options.transport.target); assert.equal(frame.transport.ssh, '/fixture/never-executed-ssh'); return reply(frame);
  });
  assert.equal(calls, 1); assert.equal(result.dispatch, 'ACKNOWLEDGED'); assert.equal(result.remoteState, 'UNVERIFIED'); assert.equal(result.workerAdmitted, undefined); assert.equal(result.admissionRequired, true);
  assert.equal((await f.inspect()).preparationDispatch, 'ACKNOWLEDGED');
  for (let i = 0; i < 2; i++) await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(calls, 1); await absent(f.trap);
}));

test('lost callback reply leaves a permanently uncertain send; reconnect is inspection, never another callback', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  await assert.rejects(f.send(created.fingerprint, async () => { calls++; throw new Error('PRIVATE_TRANSPORT_DIAGNOSTIC'); }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
  const seen = await f.inspect(); assert.equal(seen.preparationDispatch, 'SEND_RECORDED'); assert.equal(seen.remoteState, 'UNVERIFIED');
  await absent(join(f.directory, 'prepare-complete.json')); await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(calls, 1);
}));

test('missing acknowledgement marker is not repaired even with a valid stored reply', () => fixture(async f => {
  const created = await f.create(); let calls = 0; await f.send(created.fingerprint, frame => { calls++; return reply(frame); });
  await rm(join(f.directory, 'prepare-complete.json')); const seen = await f.inspect(); assert.equal(seen.preparationDispatch, 'REPLY_RECORDED');
  await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(calls, 1); await absent(join(f.directory, 'prepare-complete.json'));
}));

test('whole bundle loss preserves claim/nonces/send uncertainty without source re-export, recreation or replay', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  await assert.rejects(f.send(created.fingerprint, () => { calls++; throw new Error('disconnect'); }));
  await rm(f.directory, { recursive: true }); await writeFile(join(f.repo, 'source.txt'), 'new unrelated local work');
  const seen = await f.inspect(); assert.equal(seen.localIntent, 'INCOMPLETE'); assert.equal(seen.preparationDispatch, 'CLAIM_RECORDED');
  assert.equal(seen.preparationNonce, f.input.preparationNonce); assert.equal(seen.admissionNonce, f.input.admissionNonce);
  await assert.rejects(f.create(), e => e.code === 'ALREADY_CLAIMED'); await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(calls, 1); await absent(f.directory);
}));

test('local nonce collision leaves only a burned task claim; no incomplete source intent can dispatch', () => fixture(async f => {
  await withTaskLock({ ...f.options.runtime, state: f.controllerRoot }, randomUUID(), false, async () => {});
  await reserveAdmissionNonce({ state: f.controllerRoot }, f.input.preparationNonce);
  await assert.rejects(f.create(), e => e.code === 'LOCAL_INTENT_UNKNOWN');
  const seen = await f.inspect(); assert.equal(seen.localIntent, 'INCOMPLETE'); assert.equal(seen.preparationDispatch, 'NOT_CLAIMED');
  let calls = 0; await assert.rejects(f.send(seen.fingerprint, () => { calls++; })); assert.equal(calls, 0); await absent(f.directory);
  await assert.rejects(f.create(), e => e.code === 'ALREADY_CLAIMED');
}));

test('concurrent creates and concurrent dispatches produce one local intent and one outgoing callback', () => fixture(async f => {
  const created = await Promise.allSettled([f.create(), f.create()]); const ready = created.find(r => r.status === 'fulfilled').value;
  assert.equal(created.filter(r => r.status === 'fulfilled').length, 1);
  let calls = 0; const callback = async frame => { calls++; return reply(frame); };
  const sent = await Promise.allSettled([f.send(ready.fingerprint, callback), f.send(ready.fingerprint, callback)]);
  assert.equal(sent.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
}));

test('cancellation before each claim writes no claim/fence and permits only a new explicit call', () => fixture(async f => {
  await assert.rejects(f.create(f.input, { ...f.options, guard: () => { throw new Error('cancel'); } })); await absent(f.claimPath);
  const created = await f.create(); let calls = 0;
  await assert.rejects(f.send(created.fingerprint, () => { calls++; }, undefined, { ...f.options, guard: () => { throw new Error('cancel'); } }));
  assert.equal(calls, 0); await absent(f.fencePath); assert.equal((await f.inspect()).preparationDispatch, 'NOT_CLAIMED');
}));

test('host/endpoint/local runtime drift and replaced origin identity refuse before any send fence or callback', () => fixture(async f => {
  const created = await f.create(); let calls = 0; const callback = () => { calls++; };
  for (const options of [{ ...f.options, transport: { ...f.options.transport, target: 'different-endpoint' } },
    { ...f.options, transport: { ...f.options.transport, expectedHost: { ...f.input.expectedHost, id: 'foreign' } } },
    { ...f.options, runtime: { ...f.options.runtime, executionHostId: 'another-controller' } },
    { ...f.options, runtime: { ...f.options.runtime, git: '/different/git' } }]) await assert.rejects(f.send(created.fingerprint, callback, undefined, options));
  await assert.rejects(f.send(created.fingerprint, callback, { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: '0'.repeat(64) }));
  await rename(f.repo, f.repo + '-old'); await mkdir(f.repo); f.git('init', '-q', f.repo); await writeFile(join(f.repo, 'source.txt'), 'replacement repo'); f.git('add', '.'); f.git('commit', '-qm', 'replacement');
  await assert.rejects(f.send(created.fingerprint, callback)); assert.equal(calls, 0); await absent(f.fencePath);
}));

test('source drift during intent creation retains an incomplete claim/bundle and never sends or replaces current local edits', () => fixture(async f => {
  await assert.rejects(f.create(f.input, { ...f.options, guard: () => {
    // Synchronous pre-claim fixture mutation simulates a foreground edit during
    // capture/persistence; the post-write source recheck must not seal it.
    const fs = process.getBuiltinModule('node:fs'); fs.writeFileSync(join(f.repo, 'source.txt'), 'foreground source edit during creation');
  } }), e => e.code === 'LOCAL_INTENT_UNKNOWN');
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'foreground source edit during creation');
  await absent(join(f.directory, 'intent-complete.json')); assert.equal((await f.inspect()).localIntent, 'UNVERIFIED');
  let calls = 0; const claim = JSON.parse(await readFile(f.claimPath));
  await assert.rejects(f.send(claim.intentFingerprint, () => { calls++; })); assert.equal(calls, 0); await absent(f.fencePath);
}));

test('ordinary origin source edits do not replace the independently retained frozen snapshot', () => fixture(async f => {
  const created = await f.create(); await writeFile(join(f.repo, 'source.txt'), 'new local edit after intent capture');
  await f.send(created.fingerprint, frame => { assert.deepEqual(JSON.parse(frame.requestBytes).source, f.source); return reply(frame); });
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'new local edit after intent capture');
}));

test('root must pre-exist outside Git, worktrees, disposable state and mirrors; aliases or public roots cannot be provisioned implicitly', () => fixture(async f => {
  const missing = join(f.dir, 'not-provisioned'); await assert.rejects(f.create(f.input, { ...f.options, controllerRoot: missing })); await absent(missing);
  const inRepo = join(f.repo, 'journal'); await mkdir(inRepo, { mode: 0o700 });
  const alias = join(f.dir, 'controller-alias'); await symlink(f.controllerRoot, alias);
  for (const controllerRoot of [f.mirrorRoot, f.state, inRepo, alias]) await assert.rejects(f.create(f.input, { ...f.options, controllerRoot }));
  await chmod(f.controllerRoot, 0o755); await assert.rejects(f.create()); await chmod(f.controllerRoot, 0o700);
  await absent(f.claimPath);
}));

test('malformed native routes/checks/IDs and mutable SSH options refuse without claiming or contacting anything', () => fixture(async f => {
  for (const change of [r => { r.plan.backend = 'automatic'; }, r => { r.plan.model = 'anthropic/claude-sonnet-4-6'; },
    r => { r.plan.thinking = 'guess'; }, r => { r.plan.profile = 'bootstrap'; }, r => { r.plan.checks = [{ kind: 'test', targets: ['anything'] }]; },
    r => { r.admissionNonce = r.preparationNonce; }, r => { r.task = r.preparationNonce; }, r => { r.owner.file = '/private/session'; },
    r => { r.task = 'tb-session-explain'; }, r => { r.preparationNonce = 'tb-session-explain'; },
    r => { r.admissionNonce = 'tb-session-explain'; }, r => { r.owner.session = '../session'; }]) {
    const input = structuredClone(f.input); change(input); await assert.rejects(f.create(input));
  }
  await assert.rejects(f.create(f.input, { ...f.options, transport: { ...f.options.transport, args: ['--unsafe'] } }));
  await absent(f.claimPath);
}));

test('caller mutation cannot retarget captured intent, bytes, endpoint or the already selected callback', () => fixture(async f => {
  const task = f.input.task, prep = f.input.preparationNonce, brief = f.input.plan.brief;
  const created = await f.create(f.input, { ...f.options, guard: () => { f.input.task = randomUUID(); f.input.preparationNonce = randomUUID(); f.input.plan.brief = 'mutated'; } });
  assert.equal(created.task, task);
  const request = { task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint }, config = { ...f.options };
  let calls = 0;
  config.send = frame => { calls++; assert.equal(JSON.parse(frame.requestBytes).nonce, prep); assert.equal(JSON.parse(frame.requestBytes).plan.brief, brief); return reply(frame); };
  config.guard = () => { request.task = randomUUID(); config.send = () => { throw new Error('wrong callback'); }; };
  const sent = await dispatchControllerPreparation(request, config); assert.equal(sent.task, task); assert.equal(calls, 1);
}));

test('bad/mismatched transport response and post-send bundle drift remain permanently uncertain, not repaired acknowledgements', async () => {
  for (const mode of ['request-hash', 'host', 'nonce', 'base', 'accepted', 'source-drift']) await fixture(async f => {
    const created = await f.create(); let calls = 0;
    await assert.rejects(f.send(created.fingerprint, async frame => {
      calls++; const response = reply(frame);
      if (mode === 'request-hash') response.requestHash = '0'.repeat(64);
      if (mode === 'host') response.result.executionHost.id = 'foreign';
      if (mode === 'nonce') response.result.nonce = f.input.admissionNonce;
      if (mode === 'base') response.result.base = 'a'.repeat(40);
      if (mode === 'accepted') response.result.accepted = true;
      if (mode === 'source-drift') await writeFile(join(f.directory, 'source.json'), '{}');
      return response;
    }), e => e.code === 'DISPATCH_UNKNOWN');
    const seen = await f.inspect(); assert.equal(seen.preparationDispatch, 'SEND_RECORDED'); assert.equal(seen.remoteState, 'UNVERIFIED');
    if (mode === 'source-drift') assert.equal(seen.localIntent, 'UNVERIFIED');
    await absent(join(f.directory, 'prepare-complete.json')); await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  });
});

test('corrupt present claims/markers, symlinks, oversized source and missing fences never become an unclaimed or dispatch-ready intent', () => fixture(async f => {
  const created = await f.create(); let calls = 0;
  const source = join(f.directory, 'source.json'), original = await readFile(source);
  await rm(source); await symlink(join(f.repo, 'source.txt'), source); await assert.rejects(f.send(created.fingerprint, () => { calls++; })); await rm(source);
  await writeFile(source, original, { mode: 0o600 }); await truncate(source, CONTROLLER_LIMITS.source + 1); await assert.rejects(f.send(created.fingerprint, () => { calls++; }));
  await writeFile(source, original); await rm(join(f.controllerRoot, '.locks', `nonce-${f.input.admissionNonce}`));
  assert.equal((await f.inspect()).localIntent, 'UNVERIFIED'); await assert.rejects(f.send(created.fingerprint, () => { calls++; })); assert.equal(calls, 0);
  await writeFile(f.claimPath, 'null'); await assert.rejects(f.inspect()); await assert.rejects(f.create(), e => e.code === 'ALREADY_CLAIMED');
}));

test('present non-object dispatch markers and unknown bundle files refuse rather than fabricating absence or deleting data', () => fixture(async f => {
  const created = await f.create(); let calls = 0; await f.send(created.fingerprint, frame => { calls++; return reply(frame); });
  const complete = join(f.directory, 'prepare-complete.json'), original = await readFile(complete); await writeFile(complete, 'false');
  await assert.rejects(f.inspect()); await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  await writeFile(complete, original); const notes = join(f.directory, 'preserve-unknown.txt'); await writeFile(notes, 'unknown operational data', { mode: 0o600 });
  await assert.rejects(f.inspect()); assert.equal(await readFile(notes, 'utf8'), 'unknown operational data'); assert.equal(calls, 1);
}));

test('callback can exercise actual model-free remote preparation with a separately frozen source/host, never admission or remote execution', () => resultFixture(async remote => {
  const local = { ...remote, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } }, f = await setup(local);
  f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
  const created = await f.create(), rows = structuredClone(remote.rows);
  await f.send(created.fingerprint, async frame => {
    const request = JSON.parse(frame.requestBytes);
    const result = await prepareRemoteSource(remote.runtimePath, request, { namespace: remote.task.namespace });
    return { requestHash: frame.requestHash, result };
  });
  const task = await loadWorkspace(remote.runtime, f.input.task); assert.equal(task.remotePreparation, 1); assert.equal(task.nonce, undefined); assert.equal(task.remoteAdmission, undefined);
  assert.equal(task.model, 'fixture/model'); assert.deepEqual(remote.rows, rows); assert.equal((await f.inspect()).preparationDispatch, 'ACKNOWLEDGED'); await absent(remote.trap);
}));
