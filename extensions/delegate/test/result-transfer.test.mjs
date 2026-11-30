// Temporary Git/files/fsync/locks and fake backend; no real workers or services.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm, symlink, link, lstat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sourceFixture, executable } from './source-transfer-fixture.mjs';
import { environmentFixture } from './environment-fixture.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { currentExecutionHost } from '../execution-host.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { digest, snapshot } from '../core.mjs';
import { withTaskLock } from '../lock.mjs';
import { COMPLETE } from '../admission-records.mjs';
import { exportRemoteResult, validateRemoteResult, importRemoteResult, remoteSourceBase, resultOriginIdentity, RESULT_LIMITS } from '../result-transfer.mjs';
import { exportSourceSnapshot } from '../source-transfer.mjs';
import { execFileSync } from 'node:child_process';

async function fixture(fn) {
  return sourceFixture(async f => {
    const home = join(f.dir, 'remote'); await mkdir(home, { mode: 0o700 });
    const state = join(home, 'state'), sourceRoot = join(home, 'sources');
    await mkdir(state, { mode: 0o700 }); await mkdir(sourceRoot, { mode: 0o700 });
    const policyPath = join(home, 'policy.json'), policyText = JSON.stringify({ version: 1, operator: 'fixture', settings: {} });
    await writeFile(policyPath, policyText, { mode: 0o600 });
    const runtime = { git: f.runtime.git, flock: executable('flock'), node: process.execPath, pi: '/fixture/pi', claude: '/fixture/claude',
      ssh: '/fixture/ssh', home, state, launcher: '/fixture/launcher', path: process.env.PATH,
      disposableProtocol: 1, containmentProtocol: 1, revisionProtocol: 1, systemdRun: '/fixture/systemd-run', executionHostId: 'fixture-remote',
      remoteAdmissionProtocol: 1, remotePreparationProtocol: 1, remoteSourceRoot: sourceRoot, workerSlice: 'pi-delegates.slice',
      profiles: { fixture: { command: '/fixture/check', args: ['{targets}'], prepared: { path: '/fixture/prepared.json', sha256: 'f'.repeat(64) } } } };
    Object.assign(runtime, environmentFixture(runtime, '/fixture/worker')); runtime.environmentProtocol = 2;
    for (const e of Object.values(runtime.environments)) Object.assign(e, { policy: { path: policyPath, sha256: digest(policyText) },
      checkLauncher: e.capabilities.checks ? '/fixture/check-launcher' : null,
      isolation: { filesystem: 'operator-allowlist', network: 'worker-host/check-none', credentials: 'access-lease-or-none' },
      routes: { pi: ['fixture/model'], claude: ['claude-sonnet-4-6'] } });
    const runtimePath = join(home, 'runtime.json'); await writeFile(runtimePath, JSON.stringify(runtime), { mode: 0o600 });
    const namespace = randomUUID(), id = randomUUID(), host = await currentExecutionHost(runtime);
    await prepareRemoteSource(runtimePath, { task: id, nonce: randomUUID(), expectedHost: host, source: f.source,
      plan: { environment: 'implementation', backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Fixture only', checks: [] }, owner: { session: randomUUID() } }, { namespace });
    let task = await loadWorkspace(runtime, id), nonce = randomUUID(), rows = [];
    const backend = { config: { namespace, home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => rows,
      add: async () => { rows = [{ id: 42, created: new Date().toISOString(), phase: 'STASHED', references: [id], label: `pi:${namespace}:${nonce}` }]; return 42; },
      enqueue: async () => { rows[0].phase = 'QUEUED'; } };
    await admitPreparedTask(runtimePath, { task: id, attempt: null, nonce, expectedHost: host, expectedFingerprint: await snapshot(task, runtime) }, { backend });
    task = await loadWorkspace(runtime, id); rows[0].phase = 'EXITED'; rows[0].exitCode = 0;
    const observe = async () => ({ namespace, tasks: rows });
    const request = { task: id, expectedHost: host, expectedNonce: nonce };
    const mirrorRoot = join(f.dir, 'mirrors'); await mkdir(mirrorRoot, { mode: 0o700 });
    const binding = { task: id, attempt: null, nonce, host, sourceFingerprint: f.source.fingerprint, sourceHead: f.source.head.oid,
      sourceTree: task.sourceTree, base: task.base };
    const options = { binding, origin: f.source, repo: f.repo, originIdentity: await resultOriginIdentity(f.repo, f.runtime), runtime: f.runtime, mirrorRoot };
    const remoteGit = (...args) => execFileSync(runtime.git, ['-C', task.worktree, '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', ...args], { encoding: 'utf8' });
    await fn({ ...f, runtime, runtimePath, task, rows, observe, request, binding, options, mirrorRoot, remoteGit,
      collect: (config = {}) => exportRemoteResult(runtimePath, request, { observe, ...config }) });
  });
}
const reseal = v => { const { fingerprint: _fingerprint, ...body } = v; v.fingerprint = digest(JSON.stringify(body)); return v; };

test('exact committed/dirty/binary/new/deleted/mode results import into inert review mirrors without changing the source', () => fixture(async f => {
  const index = await readFile(join(f.repo, '.git', 'index'));
  await writeFile(join(f.task.worktree, 'source.txt'), 'committed change\n');
  f.remoteGit('add', 'source.txt'); f.remoteGit('commit', '-qm', 'foreground result');
  const committedHead = f.remoteGit('rev-parse', 'HEAD').trim();
  await writeFile(join(f.task.worktree, 'binary'), Buffer.from([255, 0, 7]));
  await writeFile(join(f.task.worktree, 'new-result'), 'new\r\n');
  await rm(join(f.task.worktree, 'new.txt'));
  await chmod(join(f.task.worktree, 'nested', 'file'), 0o600);
  await writeFile(join(f.task.directory, 'report.md'), 'Full report\n' + 'x'.repeat(16000), { mode: 0o600 });
  await writeFile(join(f.task.directory, 'result.json'), '{"accepted":true,"untrusted":"not acceptance"}', { mode: 0o600 });
  const result = await f.collect();
  assert.equal(result.source.head.oid, committedHead); assert.equal(result.binding.base, remoteSourceBase(f.source));
  validateRemoteResult(result, f.options);
  const review = await importRemoteResult(result, f.options);
  assert.equal(review.accepted, false); assert.equal(review.sourceState, 'UNCHANGED'); assert.deepEqual(review.checks, []);
  assert.deepEqual(review.changes.map(c => c.path), ['binary', 'nested/file', 'new-result', 'new.txt', 'source.txt']);
  assert.deepEqual(await readFile(join(review.mirror, 'current', 'binary')), Buffer.from([255, 0, 7]));
  assert.equal(await readFile(join(review.mirror, 'baseline', 'source.txt'), 'utf8'), 'working\r\n');
  assert.equal(await readFile(join(review.mirror, 'current', 'source.txt'), 'utf8'), 'committed change\n');
  assert.equal((await readFile(join(review.mirror, 'artifact-report.md'))).length, 16012);
  assert.equal((await lstat(join(review.mirror, 'current', 'internal-link'))).isSymbolicLink(), false);
  assert.equal(await readFile(join(review.mirror, 'current', 'internal-link'), 'utf8'), 'source.txt');
  assert.equal((await lstat(join(review.mirror, 'baseline', 'nested', 'file'))).mode & 0o111, 0);
  await assert.rejects(lstat(join(review.mirror, 'current', '.git')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index);
  assert.equal((await exportSourceSnapshot(f.repo, f.runtime)).fingerprint, f.source.fingerprint);
  await assert.rejects(importRemoteResult(result, f.options), { code: 'EEXIST' });
  await assert.rejects(readFile(f.trap), { code: 'ENOENT' });
}));

test('absent artifacts remain missing; an absent or KILLED backend row is not completion or success', () => fixture(async f => {
  for (const absent of [false, true]) {
    f.rows[0].phase = 'KILLED';
    const result = await f.collect(absent ? { observe: async () => ({ namespace: f.task.namespace, tasks: [] }) } : {});
    assert.equal(result.status.phase, absent ? 'ABSENT' : 'KILLED'); assert.equal(result.status.exitCode, undefined);
    assert.deepEqual(result.artifacts, [null, null, null]);
    const review = await importRemoteResult(result, f.options); assert.equal(review.accepted, false);
  }
}));

test('origin drift is explicit and never auto-applied or confused with remote source identity', () => fixture(async f => {
  const result = await f.collect();
  await writeFile(join(f.repo, 'source.txt'), 'unrelated local edit\n');
  const review = await importRemoteResult(result, f.options);
  assert.equal(review.sourceState, 'DRIFTED'); assert.deepEqual(review.changes, []);
  assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'unrelated local edit\n');
}));

test('wrong host/task/nonce/base/origin binding and forged or malformed payloads refuse before creating mirrors', () => fixture(async f => {
  const result = await f.collect();
  const cases = [v => { v.binding.host.id = 'foreign'; }, v => { v.binding.task = randomUUID(); }, v => { v.binding.nonce = randomUUID(); },
    v => { v.binding.base = 'a'.repeat(40); }, v => { v.verificationFingerprint = 'invalid'; }, v => { v.source.blobs[0].data = ''; },
    v => { v.source.baseline[0].path = '../outside'; }, v => { v.artifacts[0] = { name: 'report.md', size: 1, sha256: 'a'.repeat(64), data: 'YQ==' }; },
    v => { v.status.phase = 'RUNNING'; }, v => { v.status.exitCode = false; }, v => { v.extra = true; },
    v => { v.accepted = true; reseal(v); }, v => { v.reviewRequired = false; reseal(v); }, v => { v.fingerprint = '0'.repeat(64); }];
  for (const change of cases) {
    const value = structuredClone(result); change(value);
    await assert.rejects(importRemoteResult(value, f.options));
  }
  await assert.rejects(importRemoteResult(result, { ...f.options, binding: { ...f.binding, base: 'a'.repeat(40) } }));
  const origin = structuredClone(f.source); origin.indexSha256 = 'a'.repeat(64); reseal(origin);
  await assert.rejects(importRemoteResult(result, { ...f.options, origin }));
  assert.deepEqual(await readdir(f.mirrorRoot), []);
}));

test('caller mutation cannot change an in-flight export request or validated import payload', () => fixture(async f => {
  const original = { ...f.request };
  const result = await f.collect({ guard: () => { f.request.task = randomUUID(); f.request.expectedNonce = randomUUID(); } });
  assert.equal(result.binding.task, original.task); assert.equal(result.binding.nonce, original.expectedNonce);
  // Pure validation produces independent canonical source/binding/artifact data.
  const validated = validateRemoteResult(result, f.options);
  result.binding.host.id = 'changed'; result.source.baseline.length = 0;
  assert.equal(validated.envelope.binding.host.id, 'fixture-remote'); assert.ok(validated.envelope.source.baseline.length);
}));

test('active/uncertain backend and busy task locks block export, including KILLED with missing scope evidence', () => fixture(async f => {
  for (const phase of ['QUEUED', 'RUNNING', 'UNKNOWN', 'ADMISSION_UNKNOWN', 'LOCKED', 'PAUSED', 'STASHED']) {
    f.rows[0].phase = phase; await assert.rejects(f.collect());
  }
  f.rows[0].phase = 'EXITED';
  await withTaskLock(f.runtime, f.task.id, true, async () => { await assert.rejects(f.collect()); });
  f.rows[0].phase = 'KILLED';
  await writeFile(join(f.task.directory, 'started.json'), '{}', { mode: 0o600 });
  await assert.rejects(f.collect(), /stopped-scope evidence/);
}));

test('incomplete admission, changed runtime and unsupported check/revision artifacts never export partial results', () => fixture(async f => {
  for (const name of ['check-0-fixture.json', 'revisions']) {
    await writeFile(join(f.task.directory, name), '{}', { mode: 0o600 });
    await assert.rejects(f.collect()); await rm(join(f.task.directory, name));
  }
  const bytes = await readFile(f.runtimePath);
  await writeFile(f.runtimePath, bytes + '\n'); await assert.rejects(f.collect()); await writeFile(f.runtimePath, bytes);
  await rm(join(f.task.directory, COMPLETE)); await assert.rejects(f.collect(), /retain evidence/);
}));

test('changed report/source during collection, duplicate or wrong backend identity, and observer failures refuse', () => fixture(async f => {
  await assert.rejects(f.collect({ observe: async () => { throw new Error('backend unavailable'); } }));
  for (const mode of ['duplicate', 'id', 'created', 'late-status', 'namespace', 'source', 'report']) {
    let calls = 0;
    const observe = async () => {
      calls++;
      if (mode === 'source' && calls === 2) await writeFile(join(f.task.worktree, 'source.txt'), 'changed during export');
      if (mode === 'report' && calls === 3) await writeFile(join(f.task.directory, 'report.md'), 'late report', { mode: 0o600 });
      return { namespace: mode === 'namespace' ? randomUUID() : f.task.namespace,
        tasks: mode === 'duplicate' ? [f.rows[0], f.rows[0]] : mode === 'id' ? [{ ...f.rows[0], id: 99 }]
          : mode === 'created' ? [{ ...f.rows[0], created: new Date(0).toISOString() }]
          : mode === 'late-status' && calls >= 4 ? [] : f.rows };
    };
    await assert.rejects(f.collect({ observe }));
  }
}));

test('oversized/hardlinked/symlink/nonprivate artifacts refuse rather than truncate or disclose unrelated files', () => fixture(async f => {
  const path = join(f.task.directory, 'report.md');
  await writeFile(path, 'x'.repeat(RESULT_LIMITS.artifact + 1), { mode: 0o600 }); await assert.rejects(f.collect()); await rm(path);
  await symlink(join(f.repo, 'source.txt'), path); await assert.rejects(f.collect()); await rm(path);
  const other = join(f.dir, 'other-report'); await writeFile(other, 'shared report', { mode: 0o600 });
  await link(other, path); await assert.rejects(f.collect()); await rm(path);
  await writeFile(path, 'private', { mode: 0o644 }); await assert.rejects(f.collect());
}));

test('an interrupted materialization retains its files without a completion marker or automatic replay', () => fixture(async f => {
  const result = await f.collect(), wrapper = join(f.dir, 'import-git'), counter = join(f.dir, 'import-counter');
  // Fail the second origin capture, after the mirror's content was written.
  await writeFile(wrapper, `#!${process.execPath}\nconst fs=require('node:fs'),cp=require('node:child_process'),args=process.argv.slice(2);if(args.includes('cat-file')&&args.includes('commit')){const n=fs.existsSync(${JSON.stringify(counter)})?Number(fs.readFileSync(${JSON.stringify(counter)},'utf8'))+1:1;fs.writeFileSync(${JSON.stringify(counter)},String(n));if(n===2)process.exit(77);}const r=cp.spawnSync(${JSON.stringify(f.runtime.git)},args,{input:args.includes('--stdin')||args.some(a=>a.startsWith('--batch'))?fs.readFileSync(0):undefined,env:process.env});process.stdout.write(r.stdout||'');process.exitCode=r.status??1;\n`, { mode: 0o700 });
  const options = { ...f.options, runtime: { ...f.options.runtime, git: wrapper } };
  await assert.rejects(importRemoteResult(result, options));
  const partial = join(f.mirrorRoot, `${f.task.id}-${result.fingerprint}`);
  assert.equal(await readFile(join(partial, 'current', 'source.txt'), 'utf8'), 'working\r\n');
  await assert.rejects(readFile(join(partial, 'review.json')), { code: 'ENOENT' });
  await assert.rejects(importRemoteResult(result, f.options), { code: 'EEXIST' });
}));

test('mirror roots cannot alias source, worktrees, task state or symlinks; partial mirrors are retained and never overwritten', () => fixture(async f => {
  const result = await f.collect(), alias = join(f.dir, 'alias'); await symlink(f.mirrorRoot, alias);
  for (const mirrorRoot of [f.repo, join(f.repo, 'nested'), f.task.repo + '.worktrees', f.runtime.state, alias]) {
    await assert.rejects(importRemoteResult(result, { ...f.options, runtime: f.runtime, mirrorRoot }));
  }
  const unrelated = join(f.dir, 'unrelated-repo'); await mkdir(unrelated, { mode: 0o700 });
  execFileSync(f.runtime.git, ['init', '-q', unrelated]);
  const nestedRoot = join(unrelated, 'mirrors'); await mkdir(nestedRoot, { mode: 0o700 });
  await assert.rejects(importRemoteResult(result, { ...f.options, mirrorRoot: nestedRoot }));
  assert.deepEqual(await readdir(nestedRoot), []);
  await assert.rejects(importRemoteResult(result, { ...f.options, originIdentity: { ...f.options.originIdentity, inode: 0 } }));
  const name = `${f.task.id}-${result.fingerprint}`, partial = join(f.mirrorRoot, name);
  await mkdir(partial, { mode: 0o700 }); await writeFile(join(partial, 'unrelated'), 'retain');
  await assert.rejects(importRemoteResult(result, f.options), { code: 'EEXIST' });
  assert.equal(await readFile(join(partial, 'unrelated'), 'utf8'), 'retain');
  await assert.rejects(readFile(join(partial, 'review.json')), { code: 'ENOENT' });
}));
