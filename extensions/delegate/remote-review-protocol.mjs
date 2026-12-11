// Separate INITIAL payload protocols: 1 read-only, 2 explicit no-check execution.
// Read-only host protocol 3 is unchanged.
import { isAbsolute, normalize } from 'node:path';
import { digest } from './core.mjs';
import { SOURCE_LIMITS } from './source-transfer.mjs';
import { RESULT_LIMITS } from './result-transfer.mjs';
import { checkedCatalog, validateCheckedPlan } from './remote-checked-contract.mjs';
import { CHECKED_RESULT_LIMITS } from './checked-result.mjs';
import { keys, validHost, sameHost, isUUID } from './host-protocol.mjs';
export const REMOTE_REVIEW_PROTOCOL = 1;
// Explicitly provisioned INITIAL no-check execution. Protocol 1 remains RO;
// there is no negotiation downgrade or mutation replay between versions.
export const REMOTE_EXECUTION_PROTOCOL = 2;
export const REMOTE_REVISION_PROTOCOL = 3;
export const REMOTE_CHECKED_PROTOCOL = 4;
const supportedProtocol = value => [REMOTE_REVIEW_PROTOCOL, REMOTE_EXECUTION_PROTOCOL, REMOTE_REVISION_PROTOCOL, REMOTE_CHECKED_PROTOCOL].includes(value);
export const REVIEW_OPERATIONS = ['describe', 'prepare', 'admit', 'preparation-status', 'status', 'log', 'collect', 'inspect-cleanup', 'remote-cleanup'];
export const REVISION_OPERATIONS = [...REVIEW_OPERATIONS, 'revision-prepare', 'revision-admit', 'revision-preparation-status',
  'revision-status', 'revision-log', 'revision-collect', 'revision-inspect-cleanup', 'revision-remote-cleanup'];
export const CHECKED_OPERATIONS = [...REVISION_OPERATIONS, 'check-status', 'check-log'];
export const operationsFor = protocol => protocol === REMOTE_CHECKED_PROTOCOL ? CHECKED_OPERATIONS : protocol === REMOTE_REVISION_PROTOCOL ? REVISION_OPERATIONS : REVIEW_OPERATIONS;
export const REVIEW_LIMITS = Object.freeze({ control: 1024 * 1024, request: SOURCE_LIMITS.envelope + 1024 * 1024 + 8192, response: RESULT_LIMITS.envelope + 8192 });
export const CHECKED_WIRE_LIMITS = Object.freeze({ control: 1024 * 1024, result: CHECKED_RESULT_LIMITS.envelope,
  request: 2 * CHECKED_RESULT_LIMITS.envelope + 1024 * 1024 });
export function requestLimit(operation, protocol = REMOTE_REVIEW_PROTOCOL) {
  if (protocol !== REMOTE_CHECKED_PROTOCOL) return operation === 'prepare' ? REVIEW_LIMITS.request : operation === 'revision-prepare' ? REVIEW_LIMITS.control : 8192;
  if (operation === 'prepare') return SOURCE_LIMITS.envelope + CHECKED_WIRE_LIMITS.control;
  if (operation === 'revision-prepare' || operation === 'inspect-cleanup' || operation === 'remote-cleanup') return CHECKED_WIRE_LIMITS.result + CHECKED_WIRE_LIMITS.control;
  if (operation === 'revision-inspect-cleanup' || operation === 'revision-remote-cleanup') return CHECKED_WIRE_LIMITS.request;
  return CHECKED_WIRE_LIMITS.control;
}
const envelope = v => v && typeof v === 'object' && !Array.isArray(v) && hash(v.fingerprint)
  && Buffer.byteLength(JSON.stringify(v)) <= CHECKED_RESULT_LIMITS.envelope;
