// Authenticated fixed-command SSH source-review transport. One attempt only;
// SSH exit is transport outcome, never worker success or stopped descendants.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { digest } from './core.mjs';
import { sshInvocation } from './host-client.mjs';
import { HOST_PROTOCOL, keys, sameHost, isUUID, validateAdmissionStatus, validateRevisionAdmissionStatus, validateLogSlice } from './host-protocol.mjs';
import { REMOTE_REVIEW_PROTOCOL, REMOTE_EXECUTION_PROTOCOL, REMOTE_REVISION_PROTOCOL, REMOTE_CHECKED_PROTOCOL, REVIEW_OPERATIONS, operationsFor, contract, RemoteReviewError,
  validateReviewRequest, validateReviewResponse, responseLimit, hash } from './remote-review-protocol.mjs';
import { validRemoteChecks } from './remote-checked-inspection.mjs';

export function remoteReviewInvocation(config, request) {
  validateReviewRequest(request);
  // Reuse reviewed fixed SSH flags/config validation, NOT protocol-3 payload
  // encoding or runner dispatch. It never falls back to the read-only runner.
  const plan = sshInvocation(config, { protocol: HOST_PROTOCOL, requestId: request.requestId, operation: 'describe', expectedHost: request.expectedHost });
  if (!config.expectedHost) throw new RemoteReviewError('HOST_MISMATCH');
  return { command: plan.command, args: plan.args, env: plan.env, stdin: JSON.stringify(request) + '\n', request };
}
function description(value, protocol = REMOTE_REVIEW_PROTOCOL, approvedContract) {
  if (protocol === REMOTE_CHECKED_PROTOCOL) {
    if (!keys(value, ['operations', 'interfaceVersion', 'environments', 'checks', 'revisions', 'readinessVerified', 'revisionLimit'])
      || JSON.stringify(value.operations) !== JSON.stringify(operationsFor(protocol)) || value.interfaceVersion !== 2 || value.checks !== true
      || value.revisions !== true || value.revisionLimit !== 1 || value.readinessVerified !== false || !Array.isArray(value.environments) || value.environments.length !== 1) throw new RemoteReviewError('INVALID_RESPONSE');
    const e = value.environments[0], profiles = contract(approvedContract).checked.profiles;
    if (!keys(e, ['id','capabilities','isolation','models','verificationProfiles','verificationPlans']) || e.id !== 'implementation-checked'
      || !keys(e.capabilities, ['source','checks']) || e.capabilities.source !== 'writable-worktree' || e.capabilities.checks !== true
      || JSON.stringify(e.verificationProfiles) !== JSON.stringify(profiles.map(p => p.id))
      || JSON.stringify(e.verificationPlans) !== JSON.stringify(profiles.map(p => ({ profile: p.id, checks: p.checks })))) throw new RemoteReviewError('INVALID_RESPONSE');
    description({ operations: REVIEW_OPERATIONS, environment: 'source-review', interfaceVersion: 2, capabilities: { source: 'read-only', checks: false },
      isolation: e.isolation, models: e.models, checks: false, revisions: false, readinessVerified: false });
    return value;
  }
  if (protocol >= REMOTE_EXECUTION_PROTOCOL) {
    const revisions = protocol === REMOTE_REVISION_PROTOCOL;
    if (!keys(value, ['operations', 'interfaceVersion', 'environments', 'checks', 'revisions', 'readinessVerified', ...(revisions ? ['revisionLimit'] : [])])
      || JSON.stringify(value.operations) !== JSON.stringify(operationsFor(protocol)) || revisions && value.revisionLimit !== 1
      || value.interfaceVersion !== 2 || value.checks !== false || value.revisions !== revisions || value.readinessVerified !== false
      || !Array.isArray(value.environments) || JSON.stringify(value.environments.map(e => e?.id)) !== '["source-review","implementation"]') throw new RemoteReviewError('INVALID_RESPONSE');
    for (const entry of value.environments) {
      if (!keys(entry, ['id', 'capabilities', 'isolation', 'models', 'verificationProfiles']) || !Array.isArray(entry.verificationProfiles)
        || entry.verificationProfiles.length || !keys(entry.capabilities, ['source', 'checks']) || entry.capabilities.checks !== false
        || entry.capabilities.source !== (entry.id === 'source-review' ? 'read-only' : 'writable-worktree')) throw new RemoteReviewError('INVALID_RESPONSE');
      // Reuse the same bounded exact route/isolation validation as protocol 1.
      description({ operations: REVIEW_OPERATIONS, environment: 'source-review', interfaceVersion: 2,
        capabilities: { source: 'read-only', checks: false }, isolation: entry.isolation, models: entry.models,
        checks: false, revisions: false, readinessVerified: false });
    }
    return value;
  }
  if (!keys(value, ['operations', 'environment', 'interfaceVersion', 'capabilities', 'isolation', 'models', 'checks', 'revisions', 'readinessVerified'])
    || JSON.stringify(value.operations) !== JSON.stringify(REVIEW_OPERATIONS) || value.environment !== 'source-review' || value.interfaceVersion !== 2
    || !keys(value.capabilities, ['source', 'checks']) || value.capabilities.source !== 'read-only' || value.capabilities.checks !== false
    || !keys(value.isolation, ['filesystem', 'network', 'credentials']) || value.isolation.filesystem !== 'operator-allowlist'
    || value.isolation.network !== 'worker-host/check-none' || value.isolation.credentials !== 'access-lease-or-none'
    || value.checks !== false || value.revisions !== false || value.readinessVerified !== false || !Array.isArray(value.models) || value.models.length > 128) throw new RemoteReviewError('INVALID_RESPONSE');
  const ids = new Set();
  for (const m of value.models) {
    if (!keys(m, ['id', 'backend', 'model', 'thinking']) || !['pi', 'claude'].includes(m.backend) || typeof m.model !== 'string' || m.model.length > 256
      || (m.backend === 'pi' ? !/^[a-z0-9-]+\/[^\s]+$/i.test(m.model) || m.id !== m.model : !/^claude-[a-z0-9][a-z0-9.-]*$/.test(m.model) || m.id !== 'claude-code/' + m.model)
      || ids.has(m.id) || !Array.isArray(m.thinking) || !m.thinking.length || new Set(m.thinking).size !== m.thinking.length
      || m.thinking.some(t => !(m.backend === 'pi' ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max']).includes(t))) throw new RemoteReviewError('INVALID_RESPONSE');
    ids.add(m.id);
  }
  return value;
}
export async function requestRemoteReview(config, approvedContract, operation, payload) {
  const request = validateReviewRequest({ protocol: contract(approvedContract).protocol, requestId: randomUUID(), operation, expectedHost: config.expectedHost,
    contract: contract(approvedContract), requestHash: digest(JSON.stringify(payload)), payload: structuredClone(payload) });
  const plan = remoteReviewInvocation(config, request), limit = responseLimit(operation, approvedContract.protocol);
  const text = await new Promise((resolve, reject) => {
    const child = execFile(plan.command, plan.args, { env: plan.env, maxBuffer: limit + 1, encoding: 'utf8' }, (error, stdout) => {
      if (error || Buffer.byteLength(stdout) > limit) reject(new RemoteReviewError()); else resolve(stdout);
    });
    child.stdin?.on('error', () => {}); child.stdin?.end(plan.stdin);
  });
  let value;
  try { value = validateReviewResponse(JSON.parse(text), request).result; } catch { throw new RemoteReviewError('INVALID_RESPONSE'); }
  if (operation === 'describe') description(value, approvedContract.protocol, approvedContract);
  if (operation === 'preparation-status') {
    const ready = value.recordStage === 'PREPARATION_RECORDED';
    if (!keys(value, ['task', 'nonce', 'executionHost', 'recordStage', 'preparation', 'nonceReserved', 'runtimeMatches', 'accepted', 'recovery',
      ...(ready ? ['sourceFingerprint', 'base'] : [])]) || value.task !== payload.task || value.nonce !== payload.nonce
      || !sameHost(value.executionHost, payload.expectedHost) || !['CLAIM_RECORDED', 'INTENT_RECORDED', 'PREPARATION_RECORDED'].includes(value.recordStage)
      || value.preparation !== (ready ? 'PREPARED' : 'UNCERTAIN') || typeof value.nonceReserved !== 'boolean'
      || (value.recordStage === 'CLAIM_RECORDED' ? value.runtimeMatches !== null : typeof value.runtimeMatches !== 'boolean')
      || ready && (!value.nonceReserved || !hash(value.sourceFingerprint) || typeof value.base !== 'string' || !/^[a-f0-9]{40}$/.test(value.base))
      || value.accepted !== false || value.recovery !== 'INSPECT_ONLY') throw new RemoteReviewError('INVALID_RESPONSE');
  }
  if (operation === 'revision-preparation-status') {
    const ready = value.recordStage === 'PREPARATION_RECORDED';
    if (!keys(value, ['task', 'attempt', 'nonce', 'previousNonce', 'executionHost', 'revisionPreparation', 'recordStage', 'attemptReserved', 'nonceReserved',
      'runtimeMatches', 'accepted', 'workerAdmitted', 'recovery']) || value.task !== payload.task || value.attempt !== payload.attempt
      || value.nonce !== payload.nonce || !isUUID(value.previousNonce) || !sameHost(value.executionHost, payload.expectedHost)
      || !['CLAIM_RECORDED', 'INTENT_RECORDED', 'PREPARATION_RECORDED'].includes(value.recordStage)
      || value.revisionPreparation !== (ready ? 'PREPARED' : 'UNCERTAIN') || typeof value.attemptReserved !== 'boolean' || typeof value.nonceReserved !== 'boolean'
      || (value.recordStage === 'CLAIM_RECORDED' ? value.runtimeMatches !== null : typeof value.runtimeMatches !== 'boolean')
      || ready && (!value.attemptReserved || !value.nonceReserved) || ![false, null].includes(value.workerAdmitted)
      || value.accepted !== false || value.recovery !== 'INSPECT_ONLY') throw new RemoteReviewError('INVALID_RESPONSE');
  }
  if (operation === 'inspect-cleanup' || operation === 'revision-inspect-cleanup') {
    const revision = operation === 'revision-inspect-cleanup';
    const planned = ['PLANNED', 'CLOSING'].includes(value.cleanup), checked = approvedContract.protocol === REMOTE_CHECKED_PROTOCOL;
    if (!keys(value, ['task', ...(revision ? ['attempt'] : []), 'cleanup', ...(!checked || !planned ? ['pathsPresent'] : []), 'accepted', 'recovery', 'historicalCompletion', ...(planned ? ['closingSealed', 'fingerprint'] : [])])
      || value.task !== payload.task || revision && value.attempt !== payload.attempt || !['NO_PLAN', 'PLANNED', 'CLOSING'].includes(value.cleanup)
      || (!checked || !planned) && (!keys(value.pathsPresent, ['worktrees', 'repo', 'scratch']) || Object.values(value.pathsPresent).some(v => typeof v !== 'boolean'))
      || value.accepted !== false || value.historicalCompletion !== false || value.recovery !== (planned ? 'EXPLICIT_CLEANUP_ONLY' : 'INSPECT_ONLY')
      || planned && (typeof value.closingSealed !== 'boolean' || !hash(value.fingerprint))) throw new RemoteReviewError('INVALID_RESPONSE');
  }
  if (operation === 'status' && !validateAdmissionStatus(value, payload)) throw new RemoteReviewError('INVALID_RESPONSE');
  if (operation === 'revision-status' && !validateRevisionAdmissionStatus(value, payload)) throw new RemoteReviewError('INVALID_RESPONSE');
  if (['log', 'revision-log'].includes(operation) && (!keys(value, ['status', 'log'])
    || !(operation === 'revision-log' ? validateRevisionAdmissionStatus : validateAdmissionStatus)(value.status, payload)
    || !value.status.receiptVerified || !validateLogSlice(value.log, payload))) throw new RemoteReviewError('INVALID_RESPONSE');
  if (['check-status', 'check-log'].includes(operation) && !validRemoteChecks(value, payload, operation === 'check-log')) throw new RemoteReviewError('INVALID_RESPONSE');
  return { requestHash: request.requestHash, result: value };
}
export function remoteReviewSender(approvedContract) {
  const frozen = contract(approvedContract);
  return async frame => {
    if (!keys(frame, ['operation', 'requestBytes', 'requestHash', 'transport']) || typeof frame.requestBytes !== 'string'
      || digest(frame.requestBytes) !== frame.requestHash) throw new RemoteReviewError('INVALID_REQUEST');
    const payload = JSON.parse(frame.requestBytes);
    if (JSON.stringify(payload) !== frame.requestBytes) throw new RemoteReviewError('INVALID_REQUEST');
    return requestRemoteReview(frame.transport, frozen, frame.operation, payload);
  };
}
