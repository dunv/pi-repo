// Operator-invoked one-request stdin/stdout runner. No tools are registered and
// no service is started by importing this module. The pilot is read-only.
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { Backend, configuration, sliceLog } from '../pueue/backend.ts';
import { runtimeFrom, privateJSON, attemptDirectory } from './core.mjs';
import { environments } from './environments.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { loadWorkspace } from './workspace.mjs';
import { withTaskLock } from './lock.mjs';
import { admissionRecords } from './admission-records.mjs';
import { inspectAdmission } from './admission.mjs';
import { inspectRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { readAdmissionLog } from './admission-log.mjs';
import { HOST_PROTOCOL, HOST_OPERATIONS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, HostProtocolError, decodeJSON, validateRequest,
  validateResponse, sameHost, keys } from './host-protocol.mjs';

export async function loadHostContext(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new HostProtocolError('UNAVAILABLE');
  // Operator config is a private file, not a request-selected path.
  // A Nix wrapper may install a private copy; no credentials belong in it.
  const cfg = await privateJSON(path);
  if (!keys(cfg, ['protocol', 'runtime', 'pueue', 'sourceRevision', 'toolVersions']) || cfg.protocol !== HOST_PROTOCOL
    || typeof cfg.runtime !== 'string' || !isAbsolute(cfg.runtime)
    || !keys(cfg.pueue, ['binary', 'config', 'data', 'namespace', 'home', 'path'])) throw new HostProtocolError('UNAVAILABLE');
  const b = cfg.pueue;
  const config = configuration({ HOME: b.home, PI_PUEUE_BINARY: b.binary, PI_PUEUE_CONFIG: b.config,
    PI_PUEUE_DATA: b.data, PI_PUEUE_NAMESPACE: b.namespace, PI_PUEUE_PATH: b.path });
  if (!config) throw new HostProtocolError('UNAVAILABLE');
  const runtime = await runtimeFrom(cfg.runtime);
  if (runtime.disposableProtocol !== 1 || runtime.containmentProtocol !== 1 || runtime.home !== config.home) throw new HostProtocolError('UNAVAILABLE');
  return { runtime, runtimePath: cfg.runtime, backend: new Backend(config), sourceRevision: cfg.sourceRevision, toolVersions: cfg.toolVersions };
}
function projectedStatus(task, row) {
  return { task: task.id, attempt: task.attempt ?? null, nonce: task.nonce, phase: row?.phase ?? 'ABSENT',
    ...(row ? { id: row.id } : {}), ...(row?.exitCode === undefined ? {} : { exitCode: row.exitCode }) };
}
async function findJob(context, task) {
  await context.backend.check();
  const rows = await context.backend.tasks(task.id);
  const matches = rows.filter(row => row.label === `pi:${task.namespace}:${task.nonce}`);
  if (matches.length > 1) throw new HostProtocolError('UNAVAILABLE');
  return matches[0];
}
export async function dispatchHostRequest(request, context) {
  validateRequest(request);
  const { runtime, backend } = context, host = await currentExecutionHost(runtime);
  if (request.expectedHost && !sameHost(request.expectedHost, host)) throw new HostProtocolError('HOST_MISMATCH');
  let result;
  if (request.operation === 'describe') {
    const entries = environments(runtime);
    if (!entries) throw new HostProtocolError('UNAVAILABLE');
    result = { sourceRevision: context.sourceRevision, toolVersions: context.toolVersions,
      environmentProtocol: runtime.environmentProtocol,
      environments: entries.map(e => ({ id: e.id, capabilities: e.capabilities, verificationProfiles: e.verificationProfiles,
        isolation: e.isolation, routes: e.routes ?? null })),
      workerSlice: runtime.workerSlice ?? null, operations: HOST_OPERATIONS, remoteExecution: false, readinessVerified: false };
  } else if (request.operation === 'inspect-admission') {
    try {
      result = await inspectAdmission(context.runtimePath, { task: request.task, expectedHost: request.expectedHost,
        ...(request.nonce === undefined ? {} : { nonce: request.nonce }) }, { backend });
    } catch (error) {
      throw new HostProtocolError(error.code === 'HOST_MISMATCH' ? 'HOST_MISMATCH' : 'UNAVAILABLE');
    }
  } else if (request.operation === 'inspect-revision-admission') {
    try {
      result = await inspectRemoteRevisionAdmission(context.runtimePath, { task: request.task, attempt: request.attempt, expectedHost: request.expectedHost,
        ...(request.nonce === undefined ? {} : { nonce: request.nonce }) }, { backend });
    } catch (error) {
      throw new HostProtocolError(error.code === 'HOST_MISMATCH' ? 'HOST_MISMATCH' : 'UNAVAILABLE');
    }
  } else if (request.operation === 'admission-log') {
    result = await readAdmissionLog(context.runtimePath, { task: request.task, attempt: request.attempt, nonce: request.nonce,
      expectedHost: request.expectedHost, ...(request.offset === undefined ? {} : { offset: request.offset }),
      ...(request.limit === undefined ? {} : { limit: request.limit }) }, { backend });
  } else {
    result = await withTaskLock(runtime, request.task, true, async () => {
      const task = await loadWorkspace(runtime, request.task);
      // No fabricated affinity for legacy local manifests, and never interpret
      // remote path/cgroup evidence here or return other users' backend rows.
      if (!sameHost(task.executionHost, host)) throw new HostProtocolError('HOST_MISMATCH');
      // Ordinary status/log have no admission-uncertainty payload. Use the
      // dedicated inspector; never project an unfinished transaction as ABSENT.
      if (task.remoteAdmission !== undefined || await admissionRecords(task)) throw new HostProtocolError('UNAVAILABLE');
      if (task.namespace !== backend.config.namespace || task.nonce !== request.nonce || (task.attempt ?? null) !== request.attempt) {
        throw new HostProtocolError('STALE_ATTEMPT');
      }
      const submission = await privateJSON(join(attemptDirectory(task, task.attempt), 'submission.json'));
      if (submission.nonce !== request.nonce) throw new HostProtocolError('STALE_ATTEMPT');
      const row = await findJob(context, task);
      if (request.operation === 'status') return projectedStatus(task, row);
      if (!row) throw new HostProtocolError('UNAVAILABLE');
      const { path: _path, ...log } = await sliceLog(backend.logPath(row.id), request.offset, request.limit ?? 4096);
      // Detect numeric-ID replacement during the read. Logs are still untrusted;
      // no content or SSH/backend exit establishes publication/worker success.
      const after = await findJob(context, task);
      if (!after || after.id !== row.id || after.created !== row.created) throw new HostProtocolError('UNAVAILABLE');
      return { status: projectedStatus(task, after), log };
    });
  }
  const response = { protocol: HOST_PROTOCOL, requestId: request.requestId, operation: request.operation, host, ok: true, result };
  validateResponse(response, request);
  return response;
}
export async function handleHostInput(text, getContext) {
  let request;
  try {
    request = validateRequest(decodeJSON(text, MAX_REQUEST_BYTES, 'INVALID_REQUEST'));
    const response = await dispatchHostRequest(request, await getContext());
    const output = JSON.stringify(response) + '\n';
    if (Buffer.byteLength(output) > MAX_RESPONSE_BYTES) throw new HostProtocolError('UNAVAILABLE');
    return output;
  } catch (error) {
    // Do not serialize exception messages, process argv, raw backend diagnostics
    // or stderr; even malformed input receives only a bounded fixed error code.
    return JSON.stringify({ protocol: HOST_PROTOCOL, requestId: request?.requestId ?? null, operation: request?.operation ?? null,
      host: null, ok: false, error: { code: error instanceof HostProtocolError ? error.code : 'UNAVAILABLE' } }) + '\n';
  }
}
export async function readRequest(stream) {
  const chunks = []; let size = 0;
  for await (const chunk of stream) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_REQUEST_BYTES) throw new HostProtocolError('INVALID_REQUEST');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function main() {
  let output;
  try {
    if (process.argv.length !== 3) throw new HostProtocolError('INVALID_REQUEST');
    output = await handleHostInput(await readRequest(process.stdin), () => loadHostContext(process.argv[2]));
  } catch {
    output = JSON.stringify({ protocol: HOST_PROTOCOL, requestId: null, operation: null, host: null, ok: false, error: { code: 'INVALID_REQUEST' } }) + '\n';
  }
  process.stdout.write(output);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => { process.exitCode = 1; });
