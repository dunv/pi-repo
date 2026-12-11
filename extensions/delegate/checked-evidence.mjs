// Pure checked-result evidence validation. Historical records never prove
// current idle state; the host collector must independently observe all scopes.
import { digest } from './core.mjs';
import { keys } from './host-protocol.mjs';
import { checkJournalRequest } from './check-journal.mjs';
import { checkScopeName, validateCheckContainment } from './check-containment.mjs';
import { validateCheckExecution } from './check-runner.mjs';

export const CHECK_ARTIFACT_NAMES = Object.freeze(['intent.json', 'execution.json', 'result.json', 'output.log']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const fail = () => { throw new Error('Invalid/incomplete checked-result evidence; retain originals, no retry/fallback'); };
export const artifactLimit = name => name === 'output.log' ? 1024 * 1024
  : CHECK_ARTIFACT_NAMES.includes(name) || ['check-broker.json', 'started.json', 'containment.json'].includes(name) ? 65536 : 1024 * 1024;
export function checkedArtifactBytes(value, name) {
  if (value === null) return null;
  if (!keys(value, ['name', 'bytes', 'sha256', 'data']) || value.name !== name || !hash(value.sha256)
    || !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > artifactLimit(name)
    || typeof value.data !== 'string' || value.data.length !== 4 * Math.ceil(value.bytes / 3)) fail();
  const data = Buffer.from(value.data, 'base64');
  if (data.length !== value.bytes || data.toString('base64') !== value.data || digest(data) !== value.sha256) fail();
  return data;
}
function transport(value) {
  if (!keys(value, ['code', 'signal']) || !(value.code === null || Number.isInteger(value.code) && value.code >= 0 && value.code <= 255)
    || !(value.signal === null || typeof value.signal === 'string' && /^SIG[A-Z0-9]+$/.test(value.signal))
    || value.code !== null && value.signal !== null) fail();
}
function resultRecord(value, row, execution, artifacts) {
  const request = row.claim.request;
  const common = ['version', 'binding', 'claimFingerprint', 'state', 'passed', 'transport', 'elapsedMs'];
  if (!value || value.version !== 1 || !same(value.binding, request.binding) || value.claimFingerprint !== row.claim.fingerprint
    || !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0) fail();
  transport(value.transport);
  if (value.state === 'INCOMPLETE') {
    if (!keys(value, common) || value.passed !== false) fail();
    return;
  }
  if (!keys(value, [...common, 'code', 'signal', 'before', 'after', 'currentFingerprint', 'stable', 'execution', 'log'])
    || !['COMPLETE', 'STALE'].includes(value.state) || !hash(value.before) || !hash(value.after) || !hash(value.currentFingerprint)
    || value.before !== request.verificationFingerprint || !(value.code === null && typeof value.signal === 'string' && /^SIG[A-Z0-9]+$/.test(value.signal)
      || Number.isInteger(value.code) && value.code >= 0 && value.code <= 255 && value.signal === null)) fail();
  const stable = value.before === value.after && value.after === value.currentFingerprint;
  if (value.stable !== stable || value.state !== (stable ? 'COMPLETE' : 'STALE') || value.passed !== (stable && value.code === 0 && value.signal === null)) fail();
  for (const [field, artifact] of [['execution', artifacts[1]], ['log', artifacts[3]]]) {
    if (!keys(value[field], ['sha256', 'bytes']) || !hash(value[field].sha256) || !Number.isSafeInteger(value[field].bytes)
      || value[field].bytes < 0 || value[field].bytes > artifactLimit(field === 'log' ? 'output.log' : 'execution.json')
      || artifact !== null && (value[field].sha256 !== artifact.sha256 || value[field].bytes !== artifact.bytes)) fail();
  }
  if (execution && (value.before !== execution.before || value.after !== execution.after || value.code !== execution.code || value.signal !== execution.signal)) fail();
}
// Binding is independently retained approved task metadata, never learned from
// the response. Caller separately binds its current verification fingerprint.
function deriveCheckedEvidence(value, binding, verificationFingerprint) {
  if (!Number.isInteger(binding.executionUid) || binding.executionUid < 0 || binding.executionUid >= 4294967295
    || !keys(value, ['index', 'journal', 'artifacts', 'outcome']) || !Number.isInteger(value.index)
    || value.index < 0 || value.index >= binding.checks.length || !hash(verificationFingerprint)
    || !Array.isArray(value.artifacts) || value.artifacts.length !== CHECK_ARTIFACT_NAMES.length) fail();
  const bytes = value.artifacts.map((artifact, i) => checkedArtifactBytes(artifact, CHECK_ARTIFACT_NAMES[i]));
  let outcome;
  if (value.journal === null) {
    if (value.artifacts.some(artifact => artifact !== null)) fail();
    outcome = { state: 'NOT_RUN', passed: false, current: false, code: null, signal: null };
  } else {
    const row = value.journal;
    if (!keys(row, ['claim', 'dispatch', 'started']) || !keys(row.claim, ['version', 'request', 'fingerprint', 'recordedAt'])
      || row.claim.version !== 1 || !time(row.claim.recordedAt)) fail();
    const request = checkJournalRequest(row.claim.request), identity = request.binding;
    if (!same(request, row.claim.request) || row.claim.fingerprint !== digest(JSON.stringify(request))
      || identity.task !== binding.task || identity.attempt !== binding.attempt || identity.index !== value.index
      || !same(identity.executionHost, binding.host) || request.workerNonce !== binding.nonce || request.taskPlanHash !== binding.taskPlanHash
      || !same(request.runtime, binding.runtime) || !same(request.prepared, binding.verification.prepared)
      || request.policySha256 !== binding.policy.sha256 || request.profile !== binding.profile || !same(request.check, binding.checks[value.index])
      || !keys(row.dispatch, ['version', 'fingerprint', 'recordedAt']) || row.dispatch.version !== 1 || !time(row.dispatch.recordedAt)
      || row.dispatch.fingerprint !== row.claim.fingerprint || !keys(row.started, ['version', 'fingerprint', 'containment', 'recordedAt'])
      || row.started.version !== 1 || !time(row.started.recordedAt) || row.started.fingerprint !== row.claim.fingerprint) fail();
    validateCheckContainment(identity, row.started.containment, { uid: binding.executionUid });
    const [intent, raw, recorded] = bytes.slice(0, 3).map(data => data === null ? null : JSON.parse(data.toString('utf8')));
    if (bytes[0] !== null && !same(intent, { version: 1, request, claimFingerprint: row.claim.fingerprint, scope: checkScopeName(identity) })) fail();
    const execution = bytes[1] === null ? null : validateCheckExecution(raw, row.claim);
    if (bytes[2] !== null) resultRecord(recorded, row, execution, value.artifacts);
    const complete = bytes.every(data => data !== null) && recorded.state !== 'INCOMPLETE';
    const current = !!execution && execution.before === execution.after && execution.after === verificationFingerprint;
    outcome = { state: complete ? current && recorded.state === 'COMPLETE' ? 'COMPLETE' : 'STALE' : 'INCOMPLETE',
      passed: !!complete && recorded.state === 'COMPLETE' && current && execution.code === 0 && execution.signal === null, current,
      code: execution?.code ?? null, signal: execution?.signal ?? null };
  }
  return { ...value, outcome };
}
export function validateCheckedEvidence(value, binding, fingerprint) {
  const validated = deriveCheckedEvidence(value, binding, fingerprint);
  if (!same(value.outcome, validated.outcome)) fail(); // never trust producer passed/current flags
  return validated;
}
// Host construction and receiver validation share every pure evidence check.
export function sealCheckedEvidence(index, journal, artifacts, binding, fingerprint) {
  return deriveCheckedEvidence({ index, journal, artifacts, outcome: null }, binding, fingerprint);
}
