// Fixed-host remote controller workflow: INITIAL and explicit FIRST follow-up.
// No local proxy, fallback, polling, automatic recovery/integration or setup.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { privateJSON, digest } from './core.mjs';
import { keys, validHost, isUUID } from './host-protocol.mjs';
import { validRemoteOwner } from './owner.mjs';
import { contract, absolute, RemoteReviewError, REMOTE_REVISION_PROTOCOL, REMOTE_CHECKED_PROTOCOL } from './remote-review-protocol.mjs';
import { checkedProfile } from './remote-checked-contract.mjs';
import { requestRemoteReview, remoteReviewSender, remoteReviewInvocation } from './remote-review-client.mjs';
import { createControllerIntent, dispatchControllerPreparation, dispatchControllerAdmission, inspectControllerIntent,
  dispatchControllerCollection, readControllerInitialResult, readControllerInitialPlan, materializeControllerInitialReview, readControllerInitialReview,
  dispatchControllerInitialRemoteCleanup, readControllerInitialRemoteCleanup, cleanupControllerInitialReview,
  createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission,
  dispatchControllerRevisionCollection, readControllerRevisionResult, materializeControllerRevisionReview, readControllerRevisionReview,
  dispatchControllerRevisionRemoteCleanup, readControllerRevisionRemoteCleanup, cleanupControllerRevisionReview } from './controller-intent.mjs';

