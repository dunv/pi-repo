// Read-only protocol pilot. Mutation operations are deliberately not accepted.
import { validateExecutionHostId } from './execution-host.mjs';
export const HOST_PROTOCOL = 3;
export const HOST_OPERATIONS = ['describe', 'status', 'log', 'inspect-admission', 'inspect-revision-admission', 'admission-log'];
export const MAX_REQUEST_BYTES = 8192;
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isUUID = value => typeof value === 'string' && uuid.test(value);
const phases = ['STASHED', 'QUEUED', 'RUNNING', 'PAUSED', 'LOCKED', 'UNKNOWN', 'ADMISSION_UNKNOWN', 'EXITED', 'KILLED', 'ABSENT'];
const codes = ['INVALID_REQUEST', 'HOST_MISMATCH', 'STALE_ATTEMPT', 'UNAVAILABLE', 'INVALID_RESPONSE'];
export class HostProtocolError extends Error {
  constructor(code) { super(`Delegate host request refused: ${code}. No fallback or automatic replay.`); this.code = code; }
}
export const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
export function keys(value, allowed, required = allowed) {
  return object(value) && Object.keys(value).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(value, k));
}
export function validHost(host) {
  if (!keys(host, ['version', 'id', 'machineIdSha256']) || host.version !== 1 || typeof host.machineIdSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(host.machineIdSha256)) return false;
  try { validateExecutionHostId(host.id); return true; } catch { return false; }
}
export const sameHost = (a, b) => validHost(a) && validHost(b) && a.id === b.id && a.machineIdSha256 === b.machineIdSha256;
const integer = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
export function decodeJSON(text, limit, code) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > limit) throw new HostProtocolError(code);
  try { return JSON.parse(text); } catch { throw new HostProtocolError(code); }
}
export function validateRequest(value) {
  const common = ['protocol', 'requestId', 'operation', 'expectedHost'];
  if (!object(value) || value.protocol !== HOST_PROTOCOL || !isUUID(value.requestId)) throw new HostProtocolError('INVALID_REQUEST');
  if (value.operation === 'describe') {
    if (!keys(value, common, common.slice(0, 3)) || (value.expectedHost !== undefined && !validHost(value.expectedHost))) throw new HostProtocolError('INVALID_REQUEST');
  } else if (value.operation === 'inspect-admission') {
    if (!keys(value, [...common, 'task', 'nonce'], [...common, 'task'])
      || !validHost(value.expectedHost) || !isUUID(value.task)
      || (value.nonce !== undefined && !isUUID(value.nonce))) throw new HostProtocolError('INVALID_REQUEST');
  } else if (value.operation === 'inspect-revision-admission') {
    if (!keys(value, [...common, 'task', 'attempt', 'nonce'], [...common, 'task', 'attempt'])
      || !validHost(value.expectedHost) || !isUUID(value.task) || !isUUID(value.attempt) || value.task === value.attempt
      || (value.nonce !== undefined && !isUUID(value.nonce))) throw new HostProtocolError('INVALID_REQUEST');
  } else if (['status', 'log', 'admission-log'].includes(value.operation)) {
    const fields = [...common, 'task', 'attempt', 'nonce'];
    if (!keys(value, value.operation !== 'status' ? [...fields, 'offset', 'limit'] : fields, fields)
      || !validHost(value.expectedHost) || !isUUID(value.task) || !isUUID(value.nonce)
      || !(value.attempt === null || isUUID(value.attempt))
      || (value.operation !== 'status' && ((value.offset !== undefined && !integer(value.offset))
        || (value.limit !== undefined && (!integer(value.limit, 1) || value.limit > 16384))))) throw new HostProtocolError('INVALID_REQUEST');
  } else throw new HostProtocolError('INVALID_REQUEST');
  return value;
}
export function encodeRequest(value) {
  validateRequest(value);
  const text = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new HostProtocolError('INVALID_REQUEST');
  return text;
}
export function validateStatus(value, request) {
  return keys(value, ['task', 'attempt', 'nonce', 'phase', 'id', 'exitCode'], ['task', 'attempt', 'nonce', 'phase'])
    && value.task === request.task && value.attempt === request.attempt && value.nonce === request.nonce
    && phases.includes(value.phase) && (value.phase === 'ABSENT' ? value.id === undefined : integer(value.id))
    && (value.exitCode === undefined || (value.phase === 'EXITED' && Number.isSafeInteger(value.exitCode)))
    && (value.phase !== 'ABSENT' || (value.id === undefined && value.exitCode === undefined));
}
// Record milestones are durable evidence, not claims about whether a queue
// action happened. In particular a receipt without a marker remains uncertain.
export function validateAdmissionStatus(value, request) {
  const fields = ['task', 'attempt', 'nonce', 'executionHost', 'admission', 'phase', 'id', 'exitCode',
    'recordStage', 'manifestBound', 'submissionBound', 'receiptVerified', 'runtimeMatches', 'accepted', 'recovery'];
  if (!keys(value, fields, fields.filter(k => !['id', 'exitCode'].includes(k)))
    || value.task !== request.task || value.attempt !== null || !isUUID(value.nonce)
    || (request.nonce !== undefined && value.nonce !== request.nonce)
    || !sameHost(value.executionHost, request.expectedHost)
    || !['CONFIRMED', 'UNCERTAIN'].includes(value.admission)
    || !['INTENT_RECORDED', 'RECEIPT_RECORDED', 'ADMISSION_RECORDED'].includes(value.recordStage)
    || !['manifestBound', 'submissionBound', 'receiptVerified', 'runtimeMatches'].every(k => typeof value[k] === 'boolean')
    || value.accepted !== false || value.recovery !== 'INSPECT_ONLY'
    || !phases.includes(value.phase)
    || (['ABSENT', 'ADMISSION_UNKNOWN'].includes(value.phase) ? value.id !== undefined : !integer(value.id))
    || (value.exitCode !== undefined && (value.phase !== 'EXITED' || !Number.isSafeInteger(value.exitCode)))) return false;
  const complete = value.recordStage === 'ADMISSION_RECORDED', receipt = value.recordStage !== 'INTENT_RECORDED';
  return (value.admission === 'CONFIRMED') === complete
    && (!value.submissionBound || value.manifestBound)
    && (!receipt || (value.manifestBound && value.submissionBound))
    && value.receiptVerified === (receipt && value.id !== undefined)
    && (value.phase !== 'ABSENT' || complete)
    && (value.phase !== 'ADMISSION_UNKNOWN' || !complete);
}
// Separate revision projection: immutable initial manifests have no current
// revision nonce/model pointer, and claim-only evidence has no runtime binding.
export function validateRevisionAdmissionStatus(value, request) {
  const fields = ['task', 'attempt', 'nonce', 'executionHost', 'admission', 'phase', 'id', 'exitCode',
    'recordStage', 'submissionBound', 'receiptVerified', 'runtimeMatches', 'accepted', 'recovery'];
  if (!keys(value, fields, fields.filter(k => !['id', 'exitCode'].includes(k)))
    || value.task !== request.task || !isUUID(value.attempt) || value.attempt !== request.attempt || !isUUID(value.nonce)
    || (request.nonce !== undefined && value.nonce !== request.nonce) || !sameHost(value.executionHost, request.expectedHost)
    || !['CONFIRMED', 'UNCERTAIN'].includes(value.admission)
    || !['CLAIM_RECORDED', 'INTENT_RECORDED', 'RECEIPT_RECORDED', 'ADMISSION_RECORDED'].includes(value.recordStage)
    || typeof value.submissionBound !== 'boolean' || typeof value.receiptVerified !== 'boolean'
    || value.accepted !== false || value.recovery !== 'INSPECT_ONLY' || !phases.includes(value.phase)
    || (['ABSENT', 'ADMISSION_UNKNOWN'].includes(value.phase) ? value.id !== undefined : !integer(value.id))
    || (value.exitCode !== undefined && (value.phase !== 'EXITED' || !Number.isSafeInteger(value.exitCode)))) return false;
  const claimOnly = value.recordStage === 'CLAIM_RECORDED', complete = value.recordStage === 'ADMISSION_RECORDED';
  const receipt = ['RECEIPT_RECORDED', 'ADMISSION_RECORDED'].includes(value.recordStage);
  return (value.admission === 'CONFIRMED') === complete
    && (claimOnly ? value.runtimeMatches === null && !value.submissionBound && value.phase === 'ADMISSION_UNKNOWN' : typeof value.runtimeMatches === 'boolean')
    && (!receipt || value.submissionBound) && value.receiptVerified === (receipt && value.id !== undefined)
    && (value.phase !== 'ABSENT' || complete) && (value.phase !== 'ADMISSION_UNKNOWN' || !complete);
}
export function validateLogSlice(log, request) {
  return keys(log, ['start', 'end', 'size', 'text', 'omittedBefore', 'omittedAfter'], ['start', 'end', 'size', 'text'])
    && integer(log.start) && integer(log.end) && integer(log.size) && log.end >= log.start
    && (log.end <= log.size || (log.start > log.size && log.end === log.start && log.text === ''))
    && log.end - log.start <= (request.limit ?? 4096)
    && (request.offset === undefined || log.start === request.offset)
    && typeof log.text === 'string' && Buffer.byteLength(log.text) <= 3 * (log.end - log.start)
    && (log.omittedBefore === undefined || log.omittedBefore === true)
    && (log.omittedAfter === undefined || log.omittedAfter === true)
    && (log.omittedBefore === true) === (log.start > 0)
    && (log.omittedAfter === true) === (log.end < log.size);
}
function validEnvironment(e, version) {
  if (!keys(e, ['id', 'capabilities', 'verificationProfiles', 'isolation', 'routes'])
    || !['source-review', 'implementation', 'implementation-checked'].includes(e.id)
    || !keys(e.capabilities, ['source', 'checks'])
    || e.capabilities.source !== (e.id === 'source-review' ? 'read-only' : 'writable-worktree')
    || e.capabilities.checks !== (e.id === 'implementation-checked')
    || !Array.isArray(e.verificationProfiles) || e.verificationProfiles.length > 64
    || new Set(e.verificationProfiles).size !== e.verificationProfiles.length
    || !e.verificationProfiles.every(p => typeof p === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(p))
    || (e.capabilities.checks ? !e.verificationProfiles.length : e.verificationProfiles.length > 0)
    || !keys(e.isolation, ['filesystem', 'network', 'credentials'])) return false;
  const isolation = version === 1
    ? { filesystem: 'tool-boundary', network: 'host', credentials: 'host-home' }
    : { filesystem: 'operator-allowlist', network: 'worker-host/check-none', credentials: 'access-lease-or-none' };
  if (Object.entries(isolation).some(([k, v]) => e.isolation[k] !== v)) return false;
  if (version === 1) return e.routes === null;
  return keys(e.routes, ['pi', 'claude']) && Object.entries(e.routes).every(([backend, routes]) => Array.isArray(routes)
    && routes.length <= 64 && new Set(routes).size === routes.length
    && routes.every(route => typeof route === 'string' && route.length <= 256 && !/[\x00-\x20]/.test(route)
      && (backend === 'pi' ? /^[a-z0-9-]+\/.+$/i.test(route) : /^claude-[a-z0-9][a-z0-9.-]*$/.test(route))))
    && e.routes.pi.length + e.routes.claude.length > 0;
}
function validDescription(value) {
  return keys(value, ['sourceRevision', 'toolVersions', 'environmentProtocol', 'environments', 'workerSlice', 'operations', 'remoteExecution', 'readinessVerified'])
    && typeof value.sourceRevision === 'string' && /^[a-f0-9]{40}$/.test(value.sourceRevision)
    && keys(value.toolVersions, ['pi', 'claude', 'pueue'])
    && Object.values(value.toolVersions).every(v => typeof v === 'string' && /^[a-zA-Z0-9.+_-]{1,64}$/.test(v))
    && value.toolVersions.pueue === '4.0.4'
    && [1, 2].includes(value.environmentProtocol) && Array.isArray(value.environments) && value.environments.length === 3
    && new Set(value.environments.map(e => e?.id)).size === 3
    && value.environments.every(e => validEnvironment(e, value.environmentProtocol))
    && (value.workerSlice === null || (typeof value.workerSlice === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*\.slice$/.test(value.workerSlice)))
    && JSON.stringify(value.operations) === JSON.stringify(HOST_OPERATIONS)
    && value.remoteExecution === false && value.readinessVerified === false;
}
export function validateResponse(value, request) {
  const fields = ['protocol', 'requestId', 'operation', 'host', 'ok'];
  if (!object(value) || value.protocol !== HOST_PROTOCOL || value.requestId !== request.requestId
    || value.operation !== request.operation || typeof value.ok !== 'boolean') throw new HostProtocolError('INVALID_RESPONSE');
  if (!value.ok) {
    if (!keys(value, [...fields, 'error']) || !keys(value.error, ['code']) || !codes.includes(value.error.code)
      || !(value.host === null || validHost(value.host))) throw new HostProtocolError('INVALID_RESPONSE');
    throw new HostProtocolError(value.error.code);
  }
  if (!keys(value, [...fields, 'result']) || !validHost(value.host)) throw new HostProtocolError('INVALID_RESPONSE');
  if (request.expectedHost && !sameHost(value.host, request.expectedHost)) throw new HostProtocolError('HOST_MISMATCH');
  let valid = false;
  if (request.operation === 'describe') valid = validDescription(value.result);
  else if (request.operation === 'status') valid = validateStatus(value.result, request);
  else if (request.operation === 'inspect-admission') valid = validateAdmissionStatus(value.result, request);
  else if (request.operation === 'inspect-revision-admission') valid = validateRevisionAdmissionStatus(value.result, request);
  else if (request.operation === 'log') {
    const result = value.result;
    valid = keys(result, ['status', 'log']) && validateStatus(result.status, request) && result.status.phase !== 'ABSENT'
      && validateLogSlice(result.log, request);
  } else if (request.operation === 'admission-log') {
    const result = value.result, statusValidator = request.attempt === null ? validateAdmissionStatus : validateRevisionAdmissionStatus;
    valid = keys(result, ['status', 'log']) && statusValidator(result.status, request) && result.status.receiptVerified
      && validateLogSlice(result.log, request);
  }
  if (!valid) throw new HostProtocolError('INVALID_RESPONSE');
  return value;
}
