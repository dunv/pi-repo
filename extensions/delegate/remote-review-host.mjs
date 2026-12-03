// Fixed operator-invoked INITIAL endpoint (RO v1, explicit no-check v2).
// Disabled unless its private
// config explicitly approves exact runtime/policy/source pins. No shell dispatch.
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { Backend, configuration } from '../pueue/backend.ts';
import { runtimeFrom, privateJSON, digest, workerBackend } from './core.mjs';
import { environments } from './environments.mjs';
import { validatePolicy } from './prepared.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { keys, sameHost } from './host-protocol.mjs';
import { allowedPiThinking, parsePiModelPolicy } from './model-policy.mjs';
import { loadWorkspace } from './workspace.mjs';
import { prepareRemoteSource, inspectPreparation } from './remote-preparation.mjs';
import { admitPreparedTask, inspectAdmission } from './admission.mjs';
import { readAdmissionLog } from './admission-log.mjs';
import { exportRemoteResult } from './result-transfer.mjs';
import { cleanupRemoteWorkspace, inspectRemoteCleanup, cleanupRemoteRevisionWorkspace, inspectRemoteRevisionCleanup } from './remote-cleanup.mjs';
import { prepareRemoteRevision, inspectRemoteRevision } from './remote-revision.mjs';
import { admitRemoteRevision, inspectRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { exportRemoteRevisionResult } from './remote-revision-result.mjs';
import { REMOTE_REVIEW_PROTOCOL, REMOTE_EXECUTION_PROTOCOL, REMOTE_REVISION_PROTOCOL, REVIEW_OPERATIONS, operationsFor, REVIEW_LIMITS, contract, absolute, RemoteReviewError,
  validateReviewRequest, validateReviewResponse, boundedReviewInput } from './remote-review-protocol.mjs';
const fail = () => { throw new RemoteReviewError(); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export async function loadRemoteReviewContext(path) {
  if (!absolute(path)) fail(); const cfg = await privateJSON(path), before = digest(JSON.stringify(cfg));
  if (!keys(cfg, ['protocol', 'enabled', 'runtime', 'pueue', 'contract', 'protectedSessionFiles']) || ![REMOTE_REVIEW_PROTOCOL, REMOTE_EXECUTION_PROTOCOL, REMOTE_REVISION_PROTOCOL].includes(cfg.protocol) || cfg.protocol !== cfg.contract?.protocol || cfg.enabled !== true
    || !absolute(cfg.runtime) || !keys(cfg.pueue, ['binary', 'config', 'data', 'namespace', 'home', 'path'])
    || !Array.isArray(cfg.protectedSessionFiles) || cfg.protectedSessionFiles.length > 128 || cfg.protectedSessionFiles.some(p => !absolute(p))) fail();
  const expected = contract(cfg.contract), b = cfg.pueue;
  const config = configuration({ HOME: b.home, PI_PUEUE_BINARY: b.binary, PI_PUEUE_CONFIG: b.config, PI_PUEUE_DATA: b.data,
    PI_PUEUE_NAMESPACE: b.namespace, PI_PUEUE_PATH: b.path });
  if (!config) fail();
  return { runtimePath: cfg.runtime, runtime: await runtimeFrom(cfg.runtime), backend: new Backend(config), contract: expected,
    sessionFiles: [...cfg.protectedSessionFiles], configPath: path, configHash: before };
}
async function approved(ctx) {
  const r = await runtimeFrom(ctx.runtimePath), bytes = await readFile(ctx.runtimePath), expected = contract(ctx.contract);
  if (!same(r, ctx.runtime) || !same(r, JSON.parse(bytes)) || digest(bytes) !== expected.runtimeSha256 || r.home !== ctx.backend.config.home
    || r.remotePreparationProtocol !== 1 || r.remoteAdmissionProtocol !== 1 || r.environmentProtocol !== 2
    || r.disposableProtocol !== 1 || r.containmentProtocol !== 1 || r.workerSlice !== expected.workerSlice
    || r.remoteSourceRoot !== expected.sourceRoot || r.state !== expected.stateRoot) fail();
  if (ctx.configPath && digest(JSON.stringify(await privateJSON(ctx.configPath))) !== ctx.configHash) fail();
  const execution = environments(r)?.find(e => e.id === 'source-review');
  if (!execution || execution.policy.sha256 !== expected.policySha256) fail(); await validatePolicy(execution);
  if (expected.protocol >= REMOTE_EXECUTION_PROTOCOL) {
    if (r.remoteExecutionProtocol !== expected.protocol || !same(r.environmentPurposes, ['source-review', 'implementation'])
      || Object.keys(r.profiles).length) fail();
    const entries = environments(r);
    for (const entry of entries) {
      if (entry.policy.sha256 !== expected.policySha256) fail();
      await validatePolicy(entry);
    }
  }
  if (expected.protocol === REMOTE_REVISION_PROTOCOL
    && (r.revisionProtocol !== 1 || r.remoteRevisionPreparationProtocol !== 1 || r.remoteRevisionAdmissionProtocol !== 1)) fail();
  return execution;
}
function modelRoutes(runtime, execution) {
  const policy = parsePiModelPolicy(runtime), thinking = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const pi = execution.routes.pi.flatMap(model => {
    const [provider, ...parts] = model.split('/'), levels = allowedPiThinking(policy, provider, parts.join('/'));
    if (levels === null) return [];
    return [{ id: model, backend: 'pi', model, thinking: levels ?? thinking }];
  });
  return [...pi, ...execution.routes.claude.map(model => ({ id: 'claude-code/' + model, backend: 'claude', model, thinking: ['low', 'medium', 'high', 'xhigh', 'max'] }))];
}
async function supportedTask(ctx, id) {
  const task = await loadWorkspace(ctx.runtime, id);
  const purposes = ctx.contract.protocol >= REMOTE_EXECUTION_PROTOCOL ? ['source-review', 'implementation'] : ['source-review'];
  if (!purposes.includes(task.environment) || task.execution?.interfaceVersion !== 2 || task.profile !== undefined || task.checks.length
    || task.attempt !== undefined || task.remotePreparation !== 1) fail();
  return task;
}
export async function dispatchRemoteReviewRequest(input, ctx) {
  const request = structuredClone(validateReviewRequest(input)), execution = await approved(ctx), host = await currentExecutionHost(ctx.runtime);
  if (!sameHost(host, request.expectedHost) || !same(request.contract, ctx.contract)) throw new RemoteReviewError('HOST_MISMATCH');
  const p = request.payload, backend = ctx.backend;
  const observe = async task => { await backend.check(); return { namespace: backend.config.namespace, tasks: await backend.tasks(task) }; };
  let result;
  switch (request.operation) {
    case 'describe': result = { operations: REVIEW_OPERATIONS, environment: execution.id, interfaceVersion: 2, capabilities: execution.capabilities,
      isolation: execution.isolation, models: modelRoutes(ctx.runtime, execution), checks: false, revisions: false, readinessVerified: false };
      if (ctx.contract.protocol >= REMOTE_EXECUTION_PROTOCOL) result = { operations: operationsFor(ctx.contract.protocol), interfaceVersion: 2,
        environments: environments(ctx.runtime).map(entry => ({ id: entry.id, capabilities: entry.capabilities, isolation: entry.isolation,
          models: modelRoutes(ctx.runtime, entry), verificationProfiles: [] })), checks: false, revisions: ctx.contract.protocol === REMOTE_REVISION_PROTOCOL,
        ...(ctx.contract.protocol === REMOTE_REVISION_PROTOCOL ? { revisionLimit: 1 } : {}), readinessVerified: false };
      break;
    case 'prepare':
      // Host route/effort validation remains independent of controller discovery.
      workerBackend(p.plan, ctx.runtime);
      const selected = environments(ctx.runtime).find(e => e.id === p.plan.environment);
      if (!selected || !modelRoutes(ctx.runtime, selected).some(m => m.backend === p.plan.backend && m.model === p.plan.model && m.thinking.includes(p.plan.thinking))) fail();
      result = await prepareRemoteSource(ctx.runtimePath, p, { namespace: backend.config.namespace }); break;
    case 'admit': await supportedTask(ctx, p.task); result = await admitPreparedTask(ctx.runtimePath, p, { backend }); break;
    case 'preparation-status': result = await inspectPreparation(ctx.runtimePath, p); break;
    case 'status': result = await inspectAdmission(ctx.runtimePath, p, { backend }); break;
    case 'log': result = await readAdmissionLog(ctx.runtimePath, p, { backend }); break;
    case 'collect': await supportedTask(ctx, p.task); result = await exportRemoteResult(ctx.runtimePath, p, { observe }); break;
    case 'inspect-cleanup': result = await inspectRemoteCleanup(ctx.runtimePath, p, { observe }); break;
    case 'remote-cleanup':
      // No endpoint reconciliation/closing-subset replay after manifest loss.
      await supportedTask(ctx, p.task);
      result = await cleanupRemoteWorkspace(ctx.runtimePath, p, { observe, sessionFiles: ctx.sessionFiles }); break;
    case 'revision-prepare': {
      const task = await supportedTask(ctx, p.task);
      if (!modelRoutes(ctx.runtime, task.execution).some(m => m.backend === p.plan.backend && m.model === p.plan.model && m.thinking.includes(p.plan.thinking))) fail();
      result = await prepareRemoteRevision(ctx.runtimePath, p, { observe }); break;
    }
    case 'revision-admit': await supportedTask(ctx, p.task); result = await admitRemoteRevision(ctx.runtimePath, p, { backend }); break;
    case 'revision-preparation-status': result = await inspectRemoteRevision(ctx.runtimePath, p); break;
    case 'revision-status': result = await inspectRemoteRevisionAdmission(ctx.runtimePath, p, { backend }); break;
    case 'revision-log': result = await readAdmissionLog(ctx.runtimePath, p, { backend }); break;
    case 'revision-collect': await supportedTask(ctx, p.task); result = await exportRemoteRevisionResult(ctx.runtimePath, p, { observe }); break;
    case 'revision-inspect-cleanup': result = await inspectRemoteRevisionCleanup(ctx.runtimePath, p, { observe }); break;
    case 'revision-remote-cleanup':
      await supportedTask(ctx, p.task);
      result = await cleanupRemoteRevisionWorkspace(ctx.runtimePath, p, { observe, sessionFiles: ctx.sessionFiles }); break;
    default: throw new RemoteReviewError('INVALID_REQUEST');
  }
  await approved(ctx);
  return validateReviewResponse({ protocol: request.protocol, requestId: request.requestId, operation: request.operation, host,
    contract: ctx.contract, requestHash: request.requestHash, ok: true, result }, request);
}
export async function handleRemoteReviewInput(text, getContext) {
  try {
    if (typeof text !== 'string') throw new RemoteReviewError('INVALID_REQUEST');
    // Bound raw JSON before parsing; operation-specific canonical limits follow.
    if (Buffer.byteLength(text) > REVIEW_LIMITS.request) throw new RemoteReviewError('INVALID_REQUEST');
    const request = validateReviewRequest(JSON.parse(text));
    return JSON.stringify(await dispatchRemoteReviewRequest(request, await getContext())) + '\n';
  } catch {
    // Never serialize backend errors, argv, auth, source or host diagnostics.
    return JSON.stringify({ protocol: REMOTE_REVIEW_PROTOCOL, ok: false, error: 'UNAVAILABLE' }) + '\n';
  }
}
async function main() {
  let result;
  try {
    if (process.argv.length !== 3) fail();
    result = await handleRemoteReviewInput(await boundedReviewInput(process.stdin), () => loadRemoteReviewContext(process.argv[2]));
  } catch { result = JSON.stringify({ protocol: REMOTE_REVIEW_PROTOCOL, ok: false, error: 'UNAVAILABLE' }) + '\n'; }
  process.stdout.write(result);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => { process.exitCode = 1; });
