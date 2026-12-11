// Local inert materialization: actual Git/files/fsync/flock; synthetic remote
// worker/scope evidence only. No model, source execution, Git checkout by importer,
// activation, integration or cleanup operation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, lstat, readdir, symlink, mkdtemp, rm, unlink, link, chmod, rename, cp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { resultFixture } from './result-transfer-fixture.mjs';
import { digest } from '../core.mjs';
import { scopeName } from '../containment.mjs';
import { collectCheckedInitialResult, checkedInitialBinding } from '../checked-result.mjs';
import { importCheckedResult, checkedMirrorName } from '../checked-mirror.mjs';
import { resultOriginIdentity, importRemoteResult } from '../result-transfer.mjs';
import { cleanupReviewMirror } from '../mirror-cleanup.mjs';
import { repositoryIdentity } from '../repository.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { withTaskLock } from '../lock.mjs';
import { exportSourceSnapshot } from '../source-transfer.mjs';
import { cleanupCheckedMirror } from '../checked-mirror-cleanup.mjs';

async function fixture(fn) {
  await resultFixture(async f => {
    const scope = scopeName(f.task.id), boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    await writeFile(join(f.task.directory, 'started.json'), JSON.stringify({ started: new Date().toISOString() }), { mode: 0o600 });
    await writeFile(join(f.task.directory, 'containment.json'), JSON.stringify({ version: 1, task: f.task.id, attempt: null, scope,
      cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi.slice/pi-delegates.slice/${scope}`,
      bootId: boot, inode: 123, device: 42, recordedAt: new Date().toISOString() }), { mode: 0o600 });
    const binding = checkedInitialBinding(f.task, f.runtimePath, digest(await readFile(f.runtimePath)));
    const options = { ...f.options, binding, runtime: { ...f.options.runtime, state: f.runtime.state, remoteSourceRoot: f.runtime.remoteSourceRoot } };
    await fn({ ...f, oldOptions: f.options, options, collect: () => collectCheckedInitialResult(f.runtimePath, f.request, { observe: f.observe,
      observeScopes: async () => ({ executionHost: f.task.executionHost, scopes: [] }) }) });
  }, { checkedExecution: true });
}
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });

test('checked INITIAL mirror retains exact binary/source/report data and metadata, not executable modes, symlinks or task/Git identity', async () => {
  await fixture(async f => {
    const index = await readFile(join(f.repo, '.git', 'index'));
    await writeFile(join(f.task.worktree, 'source.txt'), 'worker change\n');
    await writeFile(join(f.task.worktree, 'code.sh'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    await writeFile(join(f.task.worktree, 'binary'), Buffer.from([255, 0, 42]));
    await writeFile(join(f.task.directory, 'report.md'), Buffer.from([255, 0, 10]), { mode: 0o600 });
    await writeFile(join(f.task.directory, 'result.json'), '{"accepted":true,"untrusted":true}', { mode: 0o600 });
    const value = await f.collect(), review = await importCheckedResult(value, f.options);
    assert.equal(review.kind, 'remote-checked-review-mirror'); assert.equal(review.resultKind, 'remote-checked-initial-result');
    assert.equal(review.sourceState, 'UNCHANGED'); assert.equal(review.runnable, false); assert.equal(review.accepted, false);
    assert.equal(review.currentLiveness, 'UNVERIFIED'); assert.equal(review.checks[0].state, 'NOT_RUN'); assert.deepEqual(review.missingChecks, [0]);
    assert.equal(await readFile(join(review.mirror, 'baseline/source.txt'), 'utf8'), 'working\r\n');
    assert.equal(await readFile(join(review.mirror, 'current/source.txt'), 'utf8'), 'worker change\n');
    assert.deepEqual(await readFile(join(review.mirror, 'current/binary')), Buffer.from([255, 0, 42]));
    assert.equal((await lstat(join(review.mirror, 'current/internal-link'))).isSymbolicLink(), false);
    assert.equal(await readFile(join(review.mirror, 'current/internal-link'), 'utf8'), 'source.txt');
    assert.equal((await lstat(join(review.mirror, 'current/code.sh'))).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(join(review.mirror, 'artifact-report.md')), Buffer.from([255, 0, 10]));
    assert.deepEqual(JSON.parse(await readFile(join(review.mirror, 'result.json'))), value);
    assert.equal(JSON.parse(await readFile(join(review.mirror, 'checks/0/journal.json'))), null);
    assert.equal(JSON.parse(await readFile(join(review.mirror, 'checks/0/outcome.json'))).passed, false);
    assert.deepEqual(JSON.parse(await readFile(join(review.mirror, 'review.json'))), Object.fromEntries(Object.entries(review).filter(([key]) => !['mirror', 'mirrorIdentity'].includes(key))));
    await absent(join(review.mirror, 'task.json')); await absent(join(review.mirror, '.git')); await absent(join(review.mirror, 'current/.git'));
    await assert.rejects(repositoryIdentity(review.mirror, f.options.runtime));
    await assert.rejects(loadWorkspace({ ...f.runtime, state: f.mirrorRoot }, f.task.id));
    await assert.rejects(importRemoteResult(value, f.oldOptions));
    await assert.rejects(cleanupReviewMirror(value, f.options, { expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Old cleanup must refuse checked format.' }));
    assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index);
    assert.equal((await exportSourceSnapshot(f.repo, f.options.runtime)).fingerprint, f.source.fingerprint);
    await absent(f.trap);
    await assert.rejects(importCheckedResult(value, f.options), { code: 'EEXIST' });
  });
});

test('checked mirror origin drift is explicit and never auto-applied', async () => {
  await fixture(async f => {
    const value = await f.collect(); await writeFile(join(f.repo, 'source.txt'), 'unrelated local edit\n');
    const review = await importCheckedResult(value, f.options);
    assert.equal(review.sourceState, 'DRIFTED'); assert.deepEqual(review.changes, []);
    assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'unrelated local edit\n');
  });
});

test('malformed checked data/bindings/origin mapping refuse before any mirror files or locks are created', async () => {
  await fixture(async f => {
    const value = await f.collect();
    for (const change of [v => v.binding.host.id = 'foreign', v => v.binding.nonce = f.task.id,
      v => v.checks[0].outcome.passed = true, v => v.artifacts[4] = null,
      v => v.source.baseline[0].path = '../outside', v => v.accepted = true]) {
      const altered = structuredClone(value); change(altered); await assert.rejects(importCheckedResult(altered, f.options));
    }
    await assert.rejects(importCheckedResult(value, { ...f.options, originIdentity: { ...f.options.originIdentity, inode: 0 } }));
    await assert.rejects(importCheckedResult(value, { ...f.options, previous: value }));
    assert.deepEqual(await readdir(f.mirrorRoot), []);
  });
});

test('source/worktrees/state/Git-context and symlink mirror roots or contradictory provenance refuse', async () => {
  await fixture(async f => {
    const value = await f.collect(), alias = join(f.dir, 'alias'); await symlink(f.mirrorRoot, alias);
    for (const mirrorRoot of [f.repo, f.dir, join(f.repo, 'nested'), f.task.repo + '.worktrees', f.runtime.state, f.runtime.remoteSourceRoot, alias]) {
      await assert.rejects(importCheckedResult(value, { ...f.options, mirrorRoot }));
    }
    const unrelated = join(f.dir, 'unrelated'); await mkdir(unrelated, { mode: 0o700 });
    execFileSync(f.runtime.git, ['init', '-q', '--template=', unrelated]);
    const nested = join(unrelated, 'mirrors'); await mkdir(nested, { mode: 0o700 });
    await assert.rejects(importCheckedResult(value, { ...f.options, mirrorRoot: nested })); assert.deepEqual(await readdir(nested), []);
    const originIdentity = await resultOriginIdentity(unrelated, f.options.runtime);
    await assert.rejects(importCheckedResult(value, { ...f.options, repo: unrelated, originIdentity }));
    assert.deepEqual(await readdir(f.mirrorRoot), []);
  });
});

test('mirror roots cannot contain a canonical main repository even when the captured origin is an external linked checkout', async () => {
  await fixture(async f => {
    const value = await f.collect(), external = await mkdtemp(join(tmpdir(), 'checked-origin-linked-')), worktree = join(external, 'origin');
    try {
      execFileSync(f.runtime.git, ['-C', f.repo, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--no-checkout', '-b', 'test-checked-origin', worktree, 'HEAD'], { stdio: 'pipe' });
      const originIdentity = await resultOriginIdentity(worktree, f.options.runtime), wrapper = join(f.dir, 'mirror-git-wrapper'), calls = join(f.dir, 'mirror-git-calls');
      await writeFile(wrapper, `#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');const result=cp.spawnSync(${JSON.stringify(f.runtime.git)},args,{stdio:'inherit',env:process.env});process.exitCode=result.status??1;\n`, { mode: 0o700 });
      const { state: _state, remoteSourceRoot: _source, ...localRuntime } = f.options.runtime;
      await assert.rejects(importCheckedResult(value, { ...f.options, runtime: { ...localRuntime, git: wrapper }, repo: worktree, originIdentity, mirrorRoot: f.dir }));
      assert.equal((await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).some(args => args.includes('ls-files')), false);
      assert.equal((await readdir(f.dir)).some(name => name.startsWith('checked-')), false);
    } finally {
      execFileSync(f.runtime.git, ['-C', f.repo, 'worktree', 'remove', '--force', worktree], { stdio: 'pipe' });
      await rm(external, { recursive: true });
    }
  });
});

test('caller mutation cannot change an async checked materialization; no remote side or executable data is touched', async () => {
  await fixture(async f => {
    await writeFile(join(f.task.directory, 'report.md'), 'original report', { mode: 0o600 });
    const value = await f.collect(), snapshot = structuredClone(value), config = structuredClone(f.options);
    const review = await importCheckedResult(value, config, { guard: () => {
      value.source.baseline.length = 0; value.artifacts[0].data = 'INVALID'; value.checks[0].outcome.passed = true;
      config.mirrorRoot = f.repo; config.originIdentity.inode = 0; config.runtime.git = '/must-not-run';
    } });
    assert.deepEqual(JSON.parse(await readFile(join(review.mirror, 'result.json'))), snapshot);
    assert.equal(await readFile(join(review.mirror, 'artifact-report.md'), 'utf8'), 'original report');
    assert.equal(review.checks[0].passed, false); assert.equal(review.sourceState, 'UNCHANGED');
  });
});

test('interrupted/corrupted materializations retain data without completion or automatic overwrite/retry', async () => {
  for (const mode of ['abort', 'tamper']) await fixture(async f => {
    const value = await f.collect(), path = join(f.mirrorRoot, checkedMirrorName(f.task.id, value.fingerprint));
    await assert.rejects(importCheckedResult(value, f.options, { guard: () => {
      if (mode === 'abort') throw new Error('explicit test cancellation');
      // Guard is deliberately before final verification; a complete marker must
      // not survive even this trusted callback changing already written bytes.
      execFileSync(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(path, 'current/source.txt'))},'FORGED')`]);
    } }));
    await absent(join(path, 'review.json')); assert.ok((await readdir(path)).includes('result.json'));
    await assert.rejects(importCheckedResult(value, f.options), { code: 'EEXIST' });
  });
});

test('per-task local mirror lock excludes materialization without claiming a complete result', async () => {
  await fixture(async f => {
    const value = await f.collect();
    await withTaskLock({ ...f.options.runtime, state: f.mirrorRoot }, f.task.id, true, async () => {
      await assert.rejects(importCheckedResult(value, f.options), /busy/);
    });
    await absent(join(f.mirrorRoot, checkedMirrorName(f.task.id, value.fingerprint)));
  });
});

async function materialized(fn) {
  await fixture(async f => {
    const value = await f.collect(), review = await importCheckedResult(value, f.options);
    const request = { expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Reviewed synthetic inert data; keep independent envelope.' };
    await fn({ ...f, value, review, request,
      cleanup: (options = f.options, input = request, control = {}) => cleanupCheckedMirror(value, options, input, control) });
  });
}
const closingPath = f => join(f.review.mirror, 'checked-mirror-cleanup.json');

test('checked local cleanup binds acknowledged review hash/identity, removes only mirror and never queries Git/remote or changes original data', async () => {
  await materialized(async f => {
    const index = await readFile(join(f.repo, '.git/index')), task = await readFile(join(f.task.directory, 'task.json'));
    const marker = await readFile(join(f.review.mirror, 'review.json'));
    assert.equal(digest(marker), f.review.mirrorIdentity.reviewSha256);
    f.rows[0].phase = 'RUNNING'; // remote status is irrelevant to LOCAL inert-copy disposal
    await writeFile(join(f.repo, 'source.txt'), 'new independent local work\n');
    const result = await f.cleanup({ ...f.options, runtime: { ...f.options.runtime, git: '/must-not-run' } });
    assert.equal(result.remoteCleanup, false); assert.equal(result.archived, false); assert.equal(result.removed, f.review.mirror);
    await absent(f.review.mirror); assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'new independent local work\n');
    assert.deepEqual(await readFile(join(f.repo, '.git/index')), index); assert.deepEqual(await readFile(join(f.task.directory, 'task.json')), task);
    await assert.rejects(f.cleanup()); // absence is not a fabricated ACK or automatic replay
  });
});

test('wrong/stale checked mirror identity, missing review digest and changed completion metadata refuse before closing/deletion', async () => {
  await materialized(async f => {
    for (const change of [r => r.expectedIdentity.inode++, r => r.expectedIdentity.materialization = '11111111-1111-4111-8111-111111111111',
      r => r.expectedIdentity.reviewSha256 = '0'.repeat(64), r => delete r.expectedIdentity.reviewSha256,
      r => r.expectedIdentity.extra = true, r => r.disposition = 'automatic', r => r.summary = '']) {
      const request = structuredClone(f.request); change(request); await assert.rejects(f.cleanup(f.options, request));
      await absent(closingPath(f));
    }
    const path = join(f.review.mirror, 'review.json'), data = JSON.parse(await readFile(path));
    data.sourceState = 'DRIFTED'; await writeFile(path, JSON.stringify(data, null, 2) + '\n');
    await assert.rejects(f.cleanup()); await absent(closingPath(f));
    assert.ok((await readdir(f.review.mirror)).includes('result.json'));
  });
});

test('checked local cleanup rejects altered payload/extra operational files/symlinks/hardlinks/nonprivate modes without deleting targets', async () => {
  for (const mode of ['payload', 'extra', 'symlink', 'hardlink', 'mode']) await materialized(async f => {
    const path = join(f.review.mirror, 'current/source.txt'), other = join(f.dir, 'shared-asset');
    await writeFile(other, 'working\r\n', { mode: 0o600 });
    if (mode === 'payload') await writeFile(path, 'forged');
    if (mode === 'extra') await writeFile(join(f.review.mirror, 'operational-plan.md'), 'KEEP REAL PLAN', { mode: 0o600 });
    if (mode === 'symlink' || mode === 'hardlink') { await unlink(path); if (mode === 'symlink') await symlink(other, path); else await link(other, path); }
    if (mode === 'mode') await chmod(path, 0o400);
    await assert.rejects(f.cleanup()); await absent(closingPath(f));
    assert.equal(await readFile(other, 'utf8'), 'working\r\n'); assert.ok((await readdir(f.review.mirror)).includes('result.json'));
  });
});

test('checked cleanup protects declared sessions/plans including missing leaves through symlinked ancestors and source/state aliases', async () => {
  await materialized(async f => {
    const alias = join(f.dir, 'session-alias'); await symlink(join(f.review.mirror, 'current'), alias);
    for (const extra of [{ sessionFiles: [join(f.review.mirror, 'current/source.txt')] },
      { sessionFiles: [join(alias, 'not-created-yet.json')] }, { protectedPaths: [join(f.review.mirror, 'checks')] },
      { sessionFiles: null }, { protectedPaths: 'invalid' }]) {
      await assert.rejects(f.cleanup({ ...f.options, ...extra })); await absent(closingPath(f));
    }
    const stateAlias = join(f.dir, 'state-alias'); await symlink(f.mirrorRoot, stateAlias);
    await assert.rejects(f.cleanup({ ...f.options, runtime: { ...f.options.runtime, state: stateAlias } }));
    await assert.rejects(importCheckedResult(f.value, { ...f.options, runtime: { ...f.options.runtime, state: stateAlias } }));
    await absent(closingPath(f));
  });
});

test('checked cleanup rejects a copied/replaced root even with identical bytes and completion JSON', async () => {
  await materialized(async f => {
    const old = f.review.mirror + '-retained-original'; await rename(f.review.mirror, old);
    await cp(old, f.review.mirror, { recursive: true }); await chmod(f.review.mirror, 0o700);
    await assert.rejects(f.cleanup()); await absent(closingPath(f));
    assert.ok((await readdir(old)).includes('review.json')); assert.ok((await readdir(f.review.mirror)).includes('review.json'));
  });
});

test('checked cleanup cancellation before intent keeps complete mirror; interruption after payload/review deletion requires exact explicit continuation', async () => {
  await materialized(async f => {
    await assert.rejects(f.cleanup(f.options, f.request, { guard: () => { throw new Error('stop before intent'); } }), /stop before intent/);
    await absent(closingPath(f)); assert.ok((await readdir(f.review.mirror)).includes('review.json'));
    const result = await f.cleanup(); assert.equal(result.remoteCleanup, false); await absent(f.review.mirror);
  });
  for (const when of ['payload', 'review']) await materialized(async f => {
    let calls = 0;
    await assert.rejects(f.cleanup(f.options, f.request, { guard: async () => {
      calls++;
      if (when === 'payload' && calls === 3) throw new Error('stop after first payload deletion');
      if (when === 'review') {
        try { await lstat(join(f.review.mirror, 'review.json')); } catch (error) { if (error.code === 'ENOENT') throw new Error('stop after review deletion'); throw error; }
      }
    } }), /stop after/);
    assert.ok(await lstat(closingPath(f)));
    if (when === 'review') await absent(join(f.review.mirror, 'review.json'));
    await assert.rejects(f.cleanup(f.options, { ...f.request, summary: 'A different intent cannot silently replace the closing transaction.' }));
    const result = await f.cleanup(); assert.equal(result.removed, f.review.mirror); await absent(f.review.mirror);
  });
});

test('checked closing subsets still reject unexpected/changed data and invalid markers; no automatic recovery of partial imports', async () => {
  for (const mode of ['extra', 'changed', 'closing-null']) await materialized(async f => {
    let calls = 0;
    await assert.rejects(f.cleanup(f.options, f.request, { guard: () => { if (++calls === 2) throw new Error('pause after closing'); } }), /pause/);
    if (mode === 'extra') await writeFile(join(f.review.mirror, 'unknown'), 'KEEP', { mode: 0o600 });
    if (mode === 'changed') await writeFile(join(f.review.mirror, 'current/source.txt'), 'CHANGED');
    if (mode === 'closing-null') await writeFile(closingPath(f), 'null\n');
    await assert.rejects(f.cleanup()); assert.ok((await readdir(f.review.mirror)).includes('result.json'));
  });
  await materialized(async f => {
    await unlink(join(f.review.mirror, 'review.json')); await assert.rejects(f.cleanup()); await absent(closingPath(f));
  });
});

test('checked cleanup snapshots caller requests and blocks a session redirected into the mirror during deletion', async () => {
  await materialized(async f => {
    const value = structuredClone(f.value), config = structuredClone(f.options), request = structuredClone(f.request);
    const removed = await cleanupCheckedMirror(value, config, request, { guard: () => {
      value.source.baseline.length = 0; config.mirrorRoot = f.repo; request.expectedIdentity.inode = 0; request.summary = 'mutated';
    } });
    assert.equal(removed.summary, f.request.summary); await absent(f.review.mirror);
  });
  await materialized(async f => {
    const alias = join(f.dir, 'later-session-alias'), options = { ...f.options, sessionFiles: [join(alias, 'future.json')] }; let calls = 0;
    await assert.rejects(f.cleanup(options, f.request, { guard: async () => { if (++calls === 3) await symlink(join(f.review.mirror, 'current'), alias); } }));
    assert.ok(await lstat(closingPath(f))); assert.ok((await readdir(f.review.mirror)).includes('current'));
    await unlink(alias); await f.cleanup(options); await absent(f.review.mirror);
  });
});

test('checked cleanup revalidates callback mutations before claiming subsets and keeps final closing witness for reintroduced data', async () => {
  await materialized(async f => {
    await assert.rejects(f.cleanup(f.options, f.request, { guard: async () => { await unlink(join(f.review.mirror, 'result.json')); } }));
    await absent(closingPath(f)); assert.ok((await readdir(f.review.mirror)).includes('review.json'));
  });
  await materialized(async f => {
    let reintroduced = false;
    await assert.rejects(f.cleanup(f.options, f.request, { guard: async () => {
      if (!reintroduced) {
        try { await lstat(join(f.review.mirror, 'review.json')); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          reintroduced = true; await writeFile(join(f.review.mirror, 'result.json'), JSON.stringify(f.value) + '\n', { mode: 0o600 });
        }
      }
    } }));
    assert.equal(reintroduced, true); assert.ok(await lstat(closingPath(f)));
    await f.cleanup(); await absent(f.review.mirror);
  });
  await materialized(async f => {
    let calls = 0;
    try {
      await assert.rejects(f.cleanup(f.options, f.request, { guard: async () => { if (++calls === 3) await chmod(f.mirrorRoot, 0o770); } }));
      assert.ok(await lstat(closingPath(f)));
    } finally { await chmod(f.mirrorRoot, 0o700); }
    await f.cleanup(); await absent(f.review.mirror);
  });
});

test('checked cleanup local task lock excludes active readers/materializers without starting a closing transaction', async () => {
  await materialized(async f => {
    await withTaskLock({ ...f.options.runtime, state: f.mirrorRoot }, f.task.id, true, async () => { await assert.rejects(f.cleanup(), /busy/); });
    await absent(closingPath(f)); assert.ok((await readdir(f.review.mirror)).includes('review.json'));
  });
});
