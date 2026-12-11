import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { inspectRemoteChecks, validRemoteChecks } from '../remote-checked-inspection.mjs';
import { prepareCheckRequest } from '../check-context.mjs';
import { claimCheckRequest } from '../check-journal.mjs';
import { scopeName } from '../containment.mjs';

test('native check inspection distinguishes NOT_RUN from a stranded claim; log reads allocate nothing', async () => {
  await resultFixture(async f => {
    const ctx = { runtime: f.runtime, runtimePath: f.runtimePath }, request = { task: f.task.id, attempt: null, nonce: f.task.nonce, expectedHost: f.task.executionHost };
    const before = await inspectRemoteChecks(ctx, f.task, request);
    assert.equal(before.checks[0].stage, 'NOT_CLAIMED'); assert.equal(before.checks[0].outcome.state, 'NOT_RUN');
    assert.equal(validRemoteChecks(before, request), true);
    await assert.rejects(inspectRemoteChecks(ctx, f.task, { ...request, index: 0 }, true));
    assert.equal((await inspectRemoteChecks(ctx, f.task, request)).checks[0].stage, 'NOT_CLAIMED');
    const scope = scopeName(f.task.id);
    await writeFile(join(f.task.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
    await writeFile(join(f.task.directory, 'containment.json'), JSON.stringify({ version: 1, task: f.task.id, attempt: null, scope,
      cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`,
      bootId: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(), inode: 123, device: 42, recordedAt: new Date().toISOString() }), { mode: 0o600 });
    const check = await prepareCheckRequest(f.runtimePath, { task: f.task.id, attempt: null, index: 0, nonce: randomUUID() });
    await claimCheckRequest(f.runtime, check, { observeScopes: async () => ({ executionHost: f.task.executionHost, scopes: [] }) });
    const unknown = await inspectRemoteChecks(ctx, f.task, request);
    assert.equal(unknown.checks[0].stage, 'CLAIM_RECORDED'); assert.equal(unknown.checks[0].outcome, null);
    assert.equal(unknown.checks[0].currentLiveness, 'UNKNOWN'); assert.equal(validRemoteChecks(unknown, request), true);
    await assert.rejects(inspectRemoteChecks(ctx, f.task, { ...request, nonce: randomUUID() }));
    await assert.rejects(inspectRemoteChecks(ctx, f.task, { ...request, index: 0 }, true));
    assert.equal((await inspectRemoteChecks(ctx, f.task, request)).checks[0].stage, 'CLAIM_RECORDED');
  }, { checkedExecution: true });
});

test('bounded native check response validation refuses forged states and log selectors', () => {
  const request = { task: randomUUID(), attempt: null, nonce: randomUUID(), index: 0, limit: 4 };
  const value = { task: request.task, attempt: null, nonce: request.nonce, checks: [{ index: 0, stage: 'NOT_CLAIMED', currentLiveness: 'UNVERIFIED',
    outcome: { state: 'NOT_RUN', passed: false, current: false, code: null, signal: null } }], accepted: false, recovery: 'INSPECT_ONLY' };
  assert.equal(validRemoteChecks(value, request), true);
  for (const change of [v => v.accepted = true, v => v.checks[0].outcome.passed = true, v => v.checks[0].currentLiveness = 'STOPPED',
    v => v.checks[0].stage = 'CLAIM_RECORDED', v => v.checks.push(v.checks[0]), v => v.checks[0].index = 8,
    v => v.attempt = randomUUID(), v => v.nonce = randomUUID(), v => v.checks[0].outcome = null]) {
    const changed = structuredClone(value); change(changed); assert.equal(validRemoteChecks(changed, request), false);
  }
  const log = { ...value, checks: [{ index: 0, stage: 'START_RECORDED', currentLiveness: 'UNKNOWN',
    outcome: { state: 'INCOMPLETE', passed: false, current: false, code: null, signal: null } }], index: 0, log: { start: 0, end: 4, size: 4, text: 'data' } };
  assert.equal(validRemoteChecks(log, request, true), true);
  assert.equal(validRemoteChecks({ ...log, index: 1 }, request, true), false);
  assert.equal(validRemoteChecks({ ...log, log: { ...log.log, end: 5, size: 5, text: 'large' } }, request, true), false);
});
