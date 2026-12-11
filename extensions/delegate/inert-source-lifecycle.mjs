// Independently selected checked policy and per-task inert-file freezing.
// This never learns permission from a snapshot, discovers skills or executes data.
import { constants } from 'node:fs';
import { open, opendir, lstat, readFile } from 'node:fs/promises';
import { digest } from './core.mjs';
import { inertSourcePolicy } from './inert-source-policy.mjs';
import { assertNoPayloadMounts } from './repository.mjs';
import { validateSourceSnapshot, exportSourceSnapshot, transportGit, sourcePath, SOURCE_LIMITS } from './source-transfer.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = () => { throw new Error('Inert agent source changed or lacks independent policy; retain evidence, no implicit approval or fallback'); };
export function taskSourceOptions(task) {
  if (task.remoteCheck === undefined) return {};
  if (task.environment !== 'implementation-checked' || task.remoteCheck.version !== 1) fail();
  return { sourcePolicy: inertSourcePolicy(task.remoteCheck.sourcePolicy) };
}
function records(validated, files, policy) {
  return files.filter(file => policy.inertAgentFiles.includes(file.path)).map(file => {
    sourcePath(file.path, { sourcePolicy: policy, mode: file.mode });
    const data = validated.blobs.get(file.blob); if (!data) fail();
    return { path: file.path, mode: file.mode, blob: file.blob, sha256: digest(data) };
  });
}
// ORIGINAL dirty baseline, not original HEAD: inherited staged/unstaged/new and
// deleted agent files are legitimate before submission. Remote HEAD + working
// baseline must BOTH retain that exact imported baseline thereafter.
export function assertInertSnapshots(origin, current, options) {
  const policy = inertSourcePolicy(options.sourcePolicy);
  if (!policy.inertAgentFiles.length) return;
  const original = validateSourceSnapshot(origin, options), selected = validateSourceSnapshot(current, options);
  const expected = records(original, original.snapshot.baseline, policy);
  if (!same(expected, records(selected, selected.snapshot.baseline, policy)) || !same(expected, records(selected, selected.snapshot.head.files, policy))) fail();
}
// Inspect the whole private inert tree, not Git's ignored-file view. The SDK
// never gets a writable .agents root, including the all-files-absent case.
async function physicalAgents(task, policy) {
  const root = await open(task.worktree, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const device = (await root.stat()).dev;
    assertNoPayloadMounts(task.worktree, [task.worktree + '/.agents'], await readFile('/proc/self/mountinfo', 'utf8'));
    let visited = 0;
    const walk = async (parent, name, path) => {
      if (++visited > 64) fail();
      const location = `/proc/self/fd/${parent.fd}/${name}`, st = await lstat(location);
      if (st.uid !== process.getuid() || st.dev !== device || st.isSymbolicLink() || st.mode & 0o7000) fail();
      if (st.isDirectory()) {
        if (!policy.inertAgentFiles.some(file => file.startsWith(path + '/')) || (st.mode & 0o7777) !== 0o700) fail();
        const directory = await open(location, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const held = await directory.stat(); if (held.dev !== st.dev || held.ino !== st.ino) fail();
          const iterator = await opendir(`/proc/self/fd/${directory.fd}`);
          for await (const entry of iterator) await walk(directory, entry.name, path + '/' + entry.name);
          const named = await lstat(location); if (named.dev !== st.dev || named.ino !== st.ino) fail();
        } finally { await directory.close(); }
      } else {
        if (!st.isFile() || st.nlink !== 1) fail();
        sourcePath(path, { sourcePolicy: policy, mode: st.mode & 0o111 ? '100755' : '100644' });
      }
    };
    await walk(root, '.agents', '.agents');
  } finally { await root.close(); }
}
// Called with the independently admitted task/immutable base, never a base or
// path learned from a worker result. Only the exact three regular blobs can enter.
export async function assertTaskInertSource(task, runtime, current) {
  task = structuredClone(task); runtime = structuredClone(runtime);
  if (current !== undefined) current = structuredClone(current);
  const options = taskSourceOptions(task), policy = options.sourcePolicy;
  if (!policy?.inertAgentFiles.length) return;
  await physicalAgents(task, policy);
  const selected = validateSourceSnapshot(current ?? await exportSourceSnapshot(task.worktree, runtime, options), options);
  const raw = await transportGit(runtime, task.worktree, ['ls-tree', '-r', '-z', '--full-tree', task.base]);
  const expected = [];
  for (const row of raw.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
    if (!match) fail();
    const [, mode, blob, path] = match;
    if (!policy.inertAgentFiles.includes(path)) continue;
    sourcePath(path, { sourcePolicy: policy, mode });
    const data = await transportGit(runtime, task.worktree, ['cat-file', 'blob', blob], undefined, SOURCE_LIMITS.bytes);
    expected.push({ path, mode, blob, sha256: digest(data) });
  }
  if (!same(expected, records(selected, selected.snapshot.baseline, policy)) || !same(expected, records(selected, selected.snapshot.head.files, policy))) fail();
  await physicalAgents(task, policy);
  if ((await exportSourceSnapshot(task.worktree, runtime, options)).fingerprint !== selected.snapshot.fingerprint) fail();
}
