// Real Git/preparation/admission/current guards and raw bytes. No model,
// provider, check execution, endpoint, remote transport or source integration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, lstat, mkdir, symlink, link, unlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resultFixture } from './result-transfer-fixture.mjs';
import { collectCheckedInitialResult, validateCheckedInitialResult, checkedInitialBinding } from '../checked-result.mjs';
import { validateRemoteResult } from '../result-transfer.mjs';
import { digest } from '../core.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { claimCheckRequest } from '../check-journal.mjs';
import { prepareCheckRequest } from '../check-context.mjs';
import { scopeName } from '../containment.mjs';

async function fixture(fn) {
  await resultFixture(async f => {
    await workerStarted(f);
    const observeScopes = async () => ({ executionHost: f.task.executionHost, scopes: [] });
    const options = { observe: f.observe, observeScopes };
    const binding = checkedInitialBinding(f.task, f.runtimePath, digest(await readFile(f.runtimePath)));
    await fn({ ...f, noCheckOptions: f.options, options, binding, collectChecked: more => collectCheckedInitialResult(f.runtimePath, f.request, { ...options, ...more }),
      validate: value => validateCheckedInitialResult(value, { binding, origin: f.source }) });
  }, { checkedExecution: true, revisionPreparation: true, revisionAdmission: true });
}
function reseal(value) {
  const { fingerprint: _, ...body } = value;
  value.fingerprint = digest(JSON.stringify(body)); return value;
}
async function workerStarted(f) {
  await writeFile(join(f.task.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
  const scope = scopeName(f.task.id);
  await writeFile(join(f.task.directory, 'containment.json'), JSON.stringify({ version: 1, task: f.task.id, attempt: null, scope,
    cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`,
    bootId: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(), inode: 123, device: 42, recordedAt: new Date().toISOString() }), { mode: 0o600 });
}

test('checked INITIAL has distinct format, explicit NOT_RUN/null evidence, deterministic fingerprint and no readiness claim', async () => {
  await fixture(async f => {
    const before = await readFile(join(f.task.directory, 'task.json'));
    const result = await f.collectChecked();
    assert.equal(result.kind, 'remote-checked-initial-result'); assert.equal(result.version, 1);
    assert.deepEqual(result.checks[0].outcome, { state: 'NOT_RUN', passed: false, current: false, code: null, signal: null });
    assert.equal(result.checks[0].journal, null); assert.deepEqual(result.checks[0].artifacts, [null, null, null, null]);
    const validated = f.validate(result);
    assert.deepEqual(validated.missingChecks, [0]); assert.equal(validated.currentLiveness, 'UNVERIFIED'); assert.equal(validated.accepted, false);
    assert.equal((await f.collectChecked()).fingerprint, result.fingerprint);
    assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), before);
    await assert.rejects(lstat(join(f.runtime.state, '.locks', 'checks')), { code: 'ENOENT' });
    await assert.rejects(f.collect()); // old no-check exporter remains closed
    assert.throws(() => validateRemoteResult(result, f.noCheckOptions));
    await assert.rejects(prepareRemoteRevision(f.runtimePath, { task: f.task.id, attempt: randomUUID(), nonce: randomUUID(),
      expectedHost: f.task.executionHost, expectedNonce: f.task.nonce, expectedFingerprint: result.fingerprint,
      plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'A FIRST profile override remains forbidden.', profile: 'other' } }, { observe: f.observe }));
  });
});

test('complete binary/new/deleted/executable source and raw non-UTF8 reports are retained as exact inert data', async () => {
  await fixture(async f => {
    await writeFile(join(f.task.worktree, 'new.bin'), Buffer.from([255, 0, 42]), { mode: 0o700 });
    await unlink(join(f.task.worktree, 'nested/file'));
    const report = Buffer.from([255, 0, 10]); await writeFile(join(f.task.directory, 'report.md'), report, { mode: 0o600 });
    // Protected input may not be deleted: approval must reject it first.
    await assert.rejects(f.collectChecked());
    await writeFile(join(f.task.worktree, 'nested/file'), 'nested\n', { mode: 0o600 });
    await unlink(join(f.task.worktree, 'new.txt'));
    const value = await f.collectChecked(), decoded = f.validate(value);
    assert.equal(decoded.source.snapshot.baseline.some(file => file.path === 'new.txt'), false);
    assert.deepEqual(Buffer.from(value.artifacts[0].data, 'base64'), report);
    const added = decoded.source.snapshot.baseline.find(file => file.path === 'new.bin'); assert.equal(added.mode, '100755');
    assert.deepEqual(decoded.source.blobs.get(added.blob), Buffer.from([255, 0, 42]));
    assert.notEqual(value.verificationFingerprint, f.task.sourceFingerprint);
  });
});

test('receiver rejects changed host/profile/plan/runtime/template/source origin and forged success even with a recomputed envelope hash', async () => {
  await fixture(async f => {
    const value = await f.collectChecked();
    for (const change of [v => v.binding.host.id = 'foreign', v => v.binding.executionUid++, v => v.binding.profile = 'other',
      v => v.binding.taskPlanHash = '0'.repeat(64), v => v.binding.runtime.sha256 = '0'.repeat(64),
      v => v.binding.verification.prepared.sha256 = '0'.repeat(64), v => v.binding.checks[0].targets = ['//:other'],
      v => v.binding.verification.extra = true, v => v.binding.checks[0].extra = true,
      v => v.artifacts[4] = null, v => v.artifacts[5] = null,
      v => v.checks[0].outcome.passed = true, v => v.checks[0].outcome.state = 'COMPLETE', v => v.checks = [],
      v => v.accepted = true, v => v.extra = true, v => v.binding.sourceHead = '0'.repeat(40)]) {
      const changed = structuredClone(value); change(changed); reseal(changed); assert.throws(() => f.validate(changed));
    }
    const origin = structuredClone(f.source); origin.fingerprint = '0'.repeat(64);
    assert.throws(() => validateCheckedInitialResult(value, { binding: f.binding, origin }));
  });
});

test('unstarted check claims, active/unknown worker status, missing startup proof and foreign scopes block collection', async () => {
  await fixture(async f => {
    for (const phase of ['RUNNING', 'QUEUED', 'UNKNOWN', 'ADMISSION_UNKNOWN']) { f.rows[0].phase = phase; await assert.rejects(f.collectChecked()); }
    f.rows[0].phase = 'EXITED';
    const started = join(f.task.directory, 'started.json'), contained = join(f.task.directory, 'containment.json');
    await unlink(started); await unlink(contained);
    for (const phase of ['EXITED', 'KILLED']) { f.rows[0].phase = phase; await assert.rejects(f.collectChecked()); }
    const row = { ...f.rows[0], phase: 'EXITED' }; f.rows.splice(0);
    await assert.rejects(f.collectChecked()); // ABSENT is not never-started/idle proof either
    f.rows.push(row);
    await writeFile(started, '{}', { mode: 0o600 }); await assert.rejects(f.collectChecked());
    await workerStarted(f);
    await assert.rejects(f.collectChecked({ observeScopes: async () => ({ executionHost: f.task.executionHost,
      scopes: [`pi-delegate-check-${f.task.id}-${randomUUID()}.scope`] }) }));
    await workerStarted(f);
    const request = await prepareCheckRequest(f.runtimePath, { task: f.task.id, attempt: null, index: 0, nonce: randomUUID() });
    await claimCheckRequest(f.runtime, request, f.options);
    await assert.rejects(f.collectChecked());
  });
});

test('orphan check roots, unsafe artifacts and oversize logs/reports refuse without deleting or truncating data', async () => {
  await fixture(async f => {
    const report = join(f.task.directory, 'report.md');
    await writeFile(report, Buffer.alloc(1024 * 1024 + 1), { mode: 0o600 }); await assert.rejects(f.collectChecked());
    assert.equal((await lstat(report)).size, 1024 * 1024 + 1); await unlink(report);
    await symlink('/etc/hosts', report); await assert.rejects(f.collectChecked()); await unlink(report);
    await writeFile(report, 'data', { mode: 0o600 }); const alias = join(f.task.directory, 'alias'); await link(report, alias);
    await assert.rejects(f.collectChecked()); await unlink(alias); await unlink(report);
    const checks = join(f.task.directory, 'checks'); await mkdir(checks, { mode: 0o700 }); await mkdir(join(checks, randomUUID()), { mode: 0o700 });
    await assert.rejects(f.collectChecked()); assert.equal((await readdir(checks)).length, 1);
  });
});

test('late backend/scope observer source and artifact drift is detected after the final idle queries', async () => {
  for (const kind of ['source', 'report', 'policy']) await fixture(async f => {
    let calls = 0;
    const trigger = kind === 'policy' ? 5 : 3;
    await assert.rejects(f.collectChecked({ observe: async id => {
      if (++calls === trigger) await writeFile(kind === 'source' ? join(f.task.worktree, 'late.txt') : kind === 'report' ? join(f.task.directory, 'report.md') : f.task.execution.policy.path,
        'late mutation', { mode: 0o600 });
      return f.observe(id);
    } }));
    assert.ok(calls >= trigger);
  });
  await fixture(async f => {
    let calls = 0;
    await assert.rejects(f.collectChecked({ observeScopes: async () => {
      if (++calls === 6) await writeFile(join(f.task.directory, 'report.md'), 'last scope observer mutation', { mode: 0o600 });
      return f.options.observeScopes();
    } }));
    assert.equal(calls, 6);
  });
});
