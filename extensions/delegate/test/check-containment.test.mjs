// Synthetic cgroup filesystem only. No systemd/model/remote/cleanup mutation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { currentExecutionHost } from '../execution-host.mjs';
import { checkScopeBinding, checkScopeName, validateCheckContainment, observeCheckContainment, assertCheckStopped } from '../check-containment.mjs';

const runtime = { executionHostId: 'test-check-host', workerSlice: 'pi-delegates.slice' };
const executionHost = await currentExecutionHost(runtime);
const makeBinding = () => ({ version: 1, task: randomUUID(), attempt: null, nonce: randomUUID(), index: 0, executionHost: { ...executionHost } });
const missing = () => Object.assign(new Error('synthetic absence'), { code: 'ENOENT' });
async function fixture(fn, input = makeBinding()) {
  const binding = structuredClone(input), scope = checkScopeName(binding);
  const cgroup = `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`;
  const path = '/sys/fs/cgroup' + cgroup;
  const state = { boot: randomUUID(), inode: 123, device: 42, events: 'populated 1\nfrozen 0\n',
    present: true, eventsPresent: true, alias: false, cgroup, directory: true, symlink: false };
  const fs = {
    async readFile(name) {
      if (name === '/proc/self/cgroup') return '0::' + state.cgroup + '\n';
      if (name === '/proc/sys/kernel/random/boot_id') return state.boot + '\n';
      if (name === path + '/cgroup.events' && state.present && state.eventsPresent) return state.events;
      throw missing();
    },
    async realpath(name) {
      assert.equal(name, path); if (!state.present) throw missing();
      return state.alias ? name + '-alias' : name;
    },
    async lstat(name) {
      assert.equal(name, path); if (!state.present) throw missing();
      return { ino: state.inode, dev: state.device, isDirectory: () => state.directory, isSymbolicLink: () => state.symlink };
    },
  };
  const evidence = await observeCheckContainment(binding, runtime, fs);
  await fn({ binding, evidence, runtime, fs, state, path, cgroup, scope });
}

test('new INITIAL and FIRST check identities have distinct exact scopes in the shared resource slice', async () => {
  const initial = makeBinding(), revision = { ...initial, attempt: randomUUID(), nonce: randomUUID() };
  assert.notEqual(checkScopeName(initial), checkScopeName(revision));
  assert.notEqual(checkScopeName(initial), `pi-delegate-${initial.task}-initial.scope`);
  await fixture(async f => {
    assert.equal(f.evidence.scope, f.scope); assert.equal(f.evidence.workerSlice, 'pi-delegates.slice');
    assert.equal(f.evidence.kind, 'remote-check-scope'); assert.equal(f.evidence.cgroup, f.cgroup);
    assert.deepEqual(validateCheckContainment(f.binding, f.evidence), f.evidence);
    assert.deepEqual(f.evidence.binding, f.binding);
  }, revision);
});

test('check bindings are exact, require explicit attempt and independent nonce, and reject extras', () => {
  for (const change of [b => { b.task = 'invalid'; }, b => { delete b.attempt; }, b => { b.attempt = b.task; },
    b => { b.nonce = b.task; }, b => { b.attempt = b.nonce; }, b => { b.index = -1; }, b => { b.index = 8; },
    b => { b.index = 0.5; }, b => { b.version = 2; }, b => { b.extra = true; },
    b => { b.executionHost.machineIdSha256 = 'f'.repeat(63); }]) {
    const binding = structuredClone(makeBinding()); change(binding); assert.throws(() => checkScopeBinding(binding));
  }
  const binding = makeBinding(), canonical = checkScopeBinding(binding); binding.executionHost.id = 'changed';
  assert.equal(canonical.executionHost.id, 'test-check-host');
});

test('worker exit, absent job or released flock do not permit cleanup with a populated check subtree', async () => {
  await fixture(async f => {
    // No backend or lock observation is accepted by this function: surviving
    // check descendants alone are sufficient to block, including nested groups.
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs));
    f.state.events = 'populated 0\nfrozen 0\n';
    const result = await assertCheckStopped(f.binding, f.evidence, runtime, f.fs);
    assert.equal(result.stopped, true); assert.equal(result.observed, 'empty-check-scope');
    assert.equal(result.passed, undefined); assert.equal(result.exitCode, undefined);
  });
});

test('trusted startup evidence plus current removed scope is idle proof, not successful check completion', async () => {
  await fixture(async f => {
    f.state.present = false;
    const result = await assertCheckStopped(f.binding, f.evidence, runtime, f.fs);
    assert.equal(result.observed, 'removed-check-scope'); assert.equal(result.passed, undefined);
    await assert.rejects(assertCheckStopped(f.binding, null, runtime, f.fs));
    await assert.rejects(assertCheckStopped(f.binding, { ...f.evidence, stopped: true }, runtime, f.fs));
  });
});

