// Real temporary kernel locks and durable journals; fake callbacks only.
// No SSH, worker, queue daemon, model or installed runtime is invoked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { controllerFixture } from './controller-fixture.mjs';
import { retained, candidateInput, dispatchInput, revisionReply, revisionAdmissionReply } from './controller-revision-fixture.mjs';
import { observeControllerLock } from './controller-lock-fixture.mjs';
import { withTaskLock, withAdmissionLock, withControllerRevisionLock } from '../lock.mjs';
import { createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission } from '../controller-intent.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
const lockRuntime = f => ({ ...f.options.runtime, state: f.controllerRoot });
const phases = ['create', 'prepare', 'admit'];
async function stage(f, phase) {
  const { query } = await retained(f), input = candidateInput(query);
  let req;
  if (phase !== 'create') req = dispatchInput(input, await createControllerRevisionIntent(input, f.options));
  if (phase === 'admit') await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply });
  const fence = join(f.controllerRoot, '.locks', `controller-revision${phase === 'create' ? '' : '-' + phase}-${input.task}.json`);
  let calls = 0, guards = 0;
  const run = (guard = () => {}) => {
    const options = { ...f.options, guard: () => { guards++; guard(); }, send: frame => {
      calls++; return phase === 'prepare' ? revisionReply(frame) : revisionAdmissionReply(frame);
    } };
    return phase === 'create' ? createControllerRevisionIntent(input, options)
      : phase === 'prepare' ? dispatchControllerRevisionPreparation(req, options) : dispatchControllerRevisionAdmission(req, options);
  };
  return { input, fence, run, calls: () => calls, guards: () => guards };
}
async function hold(f, name) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const callback = async () => { entered.resolve(); await release.promise; };
  const holder = name === '.admission' ? withAdmissionLock(lockRuntime(f), callback) : withTaskLock(lockRuntime(f), f.input.task, true, callback);
  const result = holder.then(() => ({ ok: true }), error => ({ ok: false, error }));
  await entered.promise;
  return { release: release.resolve, result };
}

for (const phase of phases) for (const competing of ['admission', 'reader']) {
  test(`FIRST ${phase} waits behind ${competing}, validates after acquisition and claims exactly once`, () => controllerFixture(async f => {
    const name = competing === 'admission' ? '.admission' : f.input.task;
    const observer = await observeControllerLock(f.dir, f.options.runtime.flock, name);
    f.options.runtime.flock = observer.path;
    let holder, operation;
    try {
      const s = await stage(f, phase); holder = await hold(f, name); await observer.arm();
      operation = s.run(); operation.catch(() => {});
      assert.deepEqual((await observer.attempted).args, ['--exclusive', '3']);
      assert.equal(s.guards(), 0); assert.equal(s.calls(), 0); await absent(s.fence);
      holder.release(); assert.equal((await holder.result).ok, true);
      const result = await operation;
      assert.equal(s.guards(), 1); assert.equal(s.calls(), phase === 'create' ? 0 : 1);
      assert.equal(phase === 'create' ? result.localIntent : result.dispatch, phase === 'create' ? 'READY' : 'ACKNOWLEDGED');
      await assert.rejects(s.run(), error => error.code === 'ALREADY_CLAIMED');
      assert.equal(s.calls(), phase === 'create' ? 0 : 1);
    } finally {
      holder?.release(); observer.close();
      await Promise.allSettled([holder?.result, operation].filter(Boolean));
    }
  }));
}

for (const phase of phases) for (const change of ['cancel', 'predecessor']) {
  test(`FIRST ${phase} refuses ${change} discovered after waiting, without a new claim or callback`, () => controllerFixture(async f => {
    const observer = await observeControllerLock(f.dir, f.options.runtime.flock, f.input.task);
    f.options.runtime.flock = observer.path;
    let holder, operation;
    try {
      const s = await stage(f, phase); holder = await hold(f, f.input.task); await observer.arm();
      let cancelled = false;
      operation = s.run(() => { if (cancelled) throw new Error('cancel-after-wait'); });
      // withContext intentionally sanitizes private guard errors.
      const rejected = assert.rejects(operation, error => error.code === 'UNAVAILABLE' && !error.message.includes('cancel-after-wait'));
      await observer.attempted;
      if (change === 'cancel') cancelled = true;
      else await rm(join(f.directory, 'collect-complete.json'));
      holder.release(); assert.equal((await holder.result).ok, true);
      await rejected; await absent(s.fence); assert.equal(s.calls(), 0);
      if (change === 'cancel') assert.equal(s.guards(), 1);
    } finally {
      holder?.release(); observer.close();
      await Promise.allSettled([holder?.result, operation].filter(Boolean));
    }
  }));
}

for (const name of ['admission', 'task']) {
  test(`FIRST controller refuses replaced ${name} lock inode after waiting, before entering its operation`, () => controllerFixture(async f => {
    const target = name === 'admission' ? '.admission' : f.input.task;
    const observer = await observeControllerLock(f.dir, f.options.runtime.flock, target);
    f.options.runtime.flock = observer.path;
    let holder, operation, called = false;
    try {
      holder = await hold(f, target); await observer.arm();
      operation = withControllerRevisionLock(lockRuntime(f), f.input.task, () => { called = true; });
      const rejected = assert.rejects(operation, /Task lock changed/);
      await observer.attempted;
      const path = join(f.controllerRoot, '.locks', target);
      await rename(path, path + '.retained-old-inode');
      await writeFile(path, '', { flag: 'wx', mode: 0o600 });
      holder.release(); assert.equal((await holder.result).ok, false);
      await rejected; assert.equal(called, false);
    } finally {
      holder?.release(); observer.close();
      await Promise.allSettled([holder?.result, operation].filter(Boolean));
    }
  }));
}

