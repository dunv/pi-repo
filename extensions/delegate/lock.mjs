// A kernel lock serializes task mutations and excludes cleanup while a worker
// or check is running. Locks live outside disposable task directories.
import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { privateDir } from './core.mjs';

function assertTaskId(id) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error('Full task UUID required');
}
export async function withTaskLock(runtime, id, shared, operation) {
  assertTaskId(id);
  return withLock(runtime, id, shared, operation);
}
// FIRST controller creation/preparation/admission wait for ordinary controller
// readers and competing stages, not for remote worker/check execution. Keep the
// existing admission -> task order and early admission release; each caller must
// validate its complete context and pre-claim guard AFTER both waits. Waiting is
// acquisition only: it never re-enters an operation or replays a durable send.
// Executor, cleanup and other controller lock policies remain unchanged.
export async function withControllerRevisionLock(runtime, id, operation) {
  assertTaskId(id);
  return withLock(runtime, '.admission', false,
    (release, admissionUnchanged) => withLock(runtime, id, false, async () => {
      // The global gate may have changed while we waited on the task. Validate
      // BOTH held locks before the caller can claim anything or release the gate.
      await admissionUnchanged();
      return operation(release);
    }, false, true), true, true);
}
// Host admission is serialized before taking its task lock. This is not a
// second scheduler: only the brief queue-admission transaction holds this lock.
export async function withAdmissionLock(runtime, operation) {
  return withLock(runtime, '.admission', false, operation, true);
}
// Separate short host gate for future check claims/dispatch/startup. Actual heavy
// execution must additionally retain its shared host lock and dedicated scope.
// This gate never shares a worker's private shadow state.
export async function withCheckAdmissionLock(runtime, operation) {
  return withLock(structuredClone(runtime), '.check-admission', false, operation, false, true);
}
// The trusted OUTER broker retains this mutex while it claims, dispatches and
// waits for its check scope. Never expose the FD/file to a model/check namespace.
// A broker can die and release it before descendants stop: journal + live-scope
// guards MUST still run before every new claim. This mutex alone is not safety.
export async function withHeavyCheckExecutionLock(runtime, operation) {
  runtime = structuredClone(runtime);
  if (runtime.remoteExecutionProtocol !== 4 || runtime.remoteCheckProtocol !== 1 || runtime.workerSlice !== 'pi-delegates.slice') {
    throw new Error('Remote heavy-check execution lock requires explicit checked runtime');
  }
  return withLock(runtime, '.check-execution', false, operation, false, true);
}
async function withLock(runtime, name, shared, operation, earlyRelease = false, blocking = false) {
  await privateDir(runtime.state);
  const directory = join(runtime.state, '.locks'); await privateDir(directory);
  if (await realpath(directory) !== directory) throw new Error('Canonical task lock directory required');
  const path = join(directory, name), fd = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let released = false;
  const release = async () => { if (!released) { released = true; await fd.close(); } };
  try {
    const st = await fd.stat(), current = await lstat(path);
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.nlink !== 1
      || current.dev !== st.dev || current.ino !== st.ino) throw new Error('Unsafe task lock');
    const code = await new Promise((resolve, reject) => {
      // flock operates on the SAME open file description retained by Node.
      // The lock survives flock's exit and is released by closing fd below.
      const child = spawn(runtime.flock, [...(shared ? ['--shared'] : blocking ? ['--exclusive'] : ['--nonblock', '--exclusive']), '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd.fd] });
      child.once('error', reject); child.once('close', resolve);
    });
    if (code !== 0) throw new Error('Task is busy; no cleanup or concurrent mutation');
    const unchanged = async () => {
      const held = await fd.stat(), named = await lstat(path);
      if (!named.isFile() || named.dev !== st.dev || named.ino !== st.ino || held.dev !== st.dev || held.ino !== st.ino
        || held.uid !== st.uid || held.mode !== st.mode || held.nlink !== 1 || held.size !== st.size
        || named.uid !== held.uid || named.mode !== held.mode || named.nlink !== 1 || named.size !== held.size
        || await realpath(directory) !== directory) throw new Error('Task lock changed while waiting or held; retain evidence, no concurrent mutation');
    };
    // In particular a blocking check gate must not operate on a renamed old
    // inode after another caller begins locking a replacement pathname.
    await unchanged();
    const result = await (earlyRelease ? operation(release, unchanged) : operation());
    if (!released) await unchanged();
    return result;
  } finally { await release(); }
}