export const remoteReviewHandle = task => `remote-review:${task}`;
export const isRemoteReview = task => typeof task === 'string' && task.startsWith('remote-review:');
function taskId(handle) {
  const task = typeof handle === 'string' ? handle.slice('remote-review:'.length) : '';
  if (!isRemoteReview(handle) || !isUUID(task)) throw new RemoteReviewError('INVALID_REQUEST'); return task;
}
export async function remoteReviewConfiguration(path, runtime) {
  if (!path) return null;
  if (!absolute(path)) throw new RemoteReviewError('INVALID_CONFIG');
  const cfg = await privateJSON(path);
  if (!keys(cfg, ['version', 'enabled', 'controllerRoot', 'mirrorRoot', 'protectedRoots', 'transport', 'executionContract']) || cfg.version !== 1 || cfg.enabled !== true
    || !absolute(cfg.controllerRoot) || !absolute(cfg.mirrorRoot) || !Array.isArray(cfg.protectedRoots) || cfg.protectedRoots.length > 128
    || cfg.protectedRoots.some(p => !absolute(p)) || !validHost(cfg.transport?.expectedHost)) throw new RemoteReviewError('INVALID_CONFIG');
  const executionContract = contract(cfg.executionContract);
  const probe = { protocol: executionContract.protocol, requestId: randomUUID(), operation: 'describe', expectedHost: cfg.transport.expectedHost,
    contract: executionContract, requestHash: digest('{}'), payload: {} };
  remoteReviewInvocation(cfg.transport, probe);
  return { runtime, controllerRoot: cfg.controllerRoot, mirrorRoot: cfg.mirrorRoot, protectedRoots: [...cfg.protectedRoots],
    transport: structuredClone(cfg.transport), executionContract };
}
function configuration(options) {
  if (!options) throw new RemoteReviewError('NOT_CONFIGURED');
  const { runtime, controllerRoot, mirrorRoot, protectedRoots, transport, executionContract } = options;
  const copy = structuredClone({ runtime, controllerRoot, mirrorRoot, protectedRoots, transport, executionContract });
  return { ...copy, send: remoteReviewSender(copy.executionContract) };
}
export async function describeRemoteReview(options) {
  const cfg = configuration(options), reply = await requestRemoteReview(cfg.transport, cfg.executionContract, 'describe', {});
  const environments = reply.result.environments ?? [{ id: 'source-review', capabilities: reply.result.capabilities,
    isolation: reply.result.isolation, models: reply.result.models, verificationProfiles: [] }];
  const models = [...new Map(environments.flatMap(e => e.models).map(m => [m.id, m])).values()];
  return { executionHost: cfg.transport.expectedHost, ...reply.result, environments, models,
    remoteExecution: cfg.executionContract.protocol === 1 ? 'source-review-only' : cfg.executionContract.protocol === 2 ? 'initial-no-check' : cfg.executionContract.protocol === 3 ? 'first-revision-no-check' : 'first-revision-checked' };
}
async function openTask(handle, options, inspectOnly = false) {
  const cfg = configuration(options), task = taskId(handle), expectedHost = cfg.transport.expectedHost;
  const seen = await inspectControllerIntent({ task, expectedHost }, cfg);
  if (seen.firstRevision && ![REMOTE_REVISION_PROTOCOL, REMOTE_CHECKED_PROTOCOL].includes(cfg.executionContract.protocol)
    || !inspectOnly && seen.localIntent !== 'READY') throw new RemoteReviewError('INCOMPLETE_OR_UNSUPPORTED');
  return { cfg, task, seen, query: { task, expectedHost, expectedFingerprint: seen.fingerprint } };
}
function attemptState(state) { return state.seen.firstRevision ?? state.seen; }
function attemptQuery(state) {
  const { query, seen } = state, revision = seen.firstRevision;
  return { ...query, expectedResultFingerprint: seen.initialResultFingerprint,
    ...(revision ? { attempt: revision.attempt, expectedRevisionFingerprint: revision.fingerprint } : {}) };
}
function resultQuery(state) {
  return { ...attemptQuery(state), ...(state.seen.firstRevision ? { expectedRevisionResultFingerprint: state.seen.firstRevision.resultFingerprint } : {}) };
}
async function status(state) {
  const { cfg, task, seen } = state, revision = seen.firstRevision;
  return (await requestRemoteReview(cfg.transport, cfg.executionContract, revision ? 'revision-status' : 'status', {
    task, expectedHost: cfg.transport.expectedHost, nonce: revision?.admissionNonce ?? seen.admissionNonce,
    ...(revision ? { attempt: revision.attempt } : {}) })).result;
}
export async function submitRemoteReview(input, owner, options, { guard = () => {}, onIntent = _entry => {} } = {}) {
  input = structuredClone(input); owner = structuredClone(owner);
  const cfg = configuration(options);
  const checked = cfg.executionContract.protocol === REMOTE_CHECKED_PROTOCOL;
  const profile = checked ? checkedProfile(cfg.executionContract, input.profile) : null;
  if (input.executionHost !== cfg.transport.expectedHost.id || (checked ? input.environment !== 'implementation-checked'
    || JSON.stringify(input.checks) !== JSON.stringify(profile.checks)
    : !['source-review', 'implementation'].includes(input.environment) || input.profile !== undefined || input.checks?.length !== 0)
    || typeof input.brief !== 'string' || !input.brief.trim() || input.brief.length > 32000) throw new RemoteReviewError('INVALID_REQUEST');
  // Descriptive Pi/Taskboard session IDs are not transaction UUIDs. Reject bad
  // metadata before handshake/allocation; all workload identities stay UUIDs.
  if (owner?.name !== undefined && typeof owner.name !== 'string') throw new RemoteReviewError('INVALID_OWNER_BEFORE_SUBMISSION');
  const remoteOwner = { session: owner?.session, ...(owner?.name ? { name: owner.name.slice(0, 80) } : {}) };
  if (!validRemoteOwner(remoteOwner)) throw new RemoteReviewError('INVALID_OWNER_BEFORE_SUBMISSION');
  const description = await describeRemoteReview(cfg), selected = description.environments.find(e => e.id === input.environment)?.models.find(m => m.id === input.model);
  if (!selected || input.backend !== undefined && input.backend !== selected.backend || !selected.thinking.includes(input.thinking)) throw new RemoteReviewError('UNSUPPORTED_ROUTE');
  const task = randomUUID(), handle = remoteReviewHandle(task), expectedHost = cfg.transport.expectedHost;
  let dispatchAttempted = false;
  try {
    const intent = await createControllerIntent({ task, preparationNonce: randomUUID(), admissionNonce: randomUUID(), expectedHost,
      plan: { environment: input.environment, backend: selected.backend, model: selected.model, thinking: input.thinking, brief: input.brief, checks: checked ? profile.checks : [],
        ...(checked ? { profile: profile.id, repository: profile.repository, sourcePolicy: profile.sourcePolicy } : {}) },
      owner: remoteOwner }, { ...cfg, repo: input.repo, guard });
    const query = { task, expectedHost, expectedFingerprint: intent.fingerprint };
    await onIntent({ task: handle, executionHost: expectedHost, fingerprint: intent.fingerprint, nonce: intent.admissionNonce });
    dispatchAttempted = true;
    await dispatchControllerPreparation(query, { ...cfg, guard });
    guard(); await dispatchControllerAdmission(query, { ...cfg, guard });
    const current = await status(await openTask(handle, cfg)); guard();
    return { task: handle, executionHost: expectedHost, nonce: intent.admissionNonce, status: current, environment: input.environment,
      backend: selected.backend, model: selected.model, thinking: input.thinking, controllerFingerprint: intent.fingerprint,
      reviewRequired: true, accepted: false, fallback: false };
  } catch {
    if (!dispatchAttempted) throw new Error(`Local preparation/handoff for remote source-review task ${handle} failed before dispatch. No remote preparation/admission was attempted by this call. Retain any local records; inspect this handle, never resubmit automatically or fall back locally.`);
    throw new Error(`Remote source-review task ${handle} retained. Outcome may be unknown; inspect this handle, never resubmit or fall back locally.`);
  }
}
export async function reviseRemoteReview(input, options, { guard = () => {}, onIntent = _entry => {} } = {}) {
  input = structuredClone(input);
  const state = await openTask(input.task, options), { cfg, seen, query } = state;
  if (![REMOTE_REVISION_PROTOCOL, REMOTE_CHECKED_PROTOCOL].includes(cfg.executionContract.protocol)) throw new Error('Remote revisions require separately approved payload protocol 3 or 4; no local fallback');
  if (!keys(input, ['task', 'expectedNonce', 'expectedFingerprint', 'model', 'thinking', 'brief', 'backend'],
    ['task', 'expectedNonce', 'expectedFingerprint', 'model', 'thinking', 'brief'])) throw new RemoteReviewError('INVALID_REQUEST');
  if (seen.firstRevision) throw new Error('Only one FIRST remote follow-up is supported, including incomplete candidates; retain this host/workspace, no replay or local fallback');
  if (seen.collectionDispatch !== 'ACKNOWLEDGED' || seen.reviewHandoff !== 'ACKNOWLEDGED' || seen.remoteCleanupDispatch !== 'NOT_CLAIMED'
    || input.expectedNonce !== seen.admissionNonce || input.expectedFingerprint !== seen.initialResultFingerprint
    || typeof input.brief !== 'string' || !input.brief.trim() || input.brief.length > 32000) throw new RemoteReviewError('STALE_OR_INCOMPLETE_REVISION');
  const predecessor = await readControllerInitialResult(attemptQuery(state), cfg);
  const description = await describeRemoteReview(cfg);
  // The original purpose is retained in the controller intent, not supplied by
  // the caller or guessed from a route available in some other environment.
  const plan = await readControllerRemotePlan(state);
  const selected = description.environments.find(e => e.id === plan.environment)?.models.find(m => m.id === input.model);
  if (!selected || input.backend !== undefined && input.backend !== selected.backend || !selected.thinking.includes(input.thinking)
    || predecessor.binding.nonce !== input.expectedNonce) throw new RemoteReviewError('UNSUPPORTED_ROUTE');
  const attempt = randomUUID(); let dispatchAttempted = false;
  try {
    const intent = await createControllerRevisionIntent({ ...query, expectedResultFingerprint: input.expectedFingerprint, attempt,
      preparationNonce: randomUUID(), admissionNonce: randomUUID(), plan: { backend: selected.backend, model: selected.model, thinking: input.thinking, brief: input.brief } }, { ...cfg, guard });
    const next = { ...query, expectedResultFingerprint: input.expectedFingerprint, attempt, expectedRevisionFingerprint: intent.revisionFingerprint };
    await onIntent({ task: input.task, attempt, executionHost: cfg.transport.expectedHost, nonce: intent.admissionNonce, revisionFingerprint: intent.revisionFingerprint });
    dispatchAttempted = true;
    await dispatchControllerRevisionPreparation(next, { ...cfg, guard });
    guard(); await dispatchControllerRevisionAdmission(next, { ...cfg, guard });
    const current = await status(await openTask(input.task, cfg)); guard();
    return { task: input.task, attempt, executionHost: cfg.transport.expectedHost, nonce: intent.admissionNonce, status: current,
      backend: selected.backend, model: selected.model, thinking: input.thinking, environment: plan.environment, revisionLimit: 1,
      reviewRequired: true, accepted: false, fallback: false };
  } catch {
    if (!dispatchAttempted) throw new Error(`Local revision preparation/handoff for ${input.task} attempt ${attempt} failed before dispatch. No remote revision preparation/admission was attempted by this call. Retain records; inspect, never replace identities or fall back locally.`);
    throw new Error(`Remote revision ${input.task} attempt ${attempt} retained. Outcome may be unknown; inspect this handle, never resubmit or fall back locally.`);
  }
}
// Plan access uses the controller's full validated original context. This helper
// is supplied by the controller module rather than trusting a raw journal file.
async function readControllerRemotePlan(state) {
  return readControllerInitialPlan(attemptQuery(state), state.cfg);
}
/** @param {string} handle @param {any} options @param {{logs?:boolean,offset?:number,limit?:number,checkIndex?:number}} [inspection] */
export async function inspectRemoteReview(handle, options, { logs = false, offset, limit, checkIndex } = {}) {
  const state = await openTask(handle, options, true), { cfg, task, seen } = state, tail = attemptState(state), revision = seen.firstRevision;
  if (checkIndex !== undefined && (!logs || cfg.executionContract.protocol !== REMOTE_CHECKED_PROTOCOL || !Number.isInteger(checkIndex) || checkIndex < 0 || checkIndex > 7)) throw new RemoteReviewError('INVALID_REQUEST');
  let current;
  try {
    if (!logs && tail.preparationDispatch !== 'ACKNOWLEDGED') current = {
      remotePreparation: (await requestRemoteReview(cfg.transport, cfg.executionContract, revision ? 'revision-preparation-status' : 'preparation-status', {
        task, expectedHost: cfg.transport.expectedHost, nonce: tail.preparationNonce, ...(revision ? { attempt: revision.attempt } : {}) })).result };
    else if (logs) current = (await requestRemoteReview(cfg.transport, cfg.executionContract, checkIndex !== undefined ? 'check-log' : revision ? 'revision-log' : 'log', {
      task, expectedHost: cfg.transport.expectedHost, nonce: tail.admissionNonce, attempt: revision?.attempt ?? null, ...(checkIndex === undefined ? {} : { index: checkIndex }),
      ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) })).result;
    else {
      current = { status: await status(state) };
      if (cfg.executionContract.protocol === REMOTE_CHECKED_PROTOCOL) {
        try { current.checkStatus = (await requestRemoteReview(cfg.transport, cfg.executionContract, 'check-status', {
          task, expectedHost: cfg.transport.expectedHost, nonce: tail.admissionNonce, attempt: revision?.attempt ?? null })).result; }
        catch { current.checkQuery = 'UNAVAILABLE'; }
      }
    }
  } catch { current = { remoteQuery: 'UNAVAILABLE' }; }
  return { ...current, task: handle, executionHost: cfg.transport.expectedHost, controller: seen, accepted: false, recovery: 'INSPECT_ONLY' };
}
export async function reviewRemoteReview(handle, options, { guard = () => {} } = {}) {
  let state = await openTask(handle, options), { cfg } = state, tail = attemptState(state);
  const revision = !!state.seen.firstRevision;
  if (tail.remoteCleanupDispatch !== 'NOT_CLAIMED' && (tail.collectionDispatch !== 'ACKNOWLEDGED' || tail.reviewHandoff !== 'ACKNOWLEDGED')) throw new RemoteReviewError('INCOMPLETE');
  if (tail.collectionDispatch === 'NOT_CLAIMED') {
    // Missing local revision acknowledgements cannot be repaired by observing a
    // remote terminal row; return inspection without attempting collection.
    if (revision && tail.admissionDispatch !== 'ACKNOWLEDGED') return { ...(await inspectRemoteReview(handle, cfg)), collected: false };
    const current = await status(state);
    if (current.admission !== 'CONFIRMED' || !['EXITED', 'KILLED', 'ABSENT'].includes(current.phase)) return {
      task: handle, executionHost: cfg.transport.expectedHost, status: current, collected: false, accepted: false, recovery: 'INSPECT_ONLY' };
    guard(); await (revision ? dispatchControllerRevisionCollection : dispatchControllerCollection)(revision ? attemptQuery(state) : state.query, { ...cfg, guard });
    state = await openTask(handle, cfg); tail = attemptState(state);
  }
  if (tail.collectionDispatch !== 'ACKNOWLEDGED') throw new RemoteReviewError('COLLECTION_UNKNOWN');
  const query = resultQuery(state), saved = await (revision ? readControllerRevisionResult : readControllerInitialResult)(query, cfg);
  if (tail.reviewHandoff === 'NOT_CLAIMED') { guard(); await (revision ? materializeControllerRevisionReview : materializeControllerInitialReview)(query, { ...cfg, guard }); }
  else if (tail.reviewHandoff !== 'ACKNOWLEDGED') throw new RemoteReviewError('REVIEW_UNKNOWN');
  const review = await (revision ? readControllerRevisionReview : readControllerInitialReview)(query, cfg);
  const cleanup = attemptState(await openTask(handle, cfg)).reviewCleanup, available = cleanup === 'NO_RECORDS';
  return { task: handle, ...(revision ? { attempt: saved.binding.attempt, nonce: saved.binding.nonce, changesRelativeTo: 'previous-result' } : {}),
    executionHost: cfg.transport.expectedHost, collected: true, ...review, resultFingerprint: saved.result.fingerprint,
    mirrorState: available ? 'HANDOFF_RECORDED' : cleanup === 'ACKNOWLEDGED' ? 'CLEANUP_ACKNOWLEDGED' : 'CLEANUP_UNKNOWN', mirrorIsHistorical: true,
    artifacts: saved.result.artifacts.filter(a => a !== null).map(a => ({ name: a.name, bytes: a.size ?? a.bytes, path: available ? join(review.mirror, 'artifact-' + a.name) : null })),
    sourceFiles: saved.result.source.baseline.length,
    resultFile: join(cfg.controllerRoot, saved.binding.task, revision ? 'revision-collect-result.json' : 'collect-result.json'),
    baseline: available ? join(review.mirror, 'baseline') : null, current: available ? join(review.mirror, 'current') : null,
    reviewFile: available ? join(review.mirror, 'review.json') : null, status: saved.result.status, statusIsHistorical: true,
    ...(saved.result.checks ? { checks: saved.result.checks.map(c => ({ index: c.index, ...c.outcome })),
      evidenceComplete: saved.result.checks.every(c => c.outcome.state !== 'INCOMPLETE'),
      allChecksPassed: saved.result.checks.every(c => c.outcome.passed), currentLiveness: 'UNVERIFIED' } : {}),
    diffViewerAvailable: false, accepted: false, reviewRequired: true };
}
export async function cleanupRemoteReview(handle, input, options, { guard = () => {} } = {}) {
  input = structuredClone(input);
  const state = await openTask(handle, options), { cfg, seen, task } = state, tail = attemptState(state), revision = !!seen.firstRevision;
  if (input.disposition === undefined && input.summary === undefined) {
    let remote = null;
    let checkedEvidence = {};
    if (tail.collectionDispatch === 'ACKNOWLEDGED' && cfg.executionContract.protocol === REMOTE_CHECKED_PROTOCOL) {
      const current = await (revision ? readControllerRevisionResult : readControllerInitialResult)(resultQuery(state), cfg);
      checkedEvidence = { result: current.result };
      if (revision) checkedEvidence.previous = (await readControllerInitialResult({ ...state.query, expectedResultFingerprint: seen.initialResultFingerprint }, cfg)).result;
    }
    if (tail.collectionDispatch === 'ACKNOWLEDGED') remote = (await requestRemoteReview(cfg.transport, cfg.executionContract, revision ? 'revision-inspect-cleanup' : 'inspect-cleanup', {
      task, expectedHost: cfg.transport.expectedHost, expectedNonce: tail.admissionNonce,
      expectedFingerprint: revision ? tail.resultFingerprint : seen.initialResultFingerprint, ...(revision ? { attempt: seen.firstRevision.attempt } : {}), ...checkedEvidence })).result;
    return { task: handle, controller: seen, remote, accepted: false, recovery: 'INSPECT_ONLY', archived: false };
  }
  if (!['used', 'discarded'].includes(input.disposition) || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000
    || tail.collectionDispatch !== 'ACKNOWLEDGED' || tail.reviewHandoff !== 'ACKNOWLEDGED') throw new RemoteReviewError('INVALID_REQUEST');
  const query = resultQuery(state), review = await (revision ? readControllerRevisionReview : readControllerInitialReview)(query, cfg);
  let remote;
  if (tail.remoteCleanupDispatch === 'NOT_CLAIMED') {
    const repo = join(cfg.executionContract.sourceRoot, task), expectedRemoved = [repo + '.worktrees', repo, join(cfg.executionContract.stateRoot, task)];
    guard(); remote = await (revision ? dispatchControllerRevisionRemoteCleanup : dispatchControllerInitialRemoteCleanup)({ ...query, expectedRemoved,
      disposition: input.disposition, summary: input.summary }, { ...cfg, guard });
  } else {
    if (tail.remoteCleanupDispatch !== 'ACKNOWLEDGED') throw new RemoteReviewError('REMOTE_CLEANUP_UNKNOWN');
    remote = (await (revision ? readControllerRevisionRemoteCleanup : readControllerInitialRemoteCleanup)(query, cfg)).result;
    if (remote.disposition !== input.disposition || remote.summary !== input.summary) throw new RemoteReviewError('CLEANUP_REQUEST_CHANGED');
  }
  const localRemoved = [];
  if (tail.reviewCleanup !== 'ACKNOWLEDGED') {
    guard(); const local = await (revision ? cleanupControllerRevisionReview : cleanupControllerInitialReview)({ ...query,
      expectedIdentity: review.mirrorIdentity, disposition: input.disposition, summary: input.summary }, { ...cfg, guard, sessionFiles: input.sessionFiles ?? [] });
    localRemoved.push(local.removed);
  }
  // FIRST owns both attempts' remote roots, but each LOCAL mirror retains its
  // own envelope/materialization guards. Never leave the older mirror implicit.
  if (revision && seen.reviewCleanup !== 'ACKNOWLEDGED') {
    const initialQuery = { ...state.query, expectedResultFingerprint: seen.initialResultFingerprint };
    const initial = await readControllerInitialReview(initialQuery, cfg);
    guard(); const local = await cleanupControllerInitialReview({ ...initialQuery, expectedIdentity: initial.mirrorIdentity,
      disposition: input.disposition, summary: input.summary }, { ...cfg, guard, sessionFiles: input.sessionFiles ?? [] });
    localRemoved.push(local.removed);
  }
  return { task: handle, executionHost: cfg.transport.expectedHost, remoteRemoved: remote.removed,
    localRemoved: revision ? localRemoved : localRemoved[0] ?? null, disposition: input.disposition, summary: input.summary,
    remoteCleanupDispatch: 'ACKNOWLEDGED', localCleanup: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED', accepted: false, archived: false, controllerEvidenceRetained: true };
}