test('FIRST controller revalidates the admission gate after waiting on its task lock', () => controllerFixture(async f => {
  const observer = await observeControllerLock(f.dir, f.options.runtime.flock, f.input.task);
  f.options.runtime.flock = observer.path;
  let holder, operation, called = false;
  try {
    holder = await hold(f, f.input.task); await observer.arm();
    operation = withControllerRevisionLock(lockRuntime(f), f.input.task, () => { called = true; });
    const rejected = assert.rejects(operation, /Task lock changed/);
    await observer.attempted;
    // The waiter already owns admission, but has not acquired its task lock.
    const path = join(f.controllerRoot, '.locks', '.admission');
    await rename(path, path + '.retained-old-inode');
    await writeFile(path, '', { flag: 'wx', mode: 0o600 });
    holder.release(); assert.equal((await holder.result).ok, true);
    await rejected; assert.equal(called, false);
  } finally {
    holder?.release(); observer.close();
    await Promise.allSettled([holder?.result, operation].filter(Boolean));
  }
}));

for (const phase of ['prepare', 'admit']) {
  test(`FIRST ${phase} releases admission before its sole callback, retains task exclusion and never replays`, () => controllerFixture(async f => {
    const { query } = await retained(f), input = candidateInput(query);
    const req = dispatchInput(input, await createControllerRevisionIntent(input, f.options));
    if (phase === 'admit') await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply });
    let calls = 0;
    const dispatch = phase === 'prepare' ? dispatchControllerRevisionPreparation : dispatchControllerRevisionAdmission;
    const options = { ...f.options, send: async frame => {
      calls++;
      // Probe the same existing global gate with the ordinary nonblocking API.
      await withAdmissionLock(lockRuntime(f), async () => {});
      await assert.rejects(withTaskLock(lockRuntime(f), input.task, false, async () => assert.fail('task lock released too early')), /Task is busy/);
      return phase === 'prepare' ? revisionReply(frame) : revisionAdmissionReply(frame);
    } };
    assert.equal((await dispatch(req, options)).dispatch, 'ACKNOWLEDGED');
    await assert.rejects(dispatch(req, options), error => error.code === 'ALREADY_CLAIMED');
    assert.equal(calls, 1);
  }));
}

for (const phase of ['prepare', 'admit']) for (const outcome of ['reply', 'lost-reply']) {
  test(`FIRST ${phase} contender waits across an in-flight ${outcome}, then refuses without a second send`, () => controllerFixture(async f => {
    const observer = await observeControllerLock(f.dir, f.options.runtime.flock, f.input.task);
    f.options.runtime.flock = observer.path;
    const release = Promise.withResolvers(), entered = Promise.withResolvers();
    let first, second, calls = 0;
    try {
      const { query } = await retained(f), input = candidateInput(query);
      const req = dispatchInput(input, await createControllerRevisionIntent(input, f.options));
      if (phase === 'admit') await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply });
      const dispatch = phase === 'prepare' ? dispatchControllerRevisionPreparation : dispatchControllerRevisionAdmission;
      const options = { ...f.options, send: async frame => {
        calls++; entered.resolve(); await release.promise;
        if (outcome === 'lost-reply') throw new Error('synthetic-lost-reply');
        return phase === 'prepare' ? revisionReply(frame) : revisionAdmissionReply(frame);
      } };
      first = dispatch(req, options);
      const firstResult = first.then(value => ({ value }), error => ({ error }));
      await entered.promise; await observer.arm();
      second = dispatch(req, options);
      const rejected = assert.rejects(second, error => error.code === 'ALREADY_CLAIMED');
      await observer.attempted;
      // A contender may hold admission while waiting across the first callback.
      // That callback must finish without reacquiring this gate (as production
      // remoteReviewSender does), otherwise a lock-order cycle would result.
      await assert.rejects(withAdmissionLock(lockRuntime(f), async () => assert.fail('contender released admission')), /Task is busy/);
      assert.equal(calls, 1); release.resolve();
      const result = await firstResult; await rejected;
      if (outcome === 'lost-reply') assert.equal(result.error?.code, 'DISPATCH_UNKNOWN');
      else assert.equal(result.value?.dispatch, 'ACKNOWLEDGED');
      assert.equal(calls, 1);
      await withAdmissionLock(lockRuntime(f), async () => {});
      const seen = await f.inspect(), field = phase === 'prepare' ? 'preparationDispatch' : 'admissionDispatch';
      assert.equal(seen.firstRevision[field], outcome === 'lost-reply' ? 'SEND_RECORDED' : 'ACKNOWLEDGED');
    } finally {
      release.resolve(); observer.close();
      await Promise.allSettled([first, second].filter(Boolean));
    }
  }));
}

test('controller-only wait helper rejects invalid task IDs before creating locks', () => controllerFixture(async f => {
  await assert.rejects(withControllerRevisionLock(lockRuntime(f), '../bad', () => assert.fail('invalid task')), /Full task UUID required/);
  await absent(join(f.controllerRoot, '.locks'));
}));
