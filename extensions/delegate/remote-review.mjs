// INITIAL remote controller workflow (RO v1, explicit no-check v2).
// No local worktree, local Pueue proxy,
// model fallback, polling, automatic recovery, integration or configuration setup.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { privateJSON, digest } from './core.mjs';
import { keys, validHost, isUUID } from './host-protocol.mjs';
import { validRemoteOwner } from './owner.mjs';
import { contract, absolute, RemoteReviewError } from './remote-review-protocol.mjs';
import { requestRemoteReview, remoteReviewSender, remoteReviewInvocation } from './remote-review-client.mjs';
import { createControllerIntent, dispatchControllerPreparation, dispatchControllerAdmission, inspectControllerIntent,
  dispatchControllerCollection, readControllerInitialResult, materializeControllerInitialReview, readControllerInitialReview,
  dispatchControllerInitialRemoteCleanup, readControllerInitialRemoteCleanup, cleanupControllerInitialReview } from './controller-intent.mjs';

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
  remoteReviewInvocation(cfg.transport, probe); // Fixed config validation, no SSH.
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
    remoteExecution: cfg.executionContract.protocol === 1 ? 'source-review-only' : 'initial-no-check' };
}
async function openTask(handle, options, inspectOnly = false) {
  const cfg = configuration(options), task = taskId(handle), expectedHost = cfg.transport.expectedHost;
  const seen = await inspectControllerIntent({ task, expectedHost }, cfg);
  if (seen.firstRevision || !inspectOnly && seen.localIntent !== 'READY') throw new RemoteReviewError('INCOMPLETE_OR_UNSUPPORTED');
  const query = { task, expectedHost, expectedFingerprint: seen.fingerprint };
  return { cfg, task, seen, query };
}
async function status(state) {
  const { cfg, task, seen } = state;
  return (await requestRemoteReview(cfg.transport, cfg.executionContract, 'status', { task, expectedHost: cfg.transport.expectedHost, nonce: seen.admissionNonce })).result;
}
export async function submitRemoteReview(input, owner, options, { guard = () => {}, onIntent = _entry => {} } = {}) {
  input = structuredClone(input); owner = structuredClone(owner);
  const cfg = configuration(options);
  if (input.executionHost !== cfg.transport.expectedHost.id || !['source-review', 'implementation'].includes(input.environment) || input.profile !== undefined || input.checks?.length !== 0
    || typeof input.brief !== 'string' || !input.brief.trim() || input.brief.length > 32000) throw new RemoteReviewError('INVALID_REQUEST');
  // Pi permits named session IDs (including Taskboard's tb-...-explain), not
  // just UUIDs. Reject malformed descriptive metadata before even a handshake
  // or task allocation; task/admission identifiers remain strict UUIDs.
  if (owner?.name !== undefined && typeof owner.name !== 'string') throw new RemoteReviewError('INVALID_OWNER_BEFORE_SUBMISSION');
  const remoteOwner = { session: owner?.session, ...(owner?.name ? { name: owner.name.slice(0, 80) } : {}) };
  if (!validRemoteOwner(remoteOwner)) throw new RemoteReviewError('INVALID_OWNER_BEFORE_SUBMISSION');
  // Handshake before source export/disclosure. No model/auth probe or bootstrap.
  const description = await describeRemoteReview(cfg), selected = description.environments.find(e => e.id === input.environment)?.models.find(m => m.id === input.model);
  if (!selected || input.backend !== undefined && input.backend !== selected.backend || !selected.thinking.includes(input.thinking)) throw new RemoteReviewError('UNSUPPORTED_ROUTE');
  const task = randomUUID(), handle = remoteReviewHandle(task), expectedHost = cfg.transport.expectedHost;
  let dispatchAttempted = false;
  try {
    const intent = await createControllerIntent({ task, preparationNonce: randomUUID(), admissionNonce: randomUUID(), expectedHost,
      plan: { environment: input.environment, backend: selected.backend, model: selected.model, thinking: input.thinking, brief: input.brief, checks: [] },
      owner: remoteOwner }, { ...cfg, repo: input.repo, guard });
    const query = { task, expectedHost, expectedFingerprint: intent.fingerprint };
    await onIntent({ task: handle, executionHost: expectedHost, fingerprint: intent.fingerprint, nonce: intent.admissionNonce });
    // Once entered, dispatch may have sent or fenced work even if it throws.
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
/**
 * @param {string} handle
 * @param {any} options
 * @param {{logs?: boolean, offset?: number, limit?: number}} [inspection]
 */
export async function inspectRemoteReview(handle, options, { logs = false, offset, limit } = {}) {
  const state = await openTask(handle, options, true), { cfg, task, seen } = state;
  let current;
  try { current = !logs && seen.preparationDispatch !== 'ACKNOWLEDGED'
    ? { remotePreparation: (await requestRemoteReview(cfg.transport, cfg.executionContract, 'preparation-status', { task, expectedHost: cfg.transport.expectedHost, nonce: seen.preparationNonce })).result }
    : logs ? (await requestRemoteReview(cfg.transport, cfg.executionContract, 'log', { task, expectedHost: cfg.transport.expectedHost,
    nonce: seen.admissionNonce, attempt: null, ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) })).result : { status: await status(state) }; }
  catch { current = { remoteQuery: 'UNAVAILABLE' }; }
  return { task: handle, executionHost: cfg.transport.expectedHost, controller: seen, ...current, accepted: false, recovery: 'INSPECT_ONLY' };
}
export async function reviewRemoteReview(handle, options, { guard = () => {} } = {}) {
  let state = await openTask(handle, options), { cfg, query, seen } = state;
  if (seen.remoteCleanupDispatch !== 'NOT_CLAIMED') {
    // Historical retained results remain reviewable; no recollection or mirror
    // recreation follows remote cleanup or ambiguous cleanup outcome.
    if (seen.collectionDispatch !== 'ACKNOWLEDGED' || seen.reviewHandoff !== 'ACKNOWLEDGED') throw new RemoteReviewError('INCOMPLETE');
  }
  let current = null;
  if (seen.collectionDispatch === 'NOT_CLAIMED') {
    current = await status(state);
    if (current.admission !== 'CONFIRMED' || !['EXITED', 'KILLED', 'ABSENT'].includes(current.phase)) {
      return { task: handle, executionHost: cfg.transport.expectedHost, status: current, collected: false, accepted: false, recovery: 'INSPECT_ONLY' };
    }
    guard(); await dispatchControllerCollection(query, { ...cfg, guard });
    state = await openTask(handle, cfg); seen = state.seen;
  }
  if (seen.collectionDispatch !== 'ACKNOWLEDGED') throw new RemoteReviewError('COLLECTION_UNKNOWN');
  const resultQuery = { ...query, expectedResultFingerprint: seen.initialResultFingerprint };
  const saved = await readControllerInitialResult(resultQuery, cfg);
  if (seen.reviewHandoff === 'NOT_CLAIMED') { guard(); await materializeControllerInitialReview(resultQuery, { ...cfg, guard }); }
  else if (seen.reviewHandoff !== 'ACKNOWLEDGED') throw new RemoteReviewError('REVIEW_UNKNOWN');
  const review = await readControllerInitialReview(resultQuery, cfg), final = await openTask(handle, cfg), cleanup = final.seen.reviewCleanup;
  const available = cleanup === 'NO_RECORDS';
  return { task: handle, executionHost: cfg.transport.expectedHost, collected: true, ...review, resultFingerprint: saved.result.fingerprint,
    mirrorState: available ? 'HANDOFF_RECORDED' : cleanup === 'ACKNOWLEDGED' ? 'CLEANUP_ACKNOWLEDGED' : 'CLEANUP_UNKNOWN',
    mirrorIsHistorical: true,
    artifacts: saved.result.artifacts.filter(a => a !== null).map(a => ({ name: a.name, bytes: a.size, path: available ? join(review.mirror, 'artifact-' + a.name) : null })),
    sourceFiles: saved.result.source.baseline.length,
    // Pure retained data/paths: mirror is intentionally not a Git worktree and
    // must not be sent to worktree_panel_target or used as an execution workspace.
    resultFile: join(cfg.controllerRoot, saved.binding.task, 'collect-result.json'),
    baseline: available ? join(review.mirror, 'baseline') : null, current: available ? join(review.mirror, 'current') : null,
    reviewFile: available ? join(review.mirror, 'review.json') : null,
    status: saved.result.status, statusIsHistorical: true, diffViewerAvailable: false, accepted: false, reviewRequired: true };
}
export async function cleanupRemoteReview(handle, input, options, { guard = () => {} } = {}) {
  input = structuredClone(input);
  const state = await openTask(handle, options), { cfg, query, seen, task } = state;
  if (input.disposition === undefined && input.summary === undefined) {
    let remote = null;
    if (seen.collectionDispatch === 'ACKNOWLEDGED') remote = (await requestRemoteReview(cfg.transport, cfg.executionContract, 'inspect-cleanup',
      { task, expectedHost: cfg.transport.expectedHost, expectedNonce: seen.admissionNonce, expectedFingerprint: seen.initialResultFingerprint })).result;
    return { task: handle, controller: seen, remote, accepted: false, recovery: 'INSPECT_ONLY', archived: false };
  }
  if (!['used', 'discarded'].includes(input.disposition) || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000
    || seen.collectionDispatch !== 'ACKNOWLEDGED' || seen.reviewHandoff !== 'ACKNOWLEDGED') throw new RemoteReviewError('INVALID_REQUEST');
  const resultQuery = { ...query, expectedResultFingerprint: seen.initialResultFingerprint }, review = await readControllerInitialReview(resultQuery, cfg);
  let remote;
  if (seen.remoteCleanupDispatch === 'NOT_CLAIMED') {
    const repo = join(cfg.executionContract.sourceRoot, task), expectedRemoved = [repo + '.worktrees', repo, join(cfg.executionContract.stateRoot, task)];
    guard(); remote = await dispatchControllerInitialRemoteCleanup({ ...resultQuery, expectedRemoved, disposition: input.disposition, summary: input.summary }, { ...cfg, guard });
  } else {
    if (seen.remoteCleanupDispatch !== 'ACKNOWLEDGED') throw new RemoteReviewError('REMOTE_CLEANUP_UNKNOWN');
    remote = (await readControllerInitialRemoteCleanup(resultQuery, cfg)).result;
    if (remote.disposition !== input.disposition || remote.summary !== input.summary) throw new RemoteReviewError('CLEANUP_REQUEST_CHANGED');
  }
  let local = null;
  if (seen.reviewCleanup !== 'ACKNOWLEDGED') {
    guard(); local = await cleanupControllerInitialReview({ ...resultQuery, expectedIdentity: review.mirrorIdentity, disposition: input.disposition, summary: input.summary },
      { ...cfg, guard, sessionFiles: input.sessionFiles ?? [] });
  }
  return { task: handle, executionHost: cfg.transport.expectedHost, remoteRemoved: remote.removed, localRemoved: local?.removed ?? null,
    disposition: input.disposition, summary: input.summary, remoteCleanupDispatch: 'ACKNOWLEDGED', localCleanup: 'ACKNOWLEDGED',
    remoteState: 'UNVERIFIED', accepted: false, archived: false, controllerEvidenceRetained: true };
}
