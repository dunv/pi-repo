// Opted-in REAL local namespace + actual trusted FIRST admission guard. Public
// synthetic executable only: no model, daemon, provider/auth or systemd mutation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewFixture } from './remote-review-fixture.mjs';
import { executable } from './source-transfer-fixture.mjs';
import { digest } from '../core.mjs';
import { scopeName } from '../containment.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { submitRemoteReview, reviseRemoteReview, reviewRemoteReview, cleanupRemoteReview } from '../remote-review.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
async function publicStoreFile(root, name, contents, mode = 0o600) {
  const path = join(root, name); await writeFile(path, contents, { mode });
  return execFileSync('nix-store', ['--add', path], { encoding: 'utf8' }).trim();
}
async function prepareRuntime(f) {
  const root = join(f.dir, 'public-namespace-fixtures'); await mkdir(root, { mode: 0o700 });
  const code = join(root, 'public-worker-source'); await mkdir(code);
  for (const [from, to, suffix] of [[source, 'delegate', '.mjs'], [join(source, '..', 'pueue'), 'pueue', '.ts']]) {
    const destination = join(code, 'extensions', to); await mkdir(destination, { recursive: true });
    for (const name of await readdir(from)) if (name.endsWith(suffix)) await writeFile(join(destination, name), await readFile(join(from, name)));
  }
  const sourceRoot = execFileSync('nix-store', ['--add', code], { encoding: 'utf8' }).trim();
  const python = await realpath(executable('python3'));
  const fakePi = '#!' + python + '\n' + `
import json, os, pathlib, subprocess, sys
runtime=json.loads(pathlib.Path(os.environ['PI_DELEGATE_RUNTIME']).read_text())
directory=pathlib.Path(runtime['state'])/os.environ['PI_DELEGATE_TASK']
attempt=os.environ['PI_DELEGATE_ATTEMPT']
current=directory/'revisions'/attempt
checks={}
checks['privateHome']=os.environ['HOME']=='/home/sandbox'
checks['noInheritedSecret']='PI_FIRST_FIXTURE_SECRET' not in os.environ
checks['noForeignTask']=not (pathlib.Path(runtime['state'])/${JSON.stringify(f.task.id)}).exists()
task=json.loads((directory/'task.json').read_text())
checks['noOriginalGit']=not (pathlib.Path(task['repo'])/'.git/config').exists()
checks['noHostSSH']=not pathlib.Path('/home/daniel/.ssh').exists()
checks['noDaemonSocket']=not pathlib.Path('/nix/var/nix/daemon-socket/socket').exists()
locks=pathlib.Path(runtime['state'])/'.locks'
files=[p for p in locks.rglob('*') if p.is_file()]
checks['exactEvidenceCount']=len(files)==8
checks['ownCandidate']=(locks/('revisions-'+task['id'])/(attempt+'.json')).is_file()
checks['ownAdmission']=(locks/('revision-admission-'+attempt+'.json')).is_file()
for p in files:
 try: p.write_bytes(b'FORBIDDEN'); checks['roEvidence:'+p.name]=False
 except OSError: checks['roEvidence:'+p.name]=True
for root,names in [(directory,['task.json','brief.md','worker-launch.json','report.md']),
                   (current,['attempt.json','brief.md','worker-policy.md','worker-launch.json','started.json','containment.json',
                             'revision-preparation-intent.json','revision-preparation-complete.json','submission.json','admission-intent.json','admission-receipt.json'])]:
 for name in names:
  try: (root/name).write_text('FORBIDDEN'); checks['roControl:'+str(root/name)]=False
  except OSError: checks['roControl:'+str(root/name)]=True
try:
 pathlib.Path('probe-write.bin').write_bytes(bytes([255,0,42]))
 checks['sourceCapabilityMatches']=task['environment']=='implementation' and pathlib.Path('probe-write.bin').read_bytes()==bytes([255,0,42])
 pathlib.Path('probe-write.bin').unlink()
except OSError: checks['sourceCapabilityMatches']=task['environment']=='source-review'
for root in [directory,current]:
 try: (root/'forged-admission-marker.json').write_text('FORBIDDEN'); checks['absentControlProtected:'+str(root)]=False
 except OSError: checks['absentControlProtected:'+str(root)]=True
(current/'sessions'/'public-session-fixture').write_text('public probe')
checks['currentSessionsWritable']=(current/'sessions'/'public-session-fixture').is_file()
(directory/'build-output'/'reused').write_text('public probe')
checks['buildOutputWritable']=(directory/'build-output'/'reused').is_file()
checks['privateGitWorks']=subprocess.run([runtime['git'],'status','--porcelain'],capture_output=True,text=True,check=True).returncode==0
pathlib.Path(sys.argv[1]).write_text(json.dumps(checks))
sys.exit(0 if all(checks.values()) else 1)
`;
  const pi = await publicStoreFile(root, 'public-no-model-pi', fakePi, 0o700);
  const models = await publicStoreFile(root, 'public-models.json', JSON.stringify({ providers: { 'evo-x2': {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'local-no-auth', models: [{ id: 'qwen3.8:27b' }] } } }));
  const tools = { git: await realpath(executable('git')), node: process.execPath, pi };
  const entrypoint = process.env.PATH.split(':').map(path => join(path, 'false')).find(existsSync);
  assert.ok(entrypoint, 'Existing immutable fixture tool required; no bootstrap');
  const settings = { entrypoint: await realpath(entrypoint), bwrap: await realpath(executable('bwrap')), ...tools,
    sourceRoot, localPiModels: models, caFile: await publicStoreFile(root, 'public-ca.pem', '') };
  const text = JSON.stringify({ version: 1, operator: 'nixos-remote-first-revision-v3', settings });
  const policy = { path: await publicStoreFile(root, 'public-policy.json', text), sha256: digest(text) };
  Object.assign(f.runtime, tools);
  for (const entry of Object.values(f.runtime.environments)) Object.assign(entry, { policy, launcher: settings.entrypoint,
    routes: { pi: ['evo-x2/qwen3.8:27b'], claude: [] } });
  f.runtimePath = await publicStoreFile(root, 'public-runtime.json', JSON.stringify(f.runtime));
}
async function scopeEvidence(task, attempt) {
  const scope = scopeName(task.id, attempt), bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const directory = attempt ? join(task.directory, 'revisions', attempt) : task.directory;
  await writeFile(join(directory, 'started.json'), '{}', { mode: 0o600 });
  await writeFile(join(directory, 'containment.json'), JSON.stringify({ version: 1, task: task.id, attempt: attempt ?? null, scope,
    cgroup: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/pi-delegates.slice/${scope}`,
    bootId, inode: 99, device: 27, recordedAt: new Date().toISOString() }), { mode: 0o600 });
}

for (const environment of ['source-review', 'implementation']) test(`real FIRST ${environment} namespace: current attempt/output writable; original records and claims isolated`,
  { skip: process.env.PI_TEST_REMOTE_REVIEW_NAMESPACE !== '1' && 'Set PI_TEST_REMOTE_REVIEW_NAMESPACE=1 for model-free namespace probe' }, () => reviewFixture(async f => {
    f.input.model = 'evo-x2/qwen3.8:27b'; f.input.thinking = 'medium';
    if (environment === 'source-review') await writeFile(join(f.repo, 'initial.bin'), 'inherited source baseline');
    const first = await submitRemoteReview({ ...f.input, environment }, f.owner, f.options);
    const task = await loadWorkspace(f.runtime, first.task.slice('remote-review:'.length));
    if (environment === 'implementation') await writeFile(join(task.worktree, 'initial.bin'), 'inherited initial worker change');
    await f.finish(first.task); await scopeEvidence(task);
    for (const name of ['worker-policy.md', 'worker-launch.json']) await writeFile(join(task.directory, name), '{}', { mode: 0o600 });
    const initial = await reviewRemoteReview(first.task, f.options);
    const next = await reviseRemoteReview({ task: first.task, expectedNonce: first.nonce, expectedFingerprint: initial.resultFingerprint,
      brief: 'Synthetic FIRST namespace probe only', model: f.input.model, thinking: f.input.thinking }, f.options);
    const directory = join(task.directory, 'revisions', next.attempt), probe = join(directory, 'worker-output', 'namespace-probe.json');
    await scopeEvidence(task, next.attempt);
    await writeFile(join(directory, 'worker-policy.md'), 'public fixture policy', { mode: 0o600 });
    await writeFile(join(directory, 'worker-launch.json'), JSON.stringify({ task: task.id, attempt: next.attempt, backend: 'pi',
      model: f.input.model, thinking: f.input.thinking, command: f.runtime.pi, args: [probe] }), { mode: 0o600 });
    execFileSync('python3', ['-B', join(source, 'remote-review-sandbox.py'), '2', 'worker', f.runtimePath, task.id, next.attempt, '-', f.runtime.pi, probe],
      { cwd: task.worktree, env: { ...process.env, PI_FIRST_FIXTURE_SECRET: 'public-sentinel-only' }, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    const result = JSON.parse(await readFile(probe)); assert.ok(Object.values(result).every(Boolean), JSON.stringify(result));
    // These synthetic scopes never existed; collectors query actual absence.
    // The only executed child was the public fake Pi, not a model/systemd scope.
    await f.finish(next.task, 'EXITED', next.attempt);
    const current = await reviewRemoteReview(next.task, f.options); assert.equal(current.attempt, next.attempt);
    const removed = await cleanupRemoteReview(next.task, { disposition: 'discarded', summary: 'Reviewed model-free namespace probe and both results.' }, f.options);
    assert.equal(removed.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(removed.localRemoved.length, 2);
  }, { protocol: 3, prepareRuntime }));
