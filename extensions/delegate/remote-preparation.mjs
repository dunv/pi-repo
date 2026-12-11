// Internal opt-in source preparation. Not exposed over SSH or model tools.
import { constants } from 'node:fs';
import { open, mkdir, lstat, realpath, readFile, writeFile, symlink, readdir } from 'node:fs/promises';
import { join, dirname, isAbsolute } from 'node:path';
import { runtimeFrom, digest, validateInput, workerBackend, initiatorLabel, save, verificationProfile } from './core.mjs';
import { selectEnvironment } from './environments.mjs';
import { validatePolicy, sealedJSON } from './prepared.mjs';
import { matchRemotePreparedTemplate, validateRemotePreparedTemplate } from './remote-check-prepared.mjs';
import { inertSourcePolicy } from './inert-source-policy.mjs';
import { repositoryIdentity } from './repository.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { loadWorkspace } from './workspace.mjs';
import { keys, isUUID, sameHost } from './host-protocol.mjs';
import { validRemoteOwner } from './owner.mjs';
import { withAdmissionLock, withTaskLock } from './lock.mjs';
import { reserveAdmissionNonce, assertNonceReservation, syncTask } from './admission-records.mjs';
import { validateSourceSnapshot, verifySourceBaseline, sourceTrees, transportGit, gitObjectId } from './source-transfer.mjs';
import { PREP_INTENT, PREP_COMPLETE, preparationClaimName, preparationHash, preparationTaskHash,
  preparationRecord, preparationClaim, preparationIntent, assertPreparationReady } from './preparation-records.mjs';

