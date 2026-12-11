// Trusted OUTER attempt-local bridge. A socket request selects ONLY an index;
// runtime, task, attempt, nonce and executor are fixed by the host, never wire data.
import { createServer } from 'node:net';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdtemp, lstat, realpath, chmod, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { keys, isUUID } from './host-protocol.mjs';
import { runtimeFrom } from './core.mjs';
import { loadWorkspace } from './workspace.mjs';
import { validateRemoteCheckedTask } from './remote-check-approval.mjs';
import { assertAdmissionLaunch } from './admission-records.mjs';
import { runRemoteCheck } from './check-runner.mjs';
import { saveCheckBrokerView } from './check-broker-view.mjs';

import { CHECK_REQUEST_LIMIT, CHECK_REPLY_LIMIT } from './check-wire.mjs';
const refusal = 'Remote check refused/incomplete; retain evidence, no retry/fallback';
const privateDirectory = async path => {
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || st.mode & 0o077
    || await realpath(path) !== path) throw new Error('Private canonical broker directory required');
  return st;
};
// Low-level host primitive, like runRemoteCheck: callers supply trusted code,
// NOT serialized selectors. Exported for model-free real Unix-socket tests.
export async function openCheckBroker({ base, task, attempt, count, execute }) {
  if (!isUUID(task) || !(attempt === null || isUUID(attempt) && attempt !== task)
    || !Number.isInteger(count) || count < 1 || count > 8 || typeof execute !== 'function') throw new Error(refusal);
  await privateDirectory(base);
  // Short, private, per-attempt path; never task-controlled deep source paths.
  if (Buffer.byteLength(join(base, 'pcb-XXXXXX', 's')) > 103) throw new Error('Broker socket path too long');
  const directory = await mkdtemp(join(base, 'pcb-')), identity = await privateDirectory(directory);
  const path = join(directory, 's'), capability = randomBytes(32).toString('hex');
  const sockets = new Set(), operations = new Set(), selected = new Set();
  let closing = false, closePromise;
  const server = createServer({ allowHalfOpen: true }, socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on('error', () => {}); // disconnect is not cancellation or replay authority
    socket.once('close', () => sockets.delete(socket));
    let data = Buffer.alloc(0), dispatched = false;
    socket.on('data', chunk => {
      if (dispatched || data.length + chunk.length > CHECK_REQUEST_LIMIT) { socket.destroy(); return; }
      data = Buffer.concat([data, chunk]);
    });
    socket.once('end', () => {
      if (socket.destroyed) return;
      let index, nonce;
      const reply = value => {
        const bytes = JSON.stringify(value) + '\n';
        if (Buffer.byteLength(bytes) > CHECK_REPLY_LIMIT) socket.destroy();
        else if (!socket.destroyed) socket.end(bytes);
      };
      try {
        const request = JSON.parse(data.toString('utf8'));
        if (closing || !keys(request, ['version', 'capability', 'index']) || request.version !== 1
          || typeof request.capability !== 'string' || !/^[a-f0-9]{64}$/.test(request.capability)
          || !timingSafeEqual(Buffer.from(capability), Buffer.from(request.capability))
          || !Number.isInteger(request.index) || request.index < 0 || request.index >= count || selected.has(request.index)) throw new Error(refusal);
        index = request.index;
        // Synchronous reservation BEFORE any await, including the heavy mutex.
        // Failure, disconnect or an unclaimed journal slot never restores it.
        selected.add(index); dispatched = true;
        nonce = randomUUID();
        if (nonce === task || nonce === attempt) throw new Error(refusal);
      } catch { reply({ version: 1, error: refusal }); return; }
      const operation = Promise.resolve().then(() => execute({ task, attempt, index, nonce })).then(result => {
        if (!result || !['COMPLETE', 'STALE', 'INCOMPLETE'].includes(result.state) || typeof result.passed !== 'boolean'
          || result.passed && (result.state !== 'COMPLETE' || result.code !== 0 || result.signal !== null)
          || result.replayAllowed !== false || result.binding?.task !== task || result.binding?.attempt !== attempt
          || result.binding?.index !== index || result.binding?.nonce !== nonce) throw new Error(refusal);
        reply({ version: 1, index, nonce, state: result.state, passed: result.passed,
          code: result.code ?? null, signal: result.signal ?? null, replayAllowed: false });
      }).catch(() => reply({ version: 1, error: refusal }));
      operations.add(operation);
      void operation.finally(() => operations.delete(operation));
    });
  });
  server.maxConnections = 16;
  // Keep the listener error handled after startup too; never turn a transport
  // failure into another listener/executor attempt.
  let listenerError;
  server.on('error', error => { listenerError = error; closing = true; });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.removeListener('error', reject); resolve(); });
    });
    await chmod(path, 0o600);
  } catch (error) {
    await new Promise(resolve => server.close(() => resolve()));
    await rmdir(directory); throw error;
  }
  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      const stopped = new Promise(resolve => server.close(() => resolve()));
      // Stop partial/new requests, but do not kill queued/dispatched checks.
      // All their trusted promises survive SDK/client exit and are drained.
      for (const socket of sockets) socket.pause();
      await Promise.all([...operations]);
      for (const socket of sockets) socket.destroy();
      await stopped;
      const current = await privateDirectory(directory);
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error('Broker directory changed; retain evidence');
      // net.Server unlinks ONLY its own socket. Nonrecursive rmdir refuses any
      // unexpected entries; never sweep task state or follow a replaced path.
      await rmdir(directory);
      if (listenerError) throw new Error('Broker listener failed; retain check evidence, no retry');
    })();
    return closePromise;
  }
  return { environment: { PI_DELEGATE_CHECK_SOCKET: path, PI_DELEGATE_CHECK_CAPABILITY: capability }, close };
}

export async function startRemoteCheckBroker(runtimePath, taskId, attempt) {
  const runtime = await runtimeFrom(runtimePath), task = await loadWorkspace(runtime, taskId);
  await validateRemoteCheckedTask(runtimePath, runtime, task);
  const selected = await assertAdmissionLaunch(task, runtimePath, runtime, attempt);
  if (attempt !== undefined && (!selected || !isUUID(selected.nonce))) throw new Error('Checked FIRST admission unavailable; no fallback');
  const broker = await openCheckBroker({ base: `/run/user/${process.getuid()}`, task: taskId, attempt: attempt ?? null, count: task.checks.length,
    execute: input => runRemoteCheck(runtimePath, input) });
  try { await saveCheckBrokerView(task, runtimePath, broker.environment, { attempt: attempt ?? null, workerNonce: selected?.nonce ?? task.nonce }); }
  catch (error) { await broker.close(); throw error; }
  return broker;
}
