// UI-independent workspace listing and collection for delegate_review.
// No session, epoch, or tool-context dependencies; all callers own those.
import { constants } from 'node:fs';
import { readdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { withTaskLock } from './lock.mjs';
import { loadWorkspace, assertWorkspaceIdle } from './workspace.mjs';
import { snapshot, sourceSnapshot, attemptDirectory, git, tail, privateJSON } from './core.mjs';

export async function listWorkspaces(runtime) {
  const rows = [];
  const names = await readdir(runtime.state).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const id of names.filter(name => /^[a-f0-9-]{36}$/.test(name))) {
    const task = await privateJSON(join(runtime.state, id, 'task.json')).catch(() => null);
    if (task?.version === 2) rows.push({ task: id, environment: task.execution ?? null, attempt: task.attempt, nonce: task.nonce, model: task.model, thinking: task.thinking, executionHost: task.executionHost ?? null, worktree: task.worktree, artifacts: task.directory });
  }
  return rows;
}

async function writePatch(path, text) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.nlink !== 1) throw new Error('Unsafe tracked diff artifact');
    // Validate the held descriptor BEFORE truncating; never follow a link into
    // source, shared caches or unrelated user files while regenerating a patch.
    await file.truncate(0); await file.writeFile(text);
  } finally { await file.close(); }
}

export async function collectWorkspace(runtime, id, { observe, guard = () => {}, onCollected = async (_data) => {} }) {
  return withTaskLock(runtime, id, false, async () => {
    const task = await loadWorkspace(runtime, id);
    await assertWorkspaceIdle(task, runtime, observe);
    guard();
    const fingerprint = await snapshot(task, runtime);
    const directory = attemptDirectory(task, task.attempt);
    const trackedPatch = join(directory, 'tracked.diff');
    await writePatch(trackedPatch, await git(runtime, task.worktree, ['diff', '--binary', '--no-ext-diff', '--no-textconv', task.base]));
    const untracked = (await git(runtime, task.worktree, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    const checks = [];
    for (const name of await readdir(directory)) {
      if (/^check-\d+-[a-f0-9-]+\.json$/.test(name)) {
        const record = await privateJSON(join(directory, name));
        checks.push({ ...record, current: record.after === fingerprint });
      }
    }
    const worker = await privateJSON(join(directory, 'result.json')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    let report, sourceState;
    try { report = await tail(join(directory, 'report.md')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { sourceState = { unchanged: await sourceSnapshot(task.repo, runtime) === task.sourceFingerprint }; }
    catch { sourceState = { unchanged: null, error: 'Source state unavailable' }; }
    const current = await observe(task.id);
    const status = current.tasks.find(row => row.label === `pi:${task.namespace}:${task.nonce}`);
    guard();
    const data = {
      task: task.id, attempt: task.attempt, executionHost: task.executionHost ?? null,
      environment: task.execution ?? null, route: task.route, backend: task.backend ?? 'pi',
      status: { nonce: task.nonce, phase: status?.phase ?? 'ABSENT', id: status?.id, exitCode: status?.exitCode },
      worker, fingerprint, trackedPatch, untracked, checks, report, sourceState,
      baseline: { base: task.base, sourceHead: task.sourceHead, sourceFingerprint: task.sourceFingerprint },
      worktree: task.worktree, reviewRequired: true, reviewer: 'main-agent', accepted: false,
      cleanup: { tool: 'delegate_cleanup', task: task.id, instruction: 'After review and applying/discarding the result, keep needed data in the main session and remove this disposable workspace. No archive will be made.' },
      missingChecks: task.checks.map((_, i) => i).filter(i => !checks.some(c => c.index === i && c.passed && c.current)),
    };
    // Preserve the old tool's lock through any caller handoff (e.g. opening the
    // diff panel). The shared API itself has no UI/session dependency.
    await onCollected(data);
    guard();
    return data;
  });
}
