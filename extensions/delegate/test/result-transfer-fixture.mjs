// Real temporary Git/preparation/admission; fake backend and no live worker.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { sourceFixture, executable } from './source-transfer-fixture.mjs';
import { environmentFixture } from './environment-fixture.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { currentExecutionHost } from '../execution-host.mjs';
import { loadWorkspace } from '../workspace.mjs';
import { digest, snapshot } from '../core.mjs';
import { exportRemoteResult, resultOriginIdentity } from '../result-transfer.mjs';

export async function resultFixture(fn, { revisionPreparation = false, revisionAdmission = false, fakeScope = false, checkedExecution = false, checkedLauncher, checkedSystemd, checkedChecks, checkedSourcePolicy, prepareSource } = {}) {
  return sourceFixture(async f => {
    const home = join(f.dir, 'remote'); await mkdir(home, { mode: 0o700 });
    const state = join(home, 'state'), sourceRoot = join(home, 'sources');
    const checkLauncher = typeof checkedLauncher === 'function' ? checkedLauncher(home) : checkedLauncher ?? '/fixture/check-launcher';
    await mkdir(state, { mode: 0o700 }); await mkdir(sourceRoot, { mode: 0o700 });
    const policyPath = join(home, 'policy.json'), policyText = JSON.stringify({ version: 1,
      operator: checkedExecution ? 'nixos-remote-checked-v4' : 'fixture', settings: checkedExecution ? {
        entrypoint: '/fixture/worker', checkEntrypoint: checkLauncher, node: process.execPath, git: f.runtime.git, pi: '/fixture/pi',
        sourceRoot: '/fixture/source', bwrap: '/fixture/bwrap', localPiModels: '/fixture/models', caFile: '/fixture/ca',
        checkLoader: '/fixture/loader', checkMounts: [],
      } : {} });
    await writeFile(policyPath, policyText, { mode: 0o600 });
    const runtime = { git: f.runtime.git, flock: executable('flock'), node: process.execPath, pi: '/fixture/pi', claude: '/fixture/claude',
      ssh: '/fixture/ssh', home, state, launcher: '/fixture/launcher', path: process.env.PATH,
      disposableProtocol: 1, containmentProtocol: 1, revisionProtocol: 1,
      systemdRun: typeof checkedSystemd === 'function' ? checkedSystemd(home) : checkedSystemd ?? '/fixture/systemd-run', executionHostId: 'fixture-remote',
      remoteAdmissionProtocol: 1, remotePreparationProtocol: 1, remoteSourceRoot: sourceRoot, workerSlice: 'pi-delegates.slice',
      profiles: { fixture: { command: '/fixture/check', args: ['{targets}'], prepared: { path: '/fixture/prepared.json', sha256: 'f'.repeat(64) } } } };
    if (fakeScope) {
      runtime.systemdRun = join(home, 'fake-systemd-run.mjs');
      await writeFile(runtime.systemdRun, `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(home, 'scope-argv.json'))}, JSON.stringify(process.argv.slice(2)), { mode: 0o600 });\nprocess.exit(23);\n`, { mode: 0o700 });
    }
    if (revisionPreparation) runtime.remoteRevisionPreparationProtocol = 1;
    if (revisionAdmission) runtime.remoteRevisionAdmissionProtocol = 1;
    Object.assign(runtime, environmentFixture(runtime, '/fixture/worker')); runtime.environmentProtocol = 2;
    for (const e of Object.values(runtime.environments)) Object.assign(e, { policy: { path: policyPath, sha256: digest(policyText) },
      checkLauncher: e.capabilities.checks ? checkLauncher : null,
      isolation: { filesystem: 'operator-allowlist', network: 'worker-host/check-none', credentials: 'access-lease-or-none' },
      routes: { pi: ['fixture/model'], claude: ['claude-sonnet-4-6'] } });
    const runtimePath = join(home, 'runtime.json'); await writeFile(runtimePath, JSON.stringify(runtime), { mode: 0o600 });
    const namespace = randomUUID(), id = randomUUID(), host = await currentExecutionHost(runtime);
    const checkOrigin = { id: 'fixture', controllerPath: f.repo }, sourcePolicy = checkedSourcePolicy ?? { version: 1, inertAgentFiles: [] };
    const checkedPlan = checkedChecks ?? [{ kind: 'test', targets: ['//fixture:test'] }];
    if (checkedExecution) {
      Object.assign(runtime, { remoteExecutionProtocol: 4, remoteCheckProtocol: 1,
        environmentPurposes: ['source-review', 'implementation', 'implementation-checked'] });
      const templatePath = join(home, 'approved-remote-template.json'), template = JSON.stringify({ version: 2, kind: 'remote-prepared-check-template',
        repository: checkOrigin, executionHost: host, policySha256: digest(policyText), sourceInputs: [{ path: 'nested/file', sha256: digest('nested\n') }],
        checks: checkedPlan, sourcePolicy, operator: { type: 'bazel-vendor-v1',
          environment: { path: '/fixture/approved-environment', sha256: 'a'.repeat(64) }, vendor: { path: '/fixture/approved-vendor', sha256: 'b'.repeat(64) },
          executable: { path: '/fixture/approved-bazel', sha256: 'c'.repeat(64) } } });
      await writeFile(templatePath, template, { mode: 0o600 });
      runtime.profiles.fixture.prepared = { path: templatePath, sha256: digest(template) };
      await writeFile(runtimePath, JSON.stringify(runtime), { mode: 0o600 });
    }
    await prepareRemoteSource(runtimePath, { task: id, nonce: randomUUID(), expectedHost: host, source: f.source,
      plan: { environment: checkedExecution ? 'implementation-checked' : 'implementation', backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Fixture only',
        checks: checkedExecution ? checkedPlan : [], ...(checkedExecution ? { profile: 'fixture', repository: checkOrigin, sourcePolicy } : {}) }, owner: { session: randomUUID() } }, { namespace });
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
    const options = { binding, origin: f.source, repo: f.repo, originIdentity: await resultOriginIdentity(f.repo, f.runtime), runtime: { ...f.runtime, flock: runtime.flock }, mirrorRoot };
    const remoteGit = (...args) => execFileSync(runtime.git, ['-C', task.worktree, '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', ...args], { encoding: 'utf8' });
    await fn({ ...f, runtime, runtimePath, task, rows, observe, request, binding, options, mirrorRoot, remoteGit,
      collect: (config = {}) => exportRemoteResult(runtimePath, request, { observe, ...config }) });
  }, { sourcePolicy: checkedSourcePolicy, prepareSource });
}