test('missing events, ambiguous events or noncanonical paths are unknown, never an absent scope', async () => {
  await fixture(async f => {
    f.state.eventsPresent = false; await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs));
    f.state.eventsPresent = true;
    for (const events of ['', 'frozen 0\n', 'populated 1\n', 'populated 0\npopulated 0\n',
      'populated 0\npopulated 1\n', 'populated 2\n', 'populated 0\ninvalid\n', 'x'.repeat(4097)]) {
      f.state.events = events; await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs), events);
    }
    f.state.events = 'populated 0\nfrozen 0\n'; f.state.alias = true;
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs));
  });
});

test('same-boot cgroup replacement refuses even when empty', async () => {
  await fixture(async f => {
    f.state.events = 'populated 0\n'; f.state.inode++;
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs));
    f.state.inode = f.evidence.inode; f.state.device++;
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs));
  });
});

test('a reboot cannot make a current same-name populated scope safe', async () => {
  await fixture(async f => {
    f.state.boot = randomUUID(); f.state.inode++;
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, f.fs));
    f.state.events = 'populated 0\n';
    assert.equal((await assertCheckStopped(f.binding, f.evidence, runtime, f.fs)).observed, 'empty-current-check-scope-after-reboot');
    f.state.present = false;
    assert.equal((await assertCheckStopped(f.binding, f.evidence, runtime, f.fs)).observed, 'previous-boot-check-scope-absent');
  });
});

test('foreign host, changed host name and missing/wrong slice refuse before interpreting local cgroups', async () => {
  await fixture(async f => {
    for (const r of [{ ...runtime, executionHostId: 'other' }, { ...runtime, workerSlice: 'other.slice' },
      { executionHostId: runtime.executionHostId }, {}]) {
      await assert.rejects(assertCheckStopped(f.binding, f.evidence, r, f.fs));
      await assert.rejects(observeCheckContainment(f.binding, r, f.fs));
    }
    const binding = structuredClone(f.binding); binding.executionHost.machineIdSha256 = '0'.repeat(64);
    const evidence = { ...f.evidence, binding };
    await assert.rejects(assertCheckStopped(binding, evidence, runtime, f.fs));
  });
});

test('scope evidence binds attempt, index and nonce rather than merely the task/worker', async () => {
  await fixture(async f => {
    for (const change of [b => { b.attempt = randomUUID(); }, b => { b.index = 1; }, b => { b.nonce = randomUUID(); },
      b => { b.task = randomUUID(); }]) {
      const binding = structuredClone(f.binding); change(binding);
      assert.throws(() => validateCheckContainment(binding, f.evidence));
    }
    for (const change of [e => { e.extra = true; }, e => { e.workerSlice = 'other.slice'; },
      e => { e.kind = 'worker-scope'; }, e => { e.bootId = 'bad'; }, e => { e.inode = 0; },
      e => { e.recordedAt = 'not-a-date'; }, e => { e.scope = 'worker.scope'; },
      e => { e.cgroup = e.cgroup.replace('/pi.slice/', '/other.slice/'); },
      e => { e.cgroup = e.cgroup.replace('/pi.slice/', '/pi.slice/../pi.slice/'); }]) {
      const evidence = structuredClone(f.evidence); change(evidence);
      assert.throws(() => validateCheckContainment(f.binding, evidence));
    }
  });
});

test('startup observation refuses worker/unbudgeted scopes, legacy cgroups, malformed boot or directory identity', async () => {
  await fixture(async f => {
    const original = f.state.cgroup;
    for (const path of [original.replace('/pi-delegates.slice/', '/other.slice/'),
      original.replace('/pi.slice/', '/other.slice/'), `/user.slice/user-${process.getuid()}.slice/${f.scope}`,
      original + '/subgroup', original.replace(f.scope, `pi-delegate-${f.binding.task}-initial.scope`)]) {
      f.state.cgroup = path; await assert.rejects(observeCheckContainment(f.binding, runtime, f.fs));
    }
    f.state.cgroup = original; f.state.boot = 'bad'; await assert.rejects(observeCheckContainment(f.binding, runtime, f.fs));
    f.state.boot = f.evidence.bootId; f.state.symlink = true; await assert.rejects(observeCheckContainment(f.binding, runtime, f.fs));
    f.state.symlink = false; f.state.directory = false; await assert.rejects(observeCheckContainment(f.binding, runtime, f.fs));
  });
});

test('scope/boot movement during liveness observation refuses rather than returning stale idle proof', async () => {
  await fixture(async f => {
    f.state.events = 'populated 0\n';
    const readFile = f.fs.readFile;
    const moving = { ...f.fs, async readFile(path) {
      const result = await readFile(path);
      if (path.endsWith('/cgroup.events')) f.state.inode++;
      return result;
    } };
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, moving));
    f.state.inode = f.evidence.inode;
    const bootMoving = { ...f.fs, async readFile(path) {
      const result = await readFile(path);
      if (path.endsWith('/cgroup.events')) f.state.boot = randomUUID();
      return result;
    } };
    await assert.rejects(assertCheckStopped(f.binding, f.evidence, runtime, bootMoving));
  });
});