export class PreparationError extends Error {
  constructor(code) { super(`Remote source preparation: ${code}. Inspect retained evidence; no automatic replay, repair or fallback.`); this.code = code; }
}
const now = () => new Date().toISOString();
const inside = (path, root) => path === root || path.startsWith(root + '/');
async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function canonicalPrivate(path) {
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || st.mode & 0o077 || await realpath(path) !== path) {
    throw new Error('Canonical private preparation root required');
  }
}
async function syncDirectory(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}
async function newDirectory(path) { await mkdir(path, { mode: 0o700 }); await syncDirectory(dirname(path)); }
function inputPlan(input, namespace, runtime) {
  const checked = runtime.remoteExecutionProtocol === 4 && runtime.remoteCheckProtocol === 1 && input.plan?.environment === 'implementation-checked';
  if (!keys(input, ['task', 'nonce', 'expectedHost', 'source', 'plan', 'owner']) || !isUUID(input.task) || !isUUID(input.nonce) || !isUUID(namespace)
    || !keys(input.plan, ['environment', 'backend', 'model', 'thinking', 'brief', 'checks', ...(checked ? ['profile', 'repository', 'sourcePolicy'] : [])])
    || !checked && !['source-review', 'implementation'].includes(input.plan.environment)
    || !Array.isArray(input.plan.checks) || (checked ? !input.plan.checks.length : input.plan.checks.length)
    || typeof input.plan.brief !== 'string' || !validRemoteOwner(input.owner)) {
    throw new PreparationError('INVALID_INPUT');
  }
  const plan = structuredClone(input.plan), owner = { ...input.owner };
  if (checked) plan.sourcePolicy = inertSourcePolicy(plan.sourcePolicy);
  validateInput({ ...plan, repo: '/source', namespace });
  return { plan, owner, task: input.task, nonce: input.nonce };
}
async function writeObject(runtime, repo, type, data, expected = gitObjectId(type, data)) {
  const actual = (await transportGit(runtime, repo, ['hash-object', '-w', '-t', type, '--stdin'], data)).toString('ascii').trim();
  if (actual !== expected) throw new Error('Imported Git object identity differs');
  return actual;
}
// All entries were validated before claiming. No archive extraction and no Git
// checkout: only literal bytes/modes, under held no-follow directory descriptors.
async function materialize(rootPath, files, blobs) {
  const root = await open(rootPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const file of files) {
      const parts = file.path.split('/'), handles = []; let parent = root;
      try {
        for (const part of parts.slice(0, -1)) {
          const path = `/proc/self/fd/${parent.fd}/${part}`;
          try { await mkdir(path, { mode: 0o700 }); await parent.sync(); }
          catch (error) { if (error.code !== 'EEXIST') throw error; }
          parent = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(parent);
          const st = await parent.stat();
          if (st.uid !== process.getuid() || st.mode & 0o077) throw new Error('Private imported source directory required');
        }
        const path = `/proc/self/fd/${parent.fd}/${parts.at(-1)}`;
        if (file.mode === '120000') await symlink(blobs.get(file.blob).toString('utf8'), path);
        else {
          const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, file.mode === '100755' ? 0o700 : 0o600);
          try { await fd.writeFile(blobs.get(file.blob)); await fd.sync(); } finally { await fd.close(); }
        }
        await parent.sync();
      } finally { for (const fd of handles.reverse()) await fd.close(); }
    }
    await root.sync();
  } finally { await root.close(); }
}
async function importRepository(runtime, repo, source, sourceOptions) {
  await newDirectory(repo);
  await transportGit(runtime, repo, ['init', '--quiet', '--template=', '--initial-branch=source', '.']);
  await transportGit(runtime, repo, ['config', '--local', 'core.hooksPath', '/dev/null']);
  await transportGit(runtime, repo, ['config', '--local', 'core.autocrlf', 'false']);
  await transportGit(runtime, repo, ['config', '--local', 'core.filemode', 'true']);
  // Highest-precedence attributes disable built-in conversions as well as all
  // named clean/smudge filters. .gitattributes itself remains exact source data.
  await mkdir(join(repo, '.git', 'info'), { recursive: true, mode: 0o700 });
  await writeFile(join(repo, '.git', 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n', { flag: 'wx', mode: 0o600 });
  // Only the original HEAD commit/tree/blobs, not its ancestors, were transferred.
  await writeFile(join(repo, '.git', 'shallow'), source.snapshot.head.oid + '\n', { flag: 'wx', mode: 0o600 });
  for (const [id, bytes] of source.blobs) await writeObject(runtime, repo, 'blob', bytes, id);
  for (const files of [source.snapshot.head.files, source.snapshot.baseline]) {
    for (const [id, bytes] of sourceTrees(files, sourceOptions).objects) await writeObject(runtime, repo, 'tree', bytes, id);
  }
  await writeObject(runtime, repo, 'commit', source.commit, source.snapshot.head.oid);
  let base = source.snapshot.head.oid;
  if (source.baselineTree !== source.snapshot.head.tree) {
    base = await writeObject(runtime, repo, 'commit', Buffer.from(`tree ${source.baselineTree}\nparent ${source.snapshot.head.oid}\nauthor Pi delegate <delegate@localhost> 0 +0000\ncommitter Pi delegate <delegate@localhost> 0 +0000\n\nPi remote delegate source snapshot\n`));
  }
  await transportGit(runtime, repo, ['update-ref', 'refs/heads/source', source.snapshot.head.oid]);
  await transportGit(runtime, repo, ['read-tree', source.snapshot.head.oid]);
  await materialize(repo, source.snapshot.head.files, source.blobs);
  return base;
}
// Sync the entire new private repository/worktree metadata before publishing the
// preparation marker. No shared directories, mounts or symlink targets are walked.
async function syncTree(path) {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const root = await fd.stat();
    for (const name of await readdir(`/proc/self/fd/${fd.fd}`)) {
      const child = `/proc/self/fd/${fd.fd}/${name}`, st = await lstat(child);
      if (st.dev !== root.dev || st.uid !== process.getuid()) throw new Error('Foreign preparation payload');
      if (st.isDirectory() && !st.isSymbolicLink()) await syncTree(child);
      else if (st.isFile()) {
        const file = await open(child, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try { const opened = await file.stat(); if (opened.ino !== st.ino || opened.dev !== st.dev || opened.nlink !== 1) throw new Error('Preparation payload changed'); await file.sync(); }
        finally { await file.close(); }
      } else if (!st.isSymbolicLink()) throw new Error('Unsupported preparation payload');
    }
    await fd.sync();
  } finally { await fd.close(); }
}
export async function prepareRemoteSource(runtimePath, input, { namespace, guard = () => {} } = {}) {
  try {
    input = structuredClone(input);
    const runtime = await runtimeFrom(runtimePath), bytes = await readFile(runtimePath), host = await currentExecutionHost(runtime);
    const bound = inputPlan(input, namespace, runtime);
    const sourceOptions = bound.plan.environment === 'implementation-checked' ? { sourcePolicy: bound.plan.sourcePolicy } : {};
    const source = validateSourceSnapshot(input.source, sourceOptions);
    if (!sameHost(input.expectedHost, host)) throw new PreparationError('HOST_MISMATCH');
    if (runtime.remotePreparationProtocol !== 1 || runtime.remoteAdmissionProtocol !== 1 || runtime.environmentProtocol !== 2
      || runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1 || !runtime.workerSlice
      || !isAbsolute(runtime.remoteSourceRoot ?? '') || runtime.remoteSourceRoot === runtime.home
      || inside(runtime.remoteSourceRoot, runtime.state) || inside(runtime.state, runtime.remoteSourceRoot)
      || JSON.stringify(runtime) !== JSON.stringify(JSON.parse(bytes))) throw new PreparationError('UNAVAILABLE');
    await canonicalPrivate(runtime.remoteSourceRoot);
    await canonicalPrivate(runtime.state);
    const backend = workerBackend(bound.plan, runtime), execution = selectEnvironment(bound.plan, runtime);
    const policy = await validatePolicy(execution), checked = execution.capabilities.checks;
    const verification = checked ? verificationProfile(runtime.profiles[bound.plan.profile]) : undefined;
    let approval;
    if (checked) {
      if (policy.operator !== 'nixos-remote-checked-v4') throw new PreparationError('UNAVAILABLE');
      approval = matchRemotePreparedTemplate(await sealedJSON(verification.prepared), { executionHost: host, policySha256: execution.policy.sha256,
        repository: bound.plan.repository, checks: bound.plan.checks, sourcePolicy: bound.plan.sourcePolicy });
      const files = new Map(source.snapshot.baseline.map(file => [file.path, file]));
      for (const input of approval.sourceInputs) {
        const file = files.get(input.path);
        if (!file || !['100644', '100755'].includes(file.mode) || digest(source.blobs.get(file.blob)) !== input.sha256) throw new PreparationError('UNAPPROVED_SOURCE');
      }
    }
    const label = initiatorLabel(bound.owner), repo = join(runtime.remoteSourceRoot, bound.task), worktrees = repo + '.worktrees';
    const directory = join(runtime.state, bound.task), worktree = join(worktrees, `delegate-${label}-${bound.task}`);
    const requestHash = preparationHash({ task: bound.task, nonce: bound.nonce, host, namespace, source: source.snapshot.fingerprint,
      plan: bound.plan, owner: bound.owner, runtime: { path: runtimePath, sha256: digest(bytes) } });
    return await withAdmissionLock(runtime, release => withTaskLock(runtime, bound.task, false, async () => {
      if (await exists(join(runtime.state, '.locks', preparationClaimName(bound.task)))) throw new PreparationError('ALREADY_CLAIMED');
      if (await exists(directory) || await exists(repo) || await exists(worktrees)) throw new PreparationError('UNAVAILABLE');
      if (digest(await readFile(runtimePath)) !== digest(bytes)) throw new PreparationError('UNAVAILABLE');
      // Persist root/lock-directory entries too, not just records within them.
      await syncDirectory(runtime.state); await syncDirectory(dirname(runtime.state));
      await syncDirectory(runtime.remoteSourceRoot); await syncDirectory(dirname(runtime.remoteSourceRoot));
      guard(); // Only before a permanent claim. Disconnect never resumes/replays.
      const claim = { version: 1, task: bound.task, nonce: bound.nonce, host, requestHash, recordedAt: now() };
      try {
        await preparationRecord(join(runtime.state, '.locks'), preparationClaimName(bound.task), claim);
        await reserveAdmissionNonce(runtime, bound.nonce);
        await newDirectory(directory);
        const intent = { version: 1, task: bound.task, nonce: bound.nonce, claimHash: preparationHash(claim),
          runtime: { path: runtimePath, sha256: digest(bytes) }, sourceFingerprint: source.snapshot.fingerprint,
          head: source.snapshot.head.oid, tree: source.baselineTree, recordedAt: now() };
        await preparationRecord(directory, PREP_INTENT, intent);
        await release(); // Task lock stays exclusive through import and marker.
        const base = await importRepository(runtime, repo, source, sourceOptions), repository = await repositoryIdentity(repo, runtime);
        const task = { version: 2, id: bound.task, owner: bound.owner, executionHost: host, namespace, repository, initiatorLabel: label,
          repo, base, sourceHead: source.snapshot.head.oid, sourceFingerprint: source.snapshot.fingerprint, sourceTree: source.baselineTree,
          branch: `delegate/${bound.task}`, worktree, directory, backend, route: null, model: bound.plan.model, thinking: bound.plan.thinking,
          environment: execution.id, execution,
          ...(checked ? { profile: bound.plan.profile, verification,
            remoteCheck: { version: 1, repository: approval.repository, sourcePolicy: approval.sourcePolicy } } : {}),
          checks: checked ? bound.plan.checks : [], remotePreparation: 1 };
        await save(join(directory, 'task.json'), task); await syncTask(task);
        await writeFile(join(directory, 'brief.md'), bound.plan.brief, { flag: 'wx', mode: 0o600 });
        await newDirectory(worktrees);
        await transportGit(runtime, repo, ['worktree', 'add', '--quiet', '--no-checkout', '-b', task.branch, worktree, base]);
        await transportGit(runtime, worktree, ['read-tree', base]);
        await materialize(worktree, source.snapshot.baseline, source.blobs);
        // Read back all raw bytes/modes under the same export bounds. Do not
        // bypass the public validator's incomplete-preparation fence.
        // An empty inert directory is structural private state, not a Git source
        // entry. Create it before sealing so the checked namespace can bind it RO
        // even when ALL approved files are absent (no writable missing marker).
        if (bound.plan.sourcePolicy?.inertAgentFiles.length) {
          try { await mkdir(join(worktree, '.agents'), { mode: 0o700 }); }
          catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        await verifySourceBaseline(worktree, runtime, source, base, sourceOptions);
        if (checked) await validateRemotePreparedTemplate(verification.prepared, { executionHost: host, policySha256: execution.policy.sha256,
          repository: task.remoteCheck.repository, checks: task.checks, sourcePolicy: task.remoteCheck.sourcePolicy, source: worktree });
        if ((await transportGit(runtime, worktree, ['symbolic-ref', '--short', 'HEAD'])).toString('utf8').trim() !== task.branch
          || (await transportGit(runtime, worktree, ['status', '--porcelain', '--untracked-files=all'])).length) throw new Error('Imported source changed');
        if (digest(await readFile(runtimePath)) !== intent.runtime.sha256) throw new Error('Runtime changed during preparation');
        await syncTree(repo); await syncTree(worktrees); await syncTree(directory);
        await preparationRecord(directory, PREP_COMPLETE, { version: 1, task: task.id, nonce: bound.nonce,
          intentHash: preparationHash(intent), taskHash: preparationTaskHash(task), recordedAt: now() });
        await assertPreparationReady(task, runtime, runtimePath);
        return { task: task.id, nonce: bound.nonce, executionHost: host, preparation: 'PREPARED',
          sourceFingerprint: task.sourceFingerprint, base, accepted: false, admissionRequired: true };
      } catch { throw new PreparationError('PREPARATION_UNKNOWN'); }
    }));
  } catch (error) { throw error instanceof PreparationError ? error : new PreparationError('UNAVAILABLE'); }
}
export async function inspectPreparation(runtimePath, input) {
  if (!keys(input, ['task', 'expectedHost', 'nonce'], ['task', 'expectedHost']) || !isUUID(input.task)
    || (input.nonce !== undefined && !isUUID(input.nonce))) throw new PreparationError('INVALID_INPUT');
  try {
    const runtime = await runtimeFrom(runtimePath), host = await currentExecutionHost(runtime);
    if (!sameHost(input.expectedHost, host)) throw new PreparationError('HOST_MISMATCH');
    return await withTaskLock(runtime, input.task, true, async () => {
      const claim = await preparationClaim(runtime, input.task);
      if (!sameHost(claim.host, host) || (input.nonce !== undefined && input.nonce !== claim.nonce)) throw new PreparationError('UNAVAILABLE');
      let nonceReserved = false;
      try { await assertNonceReservation(runtime, claim.nonce); nonceReserved = true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const directory = join(runtime.state, input.task);
      if (await exists(directory)) await canonicalPrivate(directory);
      let stage = 'CLAIM_RECORDED', intent = null, task = null;
      if (await exists(join(directory, PREP_INTENT))) { intent = await preparationIntent(directory, claim); stage = 'INTENT_RECORDED'; }
      if (await exists(join(directory, PREP_COMPLETE))) {
        task = await loadWorkspace(runtime, input.task);
        if (task.remotePreparation !== 1) throw new PreparationError('UNAVAILABLE');
        await assertPreparationReady(task, runtime);
        if (!nonceReserved) throw new PreparationError('UNAVAILABLE');
        stage = 'PREPARATION_RECORDED';
      }
      return { task: input.task, nonce: claim.nonce, executionHost: host, recordStage: stage,
        preparation: task ? 'PREPARED' : 'UNCERTAIN', nonceReserved,
        runtimeMatches: intent ? intent.runtime.path === runtimePath && intent.runtime.sha256 === digest(await readFile(runtimePath)) : null,
        ...(task ? { sourceFingerprint: task.sourceFingerprint, base: task.base } : {}), accepted: false, recovery: 'INSPECT_ONLY' };
    });
  } catch (error) { throw error instanceof PreparationError ? error : new PreparationError('UNAVAILABLE'); }
}
