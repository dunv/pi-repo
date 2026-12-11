// Real argv/environment projection against a temporary synthetic systemctl.
// Does not query/control the actual user manager or launch a worker/check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { currentExecutionHost } from '../execution-host.mjs';
import { checkScopeName } from '../check-containment.mjs';
import { checkScopeInventory, observeSystemdChecks } from '../check-systemd.mjs';

const runtime = { remoteExecutionProtocol: 4, remoteCheckProtocol: 1, workerSlice: 'pi-delegates.slice', executionHostId: 'fixture-unit-host' };
const host = await currentExecutionHost(runtime);
const scope = () => checkScopeName({ version: 1, task: randomUUID(), attempt: null, index: 0, nonce: randomUUID(), executionHost: host });
const row = (unit = scope()) => ({ unit, load: 'loaded', active: 'active', sub: 'running', description: 'Untrusted description ignored' });
async function fixture(fn, source) {
  const root = await mkdtemp(join(tmpdir(), 'check-unit-inventory-'));
  try {
    const capture = join(root, 'capture.json'), systemctl = join(root, 'systemctl.mjs');
    const data = [row()];
    await writeFile(systemctl, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nwriteFileSync(${JSON.stringify(capture)}, JSON.stringify({args:process.argv.slice(2),env:process.env}), {mode:0o600});\n${source ?? `process.stdout.write(${JSON.stringify(JSON.stringify(data))});`}\n`, { mode: 0o700 });
    await fn({ runtime: { ...runtime, systemctl }, capture, data, systemctl });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('unit inventory returns complete sorted names, not job/check completion claims', () => {
  const rows = [row(), { ...row(), active: 'inactive', sub: 'dead' }];
  const result = checkScopeInventory(rows, host);
  assert.deepEqual(result, { executionHost: host, scopes: rows.map(row => row.unit).sort() });
  assert.equal(result.stopped, undefined); assert.equal(result.passed, undefined);
  rows[0].unit = 'changed'; assert.notEqual(result.scopes[0], 'changed');
  assert.deepEqual(checkScopeInventory([], host).scopes, []);
});

test('unknown/malformed unit rows, duplicates, foreign prefixes and bounds refuse', () => {
  for (const change of [r => { r.unit = 'pi-delegate-check-invalid.scope'; }, r => { r.unit = 'pi-delegate-worker.scope'; },
    r => { r.load = 'not-found'; }, r => { r.active = 'unknown'; }, r => { r.sub = 'running\nunsafe'; },
    r => { r.sub = 'x'.repeat(65); }, r => { delete r.unit; }]) {
    const value = row(); change(value); assert.throws(() => checkScopeInventory([value], host));
  }
  const duplicate = row(); assert.throws(() => checkScopeInventory([duplicate, duplicate], host));
  for (const value of [null, {}, false, Array(4097).fill(duplicate), [null]]) assert.throws(() => checkScopeInventory(value, host));
  assert.throws(() => checkScopeInventory([], { ...host, machineIdSha256: 'bad' }));
});

test('actual observer invokes only fixed local user-manager list argv with clean derived bus environment', async () => {
  await fixture(async f => {
    const result = await observeSystemdChecks(f.runtime), captured = JSON.parse(await readFile(f.capture, 'utf8'));
    assert.deepEqual(result.scopes, f.data.map(row => row.unit));
    assert.deepEqual(result.executionHost, host);
    assert.deepEqual(captured.args, ['--user', 'list-units', '--all', '--type=scope', '--no-pager', '--full', '--output=json', 'pi-delegate-check-*.scope']);
    assert.equal(captured.env.HOME, '/nonexistent');
    assert.equal(captured.env.XDG_RUNTIME_DIR, `/run/user/${process.getuid()}`);
    assert.equal(captured.env.DBUS_SESSION_BUS_ADDRESS, `unix:path=/run/user/${process.getuid()}/bus`);
    assert.equal(captured.env.SSH_AUTH_SOCK, undefined); assert.equal(captured.env.PI_DELEGATE_RUNTIME, undefined);
    assert.equal(captured.env.NODE_OPTIONS, undefined); assert.equal(captured.env.LD_PRELOAD, undefined);
  });
});

test('missing executable, unsuccessful command, malformed or oversized output never becomes empty/idle inventory', async () => {
  await fixture(async f => {
    await assert.rejects(observeSystemdChecks({ ...f.runtime, systemctl: f.systemctl + '-missing' }));
  });
  for (const source of ["console.error('PRIVATE-ERROR');process.exitCode=7;", "console.log('PRIVATE-INVALID-JSON');", "console.log('null');",
    "process.stdout.write('x'.repeat(1024*1024+1));"]) {
    await fixture(async f => {
      await assert.rejects(observeSystemdChecks(f.runtime), error => !/PRIVATE/.test(error.message));
    }, source);
  }
});

test('observer refuses non-opted-in runtimes and relative executable selection before invocation', async () => {
  await fixture(async f => {
    for (const change of [{ remoteExecutionProtocol: 3 }, { remoteCheckProtocol: undefined }, { workerSlice: 'other.slice' },
      { executionHostId: undefined }, { systemctl: 'systemctl' }]) {
      await assert.rejects(observeSystemdChecks({ ...f.runtime, ...change }));
    }
    await assert.rejects(readFile(f.capture), { code: 'ENOENT' });
  });
});