export const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export const absolute = value => typeof value === 'string' && isAbsolute(value) && normalize(value) === value && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);
const inside = (a, b) => a === b || a.startsWith(b + '/');
export class RemoteReviewError extends Error {
  constructor(code = 'UNAVAILABLE') { super(`Remote source-review: ${code}; retain evidence, no replay or local fallback.`); this.code = code; }
}
export function contract(value) {
  if (!keys(value, ['protocol', 'sourceRevision', 'runtimeSha256', 'policySha256', 'sourceRoot', 'stateRoot', 'workerSlice', ...(value?.protocol === REMOTE_CHECKED_PROTOCOL ? ['checked'] : [])])
    || !supportedProtocol(value.protocol) || !oid(value.sourceRevision) || !hash(value.runtimeSha256) || !hash(value.policySha256)
    || !absolute(value.sourceRoot) || !absolute(value.stateRoot) || value.sourceRoot === '/' || value.stateRoot === '/'
    || inside(value.sourceRoot, value.stateRoot) || inside(value.stateRoot, value.sourceRoot) || value.workerSlice !== 'pi-delegates.slice') throw new RemoteReviewError('INVALID_CONFIG');
  return { protocol: value.protocol, sourceRevision: value.sourceRevision, runtimeSha256: value.runtimeSha256, policySha256: value.policySha256,
    sourceRoot: value.sourceRoot, stateRoot: value.stateRoot, workerSlice: value.workerSlice,
    ...(value.protocol === REMOTE_CHECKED_PROTOCOL ? { checked: checkedCatalog(value.checked, value.policySha256) } : {}) };
}
export function validateReviewRequest(value) {
  if (!keys(value, ['protocol', 'requestId', 'operation', 'expectedHost', 'contract', 'requestHash', 'payload'])
    || !supportedProtocol(value.protocol) || value.protocol !== value.contract?.protocol || !isUUID(value.requestId) || !operationsFor(value.protocol).includes(value.operation)
    || !validHost(value.expectedHost) || !hash(value.requestHash) || value.requestHash !== digest(JSON.stringify(value.payload))) throw new RemoteReviewError('INVALID_REQUEST');
  contract(value.contract);
  const p = value.payload, op = value.operation, checked = value.protocol === REMOTE_CHECKED_PROTOCOL;
  if (op === 'describe') { if (!keys(p, [])) throw new RemoteReviewError('INVALID_REQUEST'); }
  else {
    if (!p || !isUUID(p.task) || !sameHost(p.expectedHost, value.expectedHost)) throw new RemoteReviewError('INVALID_REQUEST');
    let good = false;
    if (op === 'prepare') good = keys(p, ['task', 'nonce', 'expectedHost', 'source', 'plan', 'owner']) && isUUID(p.nonce)
      && (checked ? !!validateCheckedPlan(p.plan, value.contract) : keys(p.plan, ['environment', 'backend', 'model', 'thinking', 'brief', 'checks'])
      && (p.plan.environment === 'source-review' || value.protocol >= REMOTE_EXECUTION_PROTOCOL && p.plan.environment === 'implementation')
      && Array.isArray(p.plan.checks) && p.plan.checks.length === 0);
    if (op === 'admit') good = keys(p, ['task', 'attempt', 'nonce', 'expectedHost', 'expectedFingerprint']) && p.attempt === null && isUUID(p.nonce) && hash(p.expectedFingerprint);
    if (op === 'collect') good = keys(p, ['task', 'expectedHost', 'expectedNonce']) && isUUID(p.expectedNonce);
    if (op === 'status' || op === 'preparation-status') good = keys(p, ['task', 'expectedHost', 'nonce']) && isUUID(p.nonce);
    if (op === 'log') good = keys(p, ['task', 'expectedHost', 'nonce', 'attempt', 'offset', 'limit'], ['task', 'expectedHost', 'nonce', 'attempt'])
      && p.attempt === null && isUUID(p.nonce) && (p.offset === undefined || Number.isSafeInteger(p.offset) && p.offset >= 0)
      && (p.limit === undefined || Number.isSafeInteger(p.limit) && p.limit > 0 && p.limit <= 16384);
    if (op === 'inspect-cleanup' || op === 'remote-cleanup') good = keys(p, ['task', 'expectedHost', 'expectedNonce', 'expectedFingerprint', ...(op === 'remote-cleanup' ? ['disposition', 'summary'] : []), ...(checked ? ['result'] : [])])
      && isUUID(p.expectedNonce) && hash(p.expectedFingerprint) && (!checked || envelope(p.result) && p.result.fingerprint === p.expectedFingerprint) && (op !== 'remote-cleanup' || ['used', 'discarded'].includes(p.disposition)
        && typeof p.summary === 'string' && p.summary.trim() && p.summary.length <= 2000);
    if ([REMOTE_REVISION_PROTOCOL, REMOTE_CHECKED_PROTOCOL].includes(value.protocol) && op.startsWith('revision-')) {
      const attempt = isUUID(p.attempt) && p.attempt !== p.task;
      if (op === 'revision-prepare') good = keys(p, ['task', 'attempt', 'nonce', 'expectedHost', 'expectedNonce', 'expectedFingerprint', 'plan', ...(checked ? ['previous'] : [])])
        && attempt && isUUID(p.nonce) && isUUID(p.expectedNonce) && hash(p.expectedFingerprint)
        && keys(p.plan, ['backend', 'model', 'thinking', 'brief']) && (!checked || envelope(p.previous) && p.previous.fingerprint === p.expectedFingerprint);
      if (op === 'revision-admit') good = keys(p, ['task', 'attempt', 'nonce', 'expectedHost', 'expectedPreparationNonce', 'expectedFingerprint'])
        && attempt && isUUID(p.nonce) && isUUID(p.expectedPreparationNonce) && hash(p.expectedFingerprint);
      if (op === 'revision-preparation-status' || op === 'revision-status') good = keys(p, ['task', 'attempt', 'expectedHost', 'nonce']) && attempt && isUUID(p.nonce);
      if (op === 'revision-log') good = keys(p, ['task', 'expectedHost', 'nonce', 'attempt', 'offset', 'limit'], ['task', 'expectedHost', 'nonce', 'attempt'])
        && attempt && isUUID(p.nonce) && (p.offset === undefined || Number.isSafeInteger(p.offset) && p.offset >= 0)
        && (p.limit === undefined || Number.isSafeInteger(p.limit) && p.limit > 0 && p.limit <= 16384);
      if (op === 'revision-collect') good = keys(p, ['task', 'attempt', 'expectedHost', 'expectedNonce']) && attempt && isUUID(p.expectedNonce);
      if (op === 'revision-inspect-cleanup' || op === 'revision-remote-cleanup') good = keys(p, ['task', 'attempt', 'expectedHost', 'expectedNonce', 'expectedFingerprint',
        ...(op === 'revision-remote-cleanup' ? ['disposition', 'summary'] : []), ...(checked ? ['result', 'previous'] : [])]) && attempt && isUUID(p.expectedNonce) && hash(p.expectedFingerprint)
        && (!checked || envelope(p.result) && envelope(p.previous) && p.result.fingerprint === p.expectedFingerprint)
        && (op !== 'revision-remote-cleanup' || ['used', 'discarded'].includes(p.disposition) && typeof p.summary === 'string' && p.summary.trim() && p.summary.length <= 2000);
    }
    if (checked && ['check-status', 'check-log'].includes(op)) good = keys(p, ['task', 'expectedHost', 'nonce', 'attempt', ...(op === 'check-log' ? ['index', 'offset', 'limit'] : [])],
      ['task', 'expectedHost', 'nonce', 'attempt', ...(op === 'check-log' ? ['index'] : [])]) && isUUID(p.nonce)
      && (p.attempt === null || isUUID(p.attempt) && p.attempt !== p.task)
      && (op !== 'check-log' || Number.isInteger(p.index) && p.index >= 0 && p.index <= 7
        && (p.offset === undefined || Number.isSafeInteger(p.offset) && p.offset >= 0)
        && (p.limit === undefined || Number.isSafeInteger(p.limit) && p.limit > 0 && p.limit <= 16384));
    if (!good) throw new RemoteReviewError('INVALID_REQUEST');
  }
  const limit = requestLimit(op, value.protocol);
  if (Buffer.byteLength(JSON.stringify(value)) > limit) throw new RemoteReviewError('INVALID_REQUEST');
  return value;
}
export function responseLimit(operation, protocol = REMOTE_REVIEW_PROTOCOL) {
  return ['collect', 'revision-collect'].includes(operation) ? protocol === REMOTE_CHECKED_PROTOCOL
    ? CHECKED_WIRE_LIMITS.result + CHECKED_WIRE_LIMITS.control : REVIEW_LIMITS.response : REVIEW_LIMITS.control;
}
export function validateReviewResponse(value, request) {
  if (!keys(value, ['protocol', 'requestId', 'operation', 'host', 'contract', 'requestHash', 'ok', 'result']) || value.ok !== true
    || value.protocol !== request.protocol || value.requestId !== request.requestId || value.operation !== request.operation
    || !sameHost(value.host, request.expectedHost) || JSON.stringify(value.contract) !== JSON.stringify(request.contract) || value.requestHash !== request.requestHash
    || !value.result || typeof value.result !== 'object' || Array.isArray(value.result)
    || Buffer.byteLength(JSON.stringify(value)) > responseLimit(request.operation, request.protocol)) throw new RemoteReviewError('INVALID_RESPONSE');
  return value;
}
export async function boundedReviewInput(stream, limit = REVIEW_LIMITS.request) {
  let size = 0; const chunks = [];
  for await (const chunk of stream) { size += Buffer.byteLength(chunk); if (size > limit) throw new RemoteReviewError('INVALID_REQUEST'); chunks.push(Buffer.from(chunk)); }
  return Buffer.concat(chunks).toString('utf8');
}
