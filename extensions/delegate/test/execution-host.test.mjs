// Host-affinity foundation: no models, backend or remote execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentExecutionHost, assertExecutionHost, validateExecutionHostId } from '../execution-host.mjs';
import { assertStopped, recordContainment } from '../containment.mjs';

const current = await currentExecutionHost({ executionHostId: 'fixture-host' });
const foreign = { executionHost: { ...current, machineIdSha256: current.machineIdSha256 === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64) } };

test('execution identity is stable, explicitly named and contains no raw machine-id', async () => {
  assert.deepEqual(await currentExecutionHost({ executionHostId: 'fixture-host' }), current);
  assert.equal(current.version, 1);
  assert.equal(current.id, 'fixture-host');
  assert.match(current.machineIdSha256, /^[a-f0-9]{64}$/);
  await assertExecutionHost({ executionHost: current }, { executionHostId: 'fixture-host' });
  await assertExecutionHost({ executionHost: current });
  await assert.rejects(assertExecutionHost({ executionHost: current }, { executionHostId: 'changed-name' }), /execution host fixture-host/);
});

test('foreign or malformed metadata never permits local fallback', async () => {
  await assert.rejects(assertExecutionHost(foreign), /No local fallback or implicit migration/);
  for (const executionHost of [null, {}, { ...current, version: 2 }, { ...current, id: '../host' },
    { ...current, machineIdSha256: 'not-a-digest' }]) {
    await assert.rejects(assertExecutionHost({ executionHost }), /Invalid/);
  }
  for (const id of ['', '-host', 'user@host', 'host\n', 'a'.repeat(129), null]) {
    assert.throws(() => validateExecutionHostId(id), /Invalid execution host ID/);
  }
});

test('foreign scope evidence is rejected before interpreting local boot/cgroups', async () => {
  const neverRead = new Proxy({}, { get() { throw new Error('must not inspect local cgroup state'); } });
  await assert.rejects(assertStopped(foreign, undefined, neverRead), /execution host fixture-host/);
  await assert.rejects(recordContainment(foreign, undefined, neverRead), /execution host fixture-host/);
});

test('existing manifests stay local legacy tasks without automatic relabeling', async () => {
  const legacy = {};
  await assertExecutionHost(legacy);
  assert.deepEqual(legacy, {});
});
