// Durable LOCAL controller intents, initial lifecycle and FIRST-revision preparation.
// Internal remote-cleanup dispatch only; no configured SSH mutation transport,
// model tool, live worker or automatic cleanup continuation.
import { constants } from 'node:fs';
import { open, mkdir, lstat, realpath, opendir, readFile } from 'node:fs/promises';
import { join, isAbsolute, dirname, relative, normalize } from 'node:path';
import { digest, validateInput } from './core.mjs';
import { currentExecutionHost } from './execution-host.mjs';
import { withAdmissionLock, withTaskLock } from './lock.mjs';
import { reserveAdmissionNonce, assertNonceReservation } from './admission-records.mjs';
import { reserveRevisionAttempt, assertRevisionAttempt } from './remote-revision-records.mjs';
import { exportSourceSnapshot, validateSourceSnapshot, SOURCE_LIMITS } from './source-transfer.mjs';
import { resultOriginIdentity, remoteSourceBase, openReviewRoot, RESULT_LIMITS, validateRemoteResult, importRemoteResult, reviewMirrorName } from './result-transfer.mjs';
import { cleanupReviewMirror } from './mirror-cleanup.mjs';
import { sshInvocation } from './host-client.mjs';
import { HOST_PROTOCOL, keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { validRemoteOwner } from './owner.mjs';
import { contract as reviewContract } from './remote-review-protocol.mjs';

export const CONTROLLER_LIMITS = Object.freeze({ control: 1024 * 1024, source: SOURCE_LIMITS.envelope + 1, request: SOURCE_LIMITS.envelope + 1024 * 1024 });
const FILES = ['intent.json', 'source.json', 'intent-complete.json', 'prepare-send.json', 'prepare-reply.json', 'prepare-complete.json',
  'admit-send.json', 'admit-reply.json', 'admit-complete.json', 'collect-send.json', 'collect-result.json', 'collect-reply.json', 'collect-complete.json',
  'review-reply.json', 'review-complete.json', 'revision-intent.json', 'revision-intent-complete.json',
  'revision-prepare-send.json', 'revision-prepare-reply.json', 'revision-prepare-complete.json',
  'revision-admit-send.json', 'revision-admit-reply.json', 'revision-admit-complete.json',
  'revision-collect-send.json', 'revision-collect-result.json', 'revision-collect-reply.json', 'revision-collect-complete.json',
  'revision-review-reply.json', 'revision-review-complete.json',
  'review-cleanup-intent.json', 'review-cleanup-reply.json', 'review-cleanup-complete.json',
  'revision-review-cleanup-intent.json', 'revision-review-cleanup-reply.json', 'revision-review-cleanup-complete.json',
  'remote-cleanup-send.json', 'remote-cleanup-reply.json', 'remote-cleanup-complete.json',
  'revision-remote-cleanup-send.json', 'revision-remote-cleanup-reply.json', 'revision-remote-cleanup-complete.json'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const oid = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const time = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
const absolute = v => typeof v === 'string' && isAbsolute(v) && v.length <= 4096 && !/[\x00-\x1f\x7f]/.test(v);
const inside = (p, root) => root === '/' ? p.startsWith('/') : p === root || p.startsWith(root + '/');
const identity = st => ({ device: st.dev, inode: st.ino });
const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String);
const validIdentity = v => keys(v, ['device', 'inode']) && Number.isSafeInteger(v.device) && v.device >= 0 && Number.isSafeInteger(v.inode) && v.inode > 0;
const now = () => new Date().toISOString();
const taskClaimName = task => `controller-${task}.json`;
const sendClaimName = (task, operation = 'prepare') => `controller-${operation}-${task}.json`;
const host = h => ({ version: h.version, id: h.id, machineIdSha256: h.machineIdSha256 });
export class ControllerIntentError extends Error {
  constructor(code) { super(`Controller intent: ${code}. Retain records; no automatic replay, repair, migration or fallback.`); this.code = code; }
}
const fail = () => { throw new ControllerIntentError('UNAVAILABLE'); };
async function exists(path) {
  try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
async function canonical(path, privateMode = false) {
  if (!absolute(path)) fail(); const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || await realpath(path) !== path
    || privateMode && (st.mode & 0o7777) !== 0o700) fail();
  return identity(st);
}
function runtimeProjection(r) {
  if (!r || !['git', 'flock', 'home'].every(k => absolute(r[k])) || typeof r.path !== 'string' || !r.path
    || r.path.split(':').some(p => !absolute(p)) || r.ssh !== undefined && !absolute(r.ssh) || r.state !== undefined && !absolute(r.state)) fail();
  return { git: r.git, flock: r.flock, home: r.home, path: r.path, ssh: r.ssh ?? null, state: r.state ?? null, executionHostId: r.executionHostId ?? null };
}
// Mount-root coordinates catch ancestor bind aliases that lexical realpath/Git
// discovery cannot see (e.g. a mount of a worktree SUBdirectory). No FS walk,
// mount mutation or guessed local interpretation of remote paths is involved.
export function assertControllerStorageDisjoint(root, protectedRoots, text) {
  if (!absolute(root) || normalize(root) !== root || !Array.isArray(protectedRoots)
    || protectedRoots.some(p => !absolute(p) || normalize(p) !== p || inside(root, p) || inside(p, root))
    || typeof text !== 'string' || Buffer.byteLength(text) > 4 * 1024 * 1024 || !text.trim()) fail();
  const decode = value => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  const mounts = text.trimEnd().split('\n').map(line => {
    const fields = line.split(' ');
    if (fields.length < 10 || !line.includes(' - ') || !/^\d+:\d+$/.test(fields[2])) fail();
    const source = decode(fields[3]), point = decode(fields[4]);
    if (!isAbsolute(point) || normalize(point) !== point) fail();
    // nsfs and other pseudo-filesystem mounts can have non-path roots (e.g.
    // net:[123]). They are irrelevant unless selected by a target, then refuse.
    return { device: fields[2], source: isAbsolute(source) && normalize(source) === source ? source : null, point };
  });
  const coordinate = path => {
    const candidates = mounts.filter(m => inside(path, m.point)).sort((a, b) => b.point.length - a.point.length);
    if (!candidates.length) fail();
    const best = candidates[0], equals = candidates.filter(m => m.point.length === best.point.length);
    if (best.source === null || equals.some(m => m.device !== best.device || m.source !== best.source)) fail();
    return { device: best.device, path: join(best.source, relative(best.point, path)) };
  };
  const a = coordinate(root);
  for (const path of protectedRoots) {
    const b = coordinate(path);
    if (a.device === b.device && (inside(a.path, b.path) || inside(b.path, a.path))) fail();
  }
}
async function physicalDisjoint(root, protectedRoots) {
  assertControllerStorageDisjoint(root, protectedRoots, await readFile('/proc/self/mountinfo', 'utf8'));
}
async function context(options) {
  // Deliberately project known non-secret local settings, not the whole runtime,
  // HOME environment, credentials, policies or SDK configuration.
  const runtime = runtimeProjection(options?.runtime), rootPath = options.controllerRoot, mirrorRoot = options.mirrorRoot;
  const protectedRoots = structuredClone(options.protectedRoots ?? []), config = structuredClone(options.transport);
  if (!absolute(rootPath) || !absolute(mirrorRoot) || !Array.isArray(protectedRoots) || protectedRoots.some(p => !absolute(p)) || !validHost(config?.expectedHost)) fail();
  const localRuntime = { ...runtime, ssh: runtime.ssh ?? undefined, state: runtime.state ?? undefined, executionHostId: runtime.executionHostId ?? undefined };
  const localHost = await currentExecutionHost(localRuntime);
  // Validate fixed SSH metadata/known-host/no-agent policy WITHOUT executing SSH.
  sshInvocation(config, { protocol: HOST_PROTOCOL, requestId: '00000000-0000-0000-0000-000000000001', operation: 'describe', expectedHost: config.expectedHost });
  const transport = { ssh: config.ssh, target: config.target, runner: config.runner, operatorConfig: config.operatorConfig,
    home: config.home, path: config.path, expectedHost: host(config.expectedHost) };
  await canonical(mirrorRoot, true);
  const excluded = [...protectedRoots, mirrorRoot, ...(runtime.state ? [runtime.state] : [])];
  for (const path of excluded) {
    await canonical(path);
    if (inside(rootPath, path) || inside(path, rootPath)) fail();
  }
  await physicalDisjoint(rootPath, excluded);
  const root = await openReviewRoot(rootPath);
  try {
    const rootIdentity = identity(await root.stat()); if (!validIdentity(rootIdentity)) fail();
    const configuration = { runtime, mirrorRoot, protectedRoots, transport,
      ...(options.executionContract === undefined ? {} : { executionContract: reviewContract(options.executionContract) }) }, configHash = digest(JSON.stringify(configuration));
    return { runtime: localRuntime, configuration, root, rootPath, rootIdentity, mirrorRoot, excluded, transport, configHash,
      localHost, lockRuntime: { ...localRuntime, state: rootPath } };
  } catch (e) { await root.close(); throw e; }
}
async function withContext(options, operation) {
  let ctx;
  try { ctx = await context(options); return await operation(ctx); }
  catch (e) { throw e instanceof ControllerIntentError ? e : new ControllerIntentError('UNAVAILABLE'); }
  finally { await ctx?.root.close(); }
}
async function rootMatches(ctx) {
  await physicalDisjoint(ctx.rootPath, ctx.excluded);
  const checked = await openReviewRoot(ctx.rootPath);
  try { if (!same(identity(await checked.stat()), ctx.rootIdentity)) fail(); } finally { await checked.close(); }
}
async function writeRecord(directory, name, value, limit = CONTROLLER_LIMITS.control) {
  const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(JSON.stringify(value) + '\n');
  if (bytes.length > limit) fail();
  const root = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await root.stat(); if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) fail();
    const file = await open(`/proc/self/fd/${root.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await root.sync();
  } finally { await root.close(); }
}
async function readBytes(path, limit, optional = false) {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (optional && e.code === 'ENOENT') return null; throw e; }
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size > BigInt(limit)) fail();
    const buffer = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await file.read(buffer, 0, buffer.length, 0), after = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (bytesRead !== Number(before.size) || !same(stamp(before), stamp(after)) || !same(stamp(before), stamp(current))) fail();
    return buffer.subarray(0, bytesRead);
  } finally { await file.close(); }
}
async function readJSON(path, optional = false) {
  const bytes = await readBytes(path, CONTROLLER_LIMITS.control, optional); if (bytes === null) return null;
  const value = JSON.parse(bytes.toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) fail(); return value;
}
async function bundlePresent(ctx, task) {
  const directory = join(ctx.rootPath, task);
  if (!await exists(directory)) return false;
  await canonical(directory, true); let count = 0;
  const iterator = await opendir(directory);
  for await (const entry of iterator) if (++count > FILES.length || !FILES.includes(entry.name) || !entry.isFile()) fail();
  return true;
}
function createInput(input) {
  if (!keys(input, ['task', 'preparationNonce', 'admissionNonce', 'expectedHost', 'plan', 'owner']) || !isUUID(input.task)
    || !isUUID(input.preparationNonce) || !isUUID(input.admissionNonce) || new Set([input.task, input.preparationNonce, input.admissionNonce]).size !== 3
    || !validHost(input.expectedHost) || !keys(input.plan, ['environment', 'backend', 'model', 'thinking', 'brief', 'checks'])
    || !['source-review', 'implementation'].includes(input.plan.environment) || !['pi', 'claude'].includes(input.plan.backend)
    || typeof input.plan.model !== 'string' || input.plan.model.length > 256 || typeof input.plan.thinking !== 'string' || input.plan.thinking.length > 16
    || typeof input.plan.brief !== 'string' || !input.plan.brief.trim() || input.plan.brief.length > 32000
    || !Array.isArray(input.plan.checks) || input.plan.checks.length
    || !validRemoteOwner(input.owner)) {
    throw new ControllerIntentError('INVALID_INPUT');
  }
  try { validateInput({ ...input.plan, repo: '/controller-origin' }); } catch { throw new ControllerIntentError('INVALID_INPUT'); }
  return { task: input.task, preparationNonce: input.preparationNonce, admissionNonce: input.admissionNonce, expectedHost: host(input.expectedHost),
    plan: { environment: input.plan.environment, backend: input.plan.backend, model: input.plan.model, thinking: input.plan.thinking, brief: input.plan.brief, checks: [] }, owner: structuredClone(input.owner) };
}
function queryInput(input, sending) {
  if (!keys(input, ['task', 'expectedHost', 'expectedFingerprint'], sending ? ['task', 'expectedHost', 'expectedFingerprint'] : ['task', 'expectedHost'])
    || !isUUID(input.task) || !validHost(input.expectedHost) || (sending || input.expectedFingerprint !== undefined) && !hash(input.expectedFingerprint)) throw new ControllerIntentError('INVALID_INPUT');
  return structuredClone(input);
}
function preparationRequest(intent, source) {
  return { task: intent.task, nonce: intent.preparationNonce, expectedHost: intent.executionHost, source, plan: intent.plan, owner: intent.owner };
}
// Only the freshly imported, clean initial SHA-1 worktree: core snapshot hashes
// base, `rev-parse HEAD` (base + LF), empty diff and zero untracked files. This is
// NOT current liveness/source proof; the host MUST verify its actual snapshot.
function operationInfo(claim, operation) {
  if (operation === 'prepare') return { nonce: claim.preparationNonce, requestHash: claim.requestHash, requestBytes: claim.requestBytes };
  if (operation !== 'admit') fail();
  const request = { task: claim.task, attempt: null, nonce: claim.admissionNonce, expectedHost: claim.executionHost,
    expectedFingerprint: digest(claim.base + claim.base + '\n') };
  const bytes = JSON.stringify(request);
  return { nonce: claim.admissionNonce, requestHash: digest(bytes), requestBytes: Buffer.byteLength(bytes), bytes };
}
function intentHash(intent) { const { fingerprint: _fingerprint, ...body } = intent; return digest(JSON.stringify(body)); }
async function taskClaim(ctx, req) {
  const claim = await readJSON(join(ctx.rootPath, '.locks', taskClaimName(req.task)));
  if (!keys(claim, ['version', 'task', 'preparationNonce', 'admissionNonce', 'controllerHost', 'executionHost', 'root', 'configHash', 'intentFingerprint',
    'sourceFingerprint', 'base', 'requestHash', 'requestBytes', 'recordedAt']) || claim.version !== 1 || claim.task !== req.task
    || !isUUID(claim.preparationNonce) || !isUUID(claim.admissionNonce) || new Set([claim.task, claim.preparationNonce, claim.admissionNonce]).size !== 3
    || !sameHost(claim.controllerHost, ctx.localHost) || !sameHost(claim.executionHost, req.expectedHost) || !sameHost(claim.executionHost, ctx.transport.expectedHost)
    || !keys(claim.root, ['path', 'identity']) || claim.root.path !== ctx.rootPath || !validIdentity(claim.root.identity) || !same(claim.root.identity, ctx.rootIdentity)
    || claim.configHash !== ctx.configHash || !hash(claim.intentFingerprint) || !hash(claim.sourceFingerprint) || !oid(claim.base) || !hash(claim.requestHash)
    || !Number.isSafeInteger(claim.requestBytes) || claim.requestBytes < 1 || claim.requestBytes > CONTROLLER_LIMITS.request || !time(claim.recordedAt)
    || req.expectedFingerprint !== undefined && req.expectedFingerprint !== claim.intentFingerprint) fail();
  return claim;
}
async function readyIntent(ctx, claim) {
  if (!await bundlePresent(ctx, claim.task)) fail();
  const directory = join(ctx.rootPath, claim.task), intent = await readJSON(join(directory, 'intent.json'));
  if (!keys(intent, ['version', 'task', 'preparationNonce', 'admissionNonce', 'controllerHost', 'executionHost', 'root', 'configHash', 'transport', 'originIdentity',
    'sourceFile', 'sourceFingerprint', 'base', 'plan', 'owner', 'requestHash', 'requestBytes', 'recordedAt', 'fingerprint', 'configuration']) || intent.version !== 1
    || intent.fingerprint !== claim.intentFingerprint || intentHash(intent) !== intent.fingerprint || intent.task !== claim.task
    || intent.preparationNonce !== claim.preparationNonce || intent.admissionNonce !== claim.admissionNonce || !same(intent.root, claim.root)
    || !sameHost(intent.controllerHost, claim.controllerHost) || !sameHost(intent.executionHost, claim.executionHost)
    || intent.configHash !== ctx.configHash || !same(intent.configuration, ctx.configuration) || !same(intent.transport, ctx.transport) || intent.sourceFingerprint !== claim.sourceFingerprint || intent.base !== claim.base
    || intent.requestHash !== claim.requestHash || intent.requestBytes !== claim.requestBytes || !time(intent.recordedAt)
    || !keys(intent.sourceFile, ['sha256', 'bytes']) || !hash(intent.sourceFile.sha256) || !Number.isSafeInteger(intent.sourceFile.bytes)
    || intent.sourceFile.bytes < 1 || intent.sourceFile.bytes > CONTROLLER_LIMITS.source) fail();
  createInput({ task: intent.task, preparationNonce: intent.preparationNonce, admissionNonce: intent.admissionNonce, expectedHost: intent.executionHost, plan: intent.plan, owner: intent.owner });
  const sourceBytes = await readBytes(join(directory, 'source.json'), CONTROLLER_LIMITS.source), source = validateSourceSnapshot(JSON.parse(sourceBytes.toString('utf8'))).snapshot;
  if (sourceBytes.length !== intent.sourceFile.bytes || digest(sourceBytes) !== intent.sourceFile.sha256 || source.fingerprint !== intent.sourceFingerprint
    || remoteSourceBase(source) !== intent.base) fail();
  const requestBytes = JSON.stringify(preparationRequest(intent, source));
  if (Buffer.byteLength(requestBytes) !== intent.requestBytes || digest(requestBytes) !== intent.requestHash) fail();
  const complete = await readJSON(join(directory, 'intent-complete.json'));
  if (!keys(complete, ['version', 'task', 'claimHash', 'intentFingerprint', 'sourceHash', 'recordedAt']) || complete.version !== 1 || complete.task !== claim.task
    || complete.claimHash !== digest(JSON.stringify(claim)) || complete.intentFingerprint !== intent.fingerprint || complete.sourceHash !== intent.sourceFile.sha256 || !time(complete.recordedAt)) fail();
  await assertNonceReservation(ctx.lockRuntime, claim.preparationNonce); await assertNonceReservation(ctx.lockRuntime, claim.admissionNonce);
  return { intent, source, requestBytes };
}
async function originMatches(ctx, origin) {
  if (!keys(origin, ['path', 'device', 'inode', 'repository']) || !absolute(origin.path)
    || !validIdentity({ device: origin.device, inode: origin.inode })
    || !keys(origin.repository, ['version', 'main', 'mainIdentity', 'common', 'commonIdentity']) || origin.repository.version !== 1
    || !validIdentity(origin.repository.mainIdentity) || !validIdentity(origin.repository.commonIdentity)
    || !same(origin, await resultOriginIdentity(origin.path, ctx.runtime))) fail();
  const excluded = [origin.path, origin.repository.main, origin.repository.common, origin.repository.main + '.worktrees'];
  if (excluded.some(p => inside(ctx.rootPath, p) || inside(p, ctx.rootPath))) fail();
  await physicalDisjoint(ctx.rootPath, excluded);
}
function checkedReply(value, claim, operation = 'prepare') {
  const info = operationInfo(claim, operation);
  if (!keys(value, ['requestHash', 'result']) || value.requestHash !== info.requestHash) fail();
  if (operation === 'admit') {
    const r = value.result;
    if (!keys(r, ['task', 'attempt', 'nonce', 'executionHost', 'admission', 'phase', 'id', 'exitCode', 'accepted', 'reviewRequired'],
      ['task', 'attempt', 'nonce', 'executionHost', 'admission', 'phase', 'id', 'accepted', 'reviewRequired'])
      || r.task !== claim.task || r.attempt !== null || r.nonce !== claim.admissionNonce || !sameHost(r.executionHost, claim.executionHost)
      || r.admission !== 'CONFIRMED' || !['QUEUED', 'RUNNING', 'PAUSED', 'EXITED'].includes(r.phase) || !Number.isSafeInteger(r.id) || r.id < 0
      || r.exitCode !== undefined && (r.phase !== 'EXITED' || !Number.isSafeInteger(r.exitCode))
      || r.accepted !== false || r.reviewRequired !== true) fail();
    return { requestHash: value.requestHash, result: { task: r.task, attempt: null, nonce: r.nonce, executionHost: host(r.executionHost),
      admission: 'CONFIRMED', phase: r.phase, id: r.id, ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }), accepted: false, reviewRequired: true } };
  }
  const r = value.result;
  if (!keys(r, ['task', 'nonce', 'executionHost', 'preparation', 'sourceFingerprint', 'base', 'accepted', 'admissionRequired']) || r.task !== claim.task
    || r.nonce !== claim.preparationNonce || !sameHost(r.executionHost, claim.executionHost) || r.preparation !== 'PREPARED'
    || r.sourceFingerprint !== claim.sourceFingerprint || r.base !== claim.base || r.accepted !== false || r.admissionRequired !== true) fail();
  return { requestHash: value.requestHash, result: { task: r.task, nonce: r.nonce, executionHost: host(r.executionHost), preparation: 'PREPARED',
    sourceFingerprint: r.sourceFingerprint, base: r.base, accepted: false, admissionRequired: true } };
}
async function dispatchRecords(ctx, claim, present, operation = 'prepare', preparation = null) {
  const info = operationInfo(claim, operation), admission = operation === 'admit';
  const fence = await readJSON(join(ctx.rootPath, '.locks', sendClaimName(claim.task, operation)), true);
  if (fence && (!keys(fence, ['version', 'task', 'nonce', 'intentFingerprint', 'requestHash', 'configHash', 'recordedAt', ...(admission ? ['preparationHash'] : [])]) || fence.version !== 1
    || fence.task !== claim.task || fence.nonce !== info.nonce || fence.intentFingerprint !== claim.intentFingerprint
    || fence.requestHash !== info.requestHash || fence.configHash !== ctx.configHash || !time(fence.recordedAt)
    || admission && !hash(fence.preparationHash))) fail();
  const directory = join(ctx.rootPath, claim.task);
  const send = present ? await readJSON(join(directory, `${operation}-send.json`), true) : null;
  const reply = present ? await readJSON(join(directory, `${operation}-reply.json`), true) : null;
  const complete = present ? await readJSON(join(directory, `${operation}-complete.json`), true) : null;
  if (!fence) { if (send || reply || complete) fail(); return { fence, send, reply, complete }; }
  if (!send) { if (reply || complete) fail(); return { fence, send, reply, complete }; }
  if (admission && (!preparation?.complete || digest(JSON.stringify(preparation)) !== fence.preparationHash)) fail();
  if (!keys(send, ['version', 'task', 'fenceHash', 'requestHash', 'requestBytes', 'recordedAt']) || send.version !== 1 || send.task !== claim.task
    || send.fenceHash !== digest(JSON.stringify(fence)) || send.requestHash !== info.requestHash || send.requestBytes !== info.requestBytes || !time(send.recordedAt)) fail();
  if (reply) {
    if (!keys(reply, ['version', 'task', 'sendHash', 'response', 'recordedAt']) || reply.version !== 1 || reply.task !== claim.task
      || reply.sendHash !== digest(JSON.stringify(send)) || !time(reply.recordedAt)) fail();
    checkedReply(reply.response, claim, operation);
  }
  if (complete && (!reply || !keys(complete, ['version', 'task', 'replyHash', 'recordedAt']) || complete.version !== 1 || complete.task !== claim.task
    || complete.replyHash !== digest(JSON.stringify(reply)) || !time(complete.recordedAt))) fail();
  return { fence, send, reply, complete };
}
export async function createControllerIntent(input, options) {
  const req = createInput(input), repo = options.repo, guard = options.guard;
  return withContext(options, async ctx => {
    if (!sameHost(req.expectedHost, ctx.transport.expectedHost)) fail();
    const originIdentity = await resultOriginIdentity(repo, ctx.runtime); await originMatches(ctx, originIdentity);
    const source = await exportSourceSnapshot(repo, ctx.runtime), sourceText = JSON.stringify(source) + '\n';
    const intent = { version: 1, task: req.task, preparationNonce: req.preparationNonce, admissionNonce: req.admissionNonce,
      controllerHost: ctx.localHost, executionHost: req.expectedHost, root: { path: ctx.rootPath, identity: ctx.rootIdentity }, configHash: ctx.configHash,
      configuration: ctx.configuration, transport: ctx.transport, originIdentity, sourceFile: { sha256: digest(sourceText), bytes: Buffer.byteLength(sourceText) }, sourceFingerprint: source.fingerprint,
      base: remoteSourceBase(source), plan: req.plan, owner: req.owner, requestHash: '', requestBytes: 0, recordedAt: now() };
    const bytes = JSON.stringify(preparationRequest(intent, source)); intent.requestHash = digest(bytes); intent.requestBytes = Buffer.byteLength(bytes);
    if (intent.requestBytes > CONTROLLER_LIMITS.request) fail(); intent.fingerprint = intentHash(intent);
    return withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
      const directory = join(ctx.rootPath, req.task), locks = join(ctx.rootPath, '.locks');
      if (await exists(join(locks, taskClaimName(req.task)))) throw new ControllerIntentError('ALREADY_CLAIMED');
      if (await exists(directory)) fail();
      await rootMatches(ctx); await originMatches(ctx, originIdentity);
      if ((await exportSourceSnapshot(repo, ctx.runtime)).fingerprint !== source.fingerprint) fail();
      guard?.();
      const claim = { version: 1, task: req.task, preparationNonce: req.preparationNonce, admissionNonce: req.admissionNonce,
        controllerHost: ctx.localHost, executionHost: req.expectedHost, root: intent.root, configHash: ctx.configHash, intentFingerprint: intent.fingerprint,
        sourceFingerprint: source.fingerprint, base: intent.base, requestHash: intent.requestHash, requestBytes: intent.requestBytes, recordedAt: now() };
      try {
        await ctx.root.sync(); const parent = await open(dirname(ctx.rootPath), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await parent.sync(); } finally { await parent.close(); }
        await writeRecord(locks, taskClaimName(req.task), claim);
        await reserveAdmissionNonce(ctx.lockRuntime, req.preparationNonce); await reserveAdmissionNonce(ctx.lockRuntime, req.admissionNonce);
        await mkdir(`/proc/self/fd/${ctx.root.fd}/${req.task}`, { mode: 0o700 }); await ctx.root.sync();
        await writeRecord(directory, 'intent.json', intent); await release();
        await writeRecord(directory, 'source.json', sourceText, CONTROLLER_LIMITS.source);
        await rootMatches(ctx); await originMatches(ctx, originIdentity);
        if ((await exportSourceSnapshot(repo, ctx.runtime)).fingerprint !== source.fingerprint) fail();
        await writeRecord(directory, 'intent-complete.json', { version: 1, task: req.task, claimHash: digest(JSON.stringify(claim)),
          intentFingerprint: intent.fingerprint, sourceHash: intent.sourceFile.sha256, recordedAt: now() });
        return { task: req.task, preparationNonce: req.preparationNonce, admissionNonce: req.admissionNonce, fingerprint: intent.fingerprint,
          executionHost: req.expectedHost, localIntent: 'READY', remoteState: 'UNVERIFIED', accepted: false };
      } catch { throw new ControllerIntentError('LOCAL_INTENT_UNKNOWN'); }
    }));
  });
}
async function dispatchController(input, options, operation) {
  const req = queryInput(input, true), sendRequest = options?.send, guard = options?.guard;
  if (typeof sendRequest !== 'function') throw new ControllerIntentError('INVALID_INPUT');
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    const claim = await taskClaim(ctx, req), locks = join(ctx.rootPath, '.locks'), directory = join(ctx.rootPath, req.task), info = operationInfo(claim, operation);
    if (await exists(join(locks, sendClaimName(req.task, operation)))
      || operation === 'prepare' && await exists(join(locks, sendClaimName(req.task, 'admit')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const ready = await readyIntent(ctx, claim), preparation = await dispatchRecords(ctx, claim, true);
    const admission = await dispatchRecords(ctx, claim, true, 'admit', preparation);
    await validateControllerTail(ctx, claim, admission);
    if (operation === 'admit' && !preparation.complete) fail();
    const records = operation === 'prepare' ? preparation : admission;
    if (records.fence || records.send || records.reply || records.complete || operation === 'prepare' && admission.fence) fail();
    const requestBytes = operation === 'prepare' ? ready.requestBytes : info.bytes;
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const fence = { version: 1, task: req.task, nonce: info.nonce, intentFingerprint: claim.intentFingerprint,
      requestHash: info.requestHash, configHash: ctx.configHash, recordedAt: now(),
      ...(operation === 'admit' ? { preparationHash: digest(JSON.stringify(preparation)) } : {}) };
    try {
      await writeRecord(locks, sendClaimName(req.task, operation), fence);
      const send = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), requestHash: info.requestHash, requestBytes: info.requestBytes, recordedAt: now() };
      await writeRecord(directory, `${operation}-send.json`, send); await release();
      const response = checkedReply(await sendRequest({ operation, requestBytes, requestHash: info.requestHash,
        transport: structuredClone(ctx.transport) }), claim, operation);
      if (!same(await taskClaim(ctx, req), claim) || !same((await readyIntent(ctx, claim)).intent, ready.intent)) fail();
      const freshPreparation = await dispatchRecords(ctx, claim, true), freshAdmission = await dispatchRecords(ctx, claim, true, 'admit', freshPreparation);
      await validateControllerTail(ctx, claim, freshAdmission);
      const current = operation === 'prepare' ? freshPreparation : freshAdmission;
      if (!same(current.fence, fence) || !same(current.send, send) || current.reply || current.complete
        || operation === 'admit' && !same(freshPreparation, preparation) || operation === 'prepare' && freshAdmission.fence) fail();
      await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity);
      const reply = { version: 1, task: req.task, sendHash: digest(JSON.stringify(send)), response, recordedAt: now() };
      await writeRecord(directory, `${operation}-reply.json`, reply);
      await writeRecord(directory, `${operation}-complete.json`, { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { task: req.task, nonce: info.nonce, executionHost: claim.executionHost, operation, dispatch: 'ACKNOWLEDGED',
        remoteState: 'UNVERIFIED', ...(operation === 'prepare' ? { admissionRequired: true } : { reviewRequired: true }), accepted: false };
    } catch { throw new ControllerIntentError('DISPATCH_UNKNOWN'); }
  })));
}
export const dispatchControllerPreparation = (input, options) => dispatchController(input, options, 'prepare');
export const dispatchControllerAdmission = (input, options) => dispatchController(input, options, 'admit');
export async function inspectControllerIntent(input, options) {
  const req = queryInput(input, false);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const claim = await taskClaim(ctx, req), present = await bundlePresent(ctx, req.task);
    let localIntent = 'INCOMPLETE';
    if (present) { try { await readyIntent(ctx, claim); localIntent = 'READY'; } catch { localIntent = 'UNVERIFIED'; } }
    const records = await dispatchRecords(ctx, claim, present), admission = await dispatchRecords(ctx, claim, present, 'admit', records);
    const collection = await collectionRecords(ctx, claim, present, admission), review = await reviewRecords(ctx, claim, present, collection);
    const revision = await controllerRevisionRecords(ctx, claim, present, collection);
    const revisionAdmission = await controllerRevisionAdmissionRecords(ctx, claim, present, revision);
    const revisionResults = await controllerRevisionResults(ctx, claim, present, collection, revision, revisionAdmission);
    const initialCleanup = await reviewCleanupRecords(ctx, claim, present, collection, review, false);
    const revisionCleanup = await reviewCleanupRecords(ctx, claim, present, revisionResults.collection, revisionResults.review, true);
    const remoteCleanup = await remoteCleanupRecords(ctx, claim, present, collection, review, false);
    const revisionRemoteCleanup = await remoteCleanupRecords(ctx, claim, present, revisionResults.collection, revisionResults.review, true);
    await rootMatches(ctx);
    return { task: claim.task, preparationNonce: claim.preparationNonce, admissionNonce: claim.admissionNonce, fingerprint: claim.intentFingerprint,
      controllerHost: claim.controllerHost, executionHost: claim.executionHost, localIntent,
      preparationDispatch: records.complete ? 'ACKNOWLEDGED' : records.reply ? 'REPLY_RECORDED' : records.send ? 'SEND_RECORDED' : records.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED',
      admissionDispatch: admission.complete ? 'ACKNOWLEDGED' : admission.reply ? 'REPLY_RECORDED' : admission.send ? 'SEND_RECORDED' : admission.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED',
      collectionDispatch: collection.complete ? 'ACKNOWLEDGED' : collection.reply ? 'REPLY_RECORDED' : collection.result ? 'RESULT_RECORDED' : collection.send ? 'SEND_RECORDED' : collection.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED',
      reviewHandoff: review.complete ? 'ACKNOWLEDGED' : review.reply ? 'REPLY_RECORDED' : review.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED',
      reviewCleanup: cleanupStage(initialCleanup), remoteCleanupDispatch: collectionStage(remoteCleanup),
      ...(collection.complete ? { initialResultFingerprint: collection.result.fingerprint } : {}),
      firstRevision: revision.candidate ? { attempt: revision.candidate.attempt, preparationNonce: revision.candidate.preparationNonce,
        admissionNonce: revision.candidate.admissionNonce, fingerprint: revision.candidate.revisionFingerprint,
        localIntent: revision.complete ? 'READY' : 'INCOMPLETE',
        preparationDispatch: revision.done ? 'ACKNOWLEDGED' : revision.reply ? 'REPLY_RECORDED' : revision.send ? 'SEND_RECORDED' : revision.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED',
        admissionDispatch: revisionAdmission.done ? 'ACKNOWLEDGED' : revisionAdmission.reply ? 'REPLY_RECORDED' : revisionAdmission.send ? 'SEND_RECORDED' : revisionAdmission.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED',
        collectionDispatch: collectionStage(revisionResults.collection), reviewHandoff: reviewStage(revisionResults.review),
        reviewCleanup: cleanupStage(revisionCleanup), remoteCleanupDispatch: collectionStage(revisionRemoteCleanup),
        ...(revisionResults.collection.complete ? { resultFingerprint: revisionResults.collection.result.fingerprint } : {}) } : null,
      remoteState: 'UNVERIFIED', accepted: false, recovery: 'INSPECT_ONLY' };
  }));
}

// INITIAL result only. All expected remote identity derives from the frozen
// local intent/source, never from a returned binding or a guessed latest task.
function initialBinding(claim, source) {
  const original = validateSourceSnapshot(source);
  return { task: claim.task, attempt: null, nonce: claim.admissionNonce, host: claim.executionHost,
    sourceFingerprint: claim.sourceFingerprint, sourceHead: source.head.oid, sourceTree: original.baselineTree, base: claim.base };
}
function collectionRequest(claim) {
  return JSON.stringify({ task: claim.task, expectedHost: claim.executionHost, expectedNonce: claim.admissionNonce });
}
async function stageFence(ctx, claim, operation) {
  const fence = await readJSON(join(ctx.rootPath, '.locks', sendClaimName(claim.task, operation)), true);
  if (fence && (!keys(fence, ['version', 'task', 'intentFingerprint', 'configHash', 'prerequisiteHash', 'recordedAt'])
    || fence.version !== 1 || fence.task !== claim.task || fence.intentFingerprint !== claim.intentFingerprint
    || fence.configHash !== ctx.configHash || !hash(fence.prerequisiteHash) || !time(fence.recordedAt))) fail();
  return fence;
}
async function collectionRecords(ctx, claim, present, admission, revision = null) {
  const operation = revision ? 'revision-collect' : 'collect', fence = await stageFence(ctx, claim, operation), directory = join(ctx.rootPath, claim.task);
  const send = present ? await readJSON(join(directory, `${operation}-send.json`), true) : null;
  const bytes = present ? await readBytes(join(directory, `${operation}-result.json`), RESULT_LIMITS.envelope + 1, true) : null;
  const reply = present ? await readJSON(join(directory, `${operation}-reply.json`), true) : null;
  const complete = present ? await readJSON(join(directory, `${operation}-complete.json`), true) : null;
  if (revision && !revision.candidate && (fence || send || bytes || reply || complete)) fail();
  let result = null;
  if (!fence) { if (send || bytes || reply || complete) fail(); return { fence, send, result, reply, complete }; }
  if (!send) { if (bytes || reply || complete) fail(); return { fence, send, result, reply, complete }; }
  const request = revision ? revisionCollectionRequest(claim, revision.candidate) : collectionRequest(claim);
  if (!(revision ? admission?.done : admission?.complete) || fence.prerequisiteHash !== (revision ? revisionAdmissionHash(revision.candidate, admission) : digest(JSON.stringify(admission)))
    || !keys(send, ['version', 'task', 'fenceHash', 'requestHash', 'requestBytes', 'recordedAt']) || send.version !== 1 || send.task !== claim.task
    || send.fenceHash !== digest(JSON.stringify(fence)) || send.requestHash !== digest(request) || send.requestBytes !== Buffer.byteLength(request) || !time(send.recordedAt)) fail();
  if (bytes) {
    const ready = await readyIntent(ctx, claim);
    result = validateRemoteResult(JSON.parse(bytes.toString('utf8')), revision
      ? { binding: revisionBinding(claim, ready.source, revision.candidate), origin: ready.source, previous: revision.initial.result }
      : { binding: initialBinding(claim, ready.source), origin: ready.source }).envelope;
    if (!bytes.equals(Buffer.from(JSON.stringify(result) + '\n'))) fail();
  }
  if (reply && (!result || !keys(reply, ['version', 'task', 'sendHash', 'resultHash', 'resultBytes', 'resultFingerprint', 'recordedAt'])
    || reply.version !== 1 || reply.task !== claim.task || reply.sendHash !== digest(JSON.stringify(send))
    || reply.resultHash !== digest(bytes) || reply.resultBytes !== bytes.length || reply.resultFingerprint !== result.fingerprint || !time(reply.recordedAt))) fail();
  if (complete && (!reply || !keys(complete, ['version', 'task', 'replyHash', 'recordedAt']) || complete.version !== 1 || complete.task !== claim.task
    || complete.replyHash !== digest(JSON.stringify(reply)) || !time(complete.recordedAt))) fail();
  return { fence, send, result, reply, complete };
}
// Full envelopes are validated on every read. Commit to their sealed fingerprint
// and reply's exact byte hash/size, without repeatedly stringifying 101 MiB data.
function collectionProjection(collection) {
  const { fence, send, result, reply, complete } = collection;
  return { fence, send, resultFingerprint: result?.fingerprint ?? null, reply, complete };
}
const collectionHash = collection => digest(JSON.stringify(collectionProjection(collection)));
async function reviewRecords(ctx, claim, present, collection, operation = 'review') {
  const fence = await stageFence(ctx, claim, operation), directory = join(ctx.rootPath, claim.task);
  const reply = present ? await readJSON(join(directory, `${operation}-reply.json`), true) : null;
  const complete = present ? await readJSON(join(directory, `${operation}-complete.json`), true) : null;
  if (!fence) { if (reply || complete) fail(); return { fence, reply, complete }; }
  // Claim alone survives bundle loss; a retained reply requires the full prefix.
  if (reply && (!collection.complete || fence.prerequisiteHash !== collectionHash(collection)
    || !keys(reply, ['version', 'task', 'fenceHash', 'resultFingerprint', 'mirror', 'identity', 'sourceState', 'recordedAt'])
    || reply.version !== 1 || reply.task !== claim.task || reply.fenceHash !== digest(JSON.stringify(fence))
    || reply.resultFingerprint !== collection.result.fingerprint || reply.mirror !== join(ctx.mirrorRoot, reviewMirrorName(claim.task, collection.result.fingerprint))
    || !keys(reply.identity, ['device', 'inode', 'materialization']) || !validIdentity({ device: reply.identity.device, inode: reply.identity.inode })
    || !isUUID(reply.identity.materialization) || !['UNCHANGED', 'DRIFTED'].includes(reply.sourceState) || !time(reply.recordedAt))) fail();
  if (complete && (!reply || !keys(complete, ['version', 'task', 'replyHash', 'recordedAt']) || complete.version !== 1 || complete.task !== claim.task
    || complete.replyHash !== digest(JSON.stringify(reply)) || !time(complete.recordedAt))) fail();
  return { fence, reply, complete };
}
async function resultContext(ctx, req) {
  const claim = await taskClaim(ctx, req), { intent, source } = await readyIntent(ctx, claim), ready = { intent, source };
  const preparation = await dispatchRecords(ctx, claim, true), admission = await dispatchRecords(ctx, claim, true, 'admit', preparation);
  if (!admission.complete) fail();
  const collection = await collectionRecords(ctx, claim, true, admission), review = await reviewRecords(ctx, claim, true, collection);
  await reviewCleanupRecords(ctx, claim, true, collection, review, false);
  await remoteCleanupRecords(ctx, claim, true, collection, review, false);
  return { claim, ready, preparation, admission, collection, review };
}
const resultContextProjection = state => ({ claim: state.claim, intentFingerprint: state.ready.intent.fingerprint, sourceFingerprint: state.ready.source.fingerprint,
  preparation: state.preparation, admission: state.admission, collection: collectionProjection(state.collection), review: state.review });
async function unchangedResultContext(ctx, req, before) {
  const current = await resultContext(ctx, req);
  if (!same(resultContextProjection(current), resultContextProjection(before))) fail();
  await rootMatches(ctx); await originMatches(ctx, before.ready.intent.originIdentity);
}
export async function dispatchControllerCollection(input, options) {
  const req = queryInput(input, true), sendRequest = options?.send, guard = options?.guard;
  if (typeof sendRequest !== 'function') throw new ControllerIntentError('INVALID_INPUT');
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    const fencePath = join(ctx.rootPath, '.locks', sendClaimName(req.task, 'collect'));
    if (await exists(fencePath)) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await resultContext(ctx, req), { claim, ready, admission } = before;
    if (before.review.fence) fail();
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const requestBytes = collectionRequest(claim), requestHash = digest(requestBytes), directory = join(ctx.rootPath, req.task);
    const fence = { version: 1, task: req.task, intentFingerprint: claim.intentFingerprint, configHash: ctx.configHash,
      prerequisiteHash: digest(JSON.stringify(admission)), recordedAt: now() };
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), sendClaimName(req.task, 'collect'), fence);
      const send = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), requestHash, requestBytes: Buffer.byteLength(requestBytes), recordedAt: now() };
      await writeRecord(directory, 'collect-send.json', send); await release();
      const response = await sendRequest({ operation: 'collect', requestBytes, requestHash, transport: structuredClone(ctx.transport) });
      if (!keys(response, ['requestHash', 'result']) || response.requestHash !== requestHash) fail();
      const result = validateRemoteResult(response.result, { binding: initialBinding(claim, ready.source), origin: ready.source }).envelope;
      const expected = { ...before, collection: { fence, send, result: null, reply: null, complete: null } };
      await unchangedResultContext(ctx, req, expected);
      const text = JSON.stringify(result) + '\n';
      await writeRecord(directory, 'collect-result.json', text, RESULT_LIMITS.envelope + 1);
      const reply = { version: 1, task: req.task, sendHash: digest(JSON.stringify(send)), resultHash: digest(text), resultBytes: Buffer.byteLength(text),
        resultFingerprint: result.fingerprint, recordedAt: now() };
      await writeRecord(directory, 'collect-reply.json', reply);
      await writeRecord(directory, 'collect-complete.json', { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { task: req.task, nonce: claim.admissionNonce, executionHost: claim.executionHost, operation: 'collect', dispatch: 'ACKNOWLEDGED',
        resultFingerprint: result.fingerprint, remoteState: 'UNVERIFIED', accepted: false, reviewRequired: true };
    } catch { throw new ControllerIntentError('DISPATCH_UNKNOWN'); }
  })));
}
// Caller must retain BOTH fingerprints independently: local intent versus result.
// A historical retained envelope is not a fresh remote liveness/cleanup proof.
function resultInput(input) {
  if (!keys(input, ['task', 'expectedHost', 'expectedFingerprint', 'expectedResultFingerprint']) || !hash(input.expectedResultFingerprint)) throw new ControllerIntentError('INVALID_INPUT');
  const { expectedResultFingerprint, ...query } = input;
  return { ...queryInput(query, true), expectedResultFingerprint };
}
export async function readControllerInitialResult(input, options) {
  const req = resultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await resultContext(ctx, req);
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedResultFingerprint) fail();
    await rootMatches(ctx); await originMatches(ctx, state.ready.intent.originIdentity);
    return { result: state.collection.result, binding: initialBinding(state.claim, state.ready.source), origin: state.ready.source,
      originIdentity: state.ready.intent.originIdentity, remoteState: 'UNVERIFIED', accepted: false, reviewRequired: true };
  }));
}
export async function readControllerInitialPlan(input, options) {
  const req = resultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await resultContext(ctx, req);
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedResultFingerprint) fail();
    await rootMatches(ctx); await originMatches(ctx, state.ready.intent.originIdentity);
    return { environment: state.ready.intent.plan.environment };
  }));
}
// Historical retained handoff, NOT current mirror existence or cleanup authority.
export async function readControllerInitialReview(input, options) {
  const req = resultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await resultContext(ctx, req);
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedResultFingerprint || !state.review.complete) fail();
    await rootMatches(ctx); await originMatches(ctx, state.ready.intent.originIdentity);
    return { mirror: state.review.reply.mirror, mirrorIdentity: state.review.reply.identity, sourceState: state.review.reply.sourceState,
      resultFingerprint: state.collection.result.fingerprint, remoteState: 'UNVERIFIED', accepted: false };
  }));
}
export async function materializeControllerInitialReview(input, options) {
  const req = resultInput(input), guard = options?.guard;
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    if (await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'review')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await resultContext(ctx, req), { claim, ready, collection } = before;
    if (!collection.complete || collection.result.fingerprint !== req.expectedResultFingerprint) fail();
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const fence = { version: 1, task: req.task, intentFingerprint: claim.intentFingerprint, configHash: ctx.configHash,
      prerequisiteHash: collectionHash(collection), recordedAt: now() }, directory = join(ctx.rootPath, req.task);
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), sendClaimName(req.task, 'review'), fence); await release();
      const review = await importRemoteResult(collection.result, { binding: initialBinding(claim, ready.source), origin: ready.source,
        repo: ready.intent.originIdentity.path, originIdentity: ready.intent.originIdentity, runtime: ctx.runtime, mirrorRoot: ctx.mirrorRoot });
      await unchangedResultContext(ctx, req, { ...before, review: { fence, reply: null, complete: null } });
      const reply = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), resultFingerprint: collection.result.fingerprint,
        mirror: review.mirror, identity: review.mirrorIdentity, sourceState: review.sourceState, recordedAt: now() };
      await writeRecord(directory, 'review-reply.json', reply);
      await writeRecord(directory, 'review-complete.json', { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { ...review, handoff: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED' };
    } catch { throw new ControllerIntentError('REVIEW_UNKNOWN'); }
  })));
}

const revisionClaimName = task => `controller-revision-${task}.json`;
function revisionPlan(plan, environment) {
  if (!keys(plan, ['backend', 'model', 'thinking', 'brief']) || !['pi', 'claude'].includes(plan.backend)
    || typeof plan.model !== 'string' || plan.model.length > 256 || typeof plan.thinking !== 'string' || plan.thinking.length > 16
    || typeof plan.brief !== 'string' || !plan.brief.trim() || plan.brief.length > 32000) throw new ControllerIntentError('INVALID_INPUT');
  try { validateInput({ ...plan, repo: '/controller-origin', environment, checks: [] }); }
  catch { throw new ControllerIntentError('INVALID_INPUT'); }
  return { backend: plan.backend, model: plan.model, thinking: plan.thinking, brief: plan.brief };
}
function revisionRequest(intent) {
  return JSON.stringify({ task: intent.task, attempt: intent.attempt, nonce: intent.preparationNonce, expectedHost: intent.executionHost,
    expectedNonce: intent.previousNonce, expectedFingerprint: intent.previousFingerprint, plan: intent.plan });
}
function revisionCreateInput(input) {
  if (!keys(input, ['task', 'expectedHost', 'expectedFingerprint', 'expectedResultFingerprint', 'attempt', 'preparationNonce', 'admissionNonce', 'plan'])
    || !isUUID(input.attempt) || !isUUID(input.preparationNonce) || !isUUID(input.admissionNonce)) throw new ControllerIntentError('INVALID_INPUT');
  const { attempt, preparationNonce, admissionNonce, plan, ...query } = input;
  return { ...resultInput(query), attempt, preparationNonce, admissionNonce, plan: revisionPlan(plan, 'implementation') };
}
function revisionDispatchInput(input) {
  if (!keys(input, ['task', 'expectedHost', 'expectedFingerprint', 'expectedResultFingerprint', 'attempt', 'expectedRevisionFingerprint'])
    || !isUUID(input.attempt) || !hash(input.expectedRevisionFingerprint)) throw new ControllerIntentError('INVALID_INPUT');
  const { attempt, expectedRevisionFingerprint, ...query } = input;
  return { ...resultInput(query), attempt, expectedRevisionFingerprint };
}
function validateControllerCandidate(candidate, claim) {
  if (!keys(candidate, ['version', 'task', 'attempt', 'preparationNonce', 'admissionNonce', 'intentFingerprint', 'revisionFingerprint', 'configHash',
    'collectionHash', 'previousNonce', 'previousFingerprint', 'requestHash', 'requestBytes', 'recordedAt']) || candidate.version !== 1 || candidate.task !== claim.task
    || !isUUID(candidate.attempt) || !isUUID(candidate.preparationNonce) || !isUUID(candidate.admissionNonce)
    || new Set([claim.task, claim.preparationNonce, claim.admissionNonce, candidate.attempt, candidate.preparationNonce, candidate.admissionNonce]).size !== 6
    || candidate.intentFingerprint !== claim.intentFingerprint || candidate.configHash !== claim.configHash || candidate.previousNonce !== claim.admissionNonce
    || !['revisionFingerprint', 'collectionHash', 'previousFingerprint', 'requestHash'].every(k => hash(candidate[k]))
    || !Number.isSafeInteger(candidate.requestBytes) || candidate.requestBytes < 1 || candidate.requestBytes > CONTROLLER_LIMITS.control || !time(candidate.recordedAt)) fail();
}
function checkedRevisionPreparation(value, candidate, claim) {
  if (!keys(value, ['requestHash', 'result']) || value.requestHash !== candidate.requestHash) fail();
  const r = value.result;
  if (!keys(r, ['task', 'attempt', 'nonce', 'previousNonce', 'executionHost', 'revisionPreparation', 'accepted', 'admissionRequired', 'workerAdmitted'])
    || r.task !== claim.task || r.attempt !== candidate.attempt || r.nonce !== candidate.preparationNonce || r.previousNonce !== candidate.previousNonce
    || !sameHost(r.executionHost, claim.executionHost) || r.revisionPreparation !== 'PREPARED' || r.accepted !== false
    || r.admissionRequired !== true || r.workerAdmitted !== false) fail();
  return { requestHash: value.requestHash, result: { task: r.task, attempt: r.attempt, nonce: r.nonce, previousNonce: r.previousNonce,
    executionHost: host(r.executionHost), revisionPreparation: 'PREPARED', accepted: false, admissionRequired: true, workerAdmitted: false } };
}
async function controllerRevisionRecords(ctx, claim, present, collection) {
  const directory = join(ctx.rootPath, claim.task), candidate = await readJSON(join(ctx.rootPath, '.locks', revisionClaimName(claim.task)), true);
  const intent = present ? await readJSON(join(directory, 'revision-intent.json'), true) : null;
  const complete = present ? await readJSON(join(directory, 'revision-intent-complete.json'), true) : null;
  const fence = await stageFence(ctx, claim, 'revision-prepare');
  const send = present ? await readJSON(join(directory, 'revision-prepare-send.json'), true) : null;
  const reply = present ? await readJSON(join(directory, 'revision-prepare-reply.json'), true) : null;
  const done = present ? await readJSON(join(directory, 'revision-prepare-complete.json'), true) : null;
  if (!candidate) { if (intent || complete || fence || send || reply || done) fail(); return { candidate, intent, complete, fence, send, reply, done }; }
  validateControllerCandidate(candidate, claim);
  // A cleanup send fence closes controller-side source evolution permanently,
  // even when its mutable bundle/reply is lost. No candidate can coexist with it.
  if (await exists(join(ctx.rootPath, '.locks', sendClaimName(claim.task, 'remote-cleanup')))) fail();
  if (intent) {
    if (!collection.complete || collectionHash(collection) !== candidate.collectionHash || collection.result.fingerprint !== candidate.previousFingerprint
      || !keys(intent, ['version', 'task', 'attempt', 'preparationNonce', 'admissionNonce', 'originalIntentFingerprint', 'collectionHash', 'previousNonce',
        'previousFingerprint', 'executionHost', 'plan', 'requestHash', 'requestBytes', 'recordedAt', 'fingerprint']) || intent.version !== 1
      || intent.task !== claim.task || intent.attempt !== candidate.attempt || intent.preparationNonce !== candidate.preparationNonce || intent.admissionNonce !== candidate.admissionNonce
      || intent.originalIntentFingerprint !== claim.intentFingerprint || intent.collectionHash !== candidate.collectionHash || intent.previousNonce !== candidate.previousNonce
      || intent.previousFingerprint !== candidate.previousFingerprint || !sameHost(intent.executionHost, claim.executionHost)
      || intent.requestHash !== candidate.requestHash || intent.requestBytes !== candidate.requestBytes || !time(intent.recordedAt)
      || intent.fingerprint !== candidate.revisionFingerprint || intentHash(intent) !== intent.fingerprint) fail();
    revisionPlan(intent.plan, 'implementation');
    const bytes = revisionRequest(intent);
    if (digest(bytes) !== candidate.requestHash || Buffer.byteLength(bytes) !== candidate.requestBytes) fail();
  }
  if (complete) {
    if (!intent || !keys(complete, ['version', 'task', 'attempt', 'candidateHash', 'revisionFingerprint', 'recordedAt']) || complete.version !== 1
      || complete.task !== claim.task || complete.attempt !== candidate.attempt || complete.candidateHash !== digest(JSON.stringify(candidate))
      || complete.revisionFingerprint !== candidate.revisionFingerprint || !time(complete.recordedAt)) fail();
    await assertRevisionAttempt(ctx.lockRuntime, candidate.attempt);
    await assertNonceReservation(ctx.lockRuntime, candidate.preparationNonce); await assertNonceReservation(ctx.lockRuntime, candidate.admissionNonce);
  }
  if (!fence) { if (send || reply || done) fail(); }
  else if (!send) { if (reply || done) fail(); }
  else {
    if (!complete || fence.prerequisiteHash !== digest(JSON.stringify({ candidate, intent, complete }))
      || !keys(send, ['version', 'task', 'fenceHash', 'requestHash', 'requestBytes', 'recordedAt']) || send.version !== 1 || send.task !== claim.task
      || send.fenceHash !== digest(JSON.stringify(fence)) || send.requestHash !== candidate.requestHash || send.requestBytes !== candidate.requestBytes || !time(send.recordedAt)) fail();
    if (reply) {
      if (!keys(reply, ['version', 'task', 'sendHash', 'response', 'recordedAt']) || reply.version !== 1 || reply.task !== claim.task
        || reply.sendHash !== digest(JSON.stringify(send)) || !time(reply.recordedAt)) fail();
      checkedRevisionPreparation(reply.response, candidate, claim);
    }
    if (done && (!reply || !keys(done, ['version', 'task', 'replyHash', 'recordedAt']) || done.version !== 1 || done.task !== claim.task
      || done.replyHash !== digest(JSON.stringify(reply)) || !time(done.recordedAt))) fail();
  }
  return { candidate, intent, complete, fence, send, reply, done };
}
function revisionAdmissionInfo(candidate, claim) {
  const bytes = JSON.stringify({ task: claim.task, attempt: candidate.attempt, nonce: candidate.admissionNonce, expectedHost: claim.executionHost,
    expectedPreparationNonce: candidate.preparationNonce, expectedFingerprint: candidate.previousFingerprint });
  return { bytes, requestHash: digest(bytes), requestBytes: Buffer.byteLength(bytes) };
}
function checkedRevisionAdmission(value, candidate, claim) {
  const info = revisionAdmissionInfo(candidate, claim);
  if (!keys(value, ['requestHash', 'result']) || value.requestHash !== info.requestHash) fail();
  const r = value.result;
  if (!keys(r, ['task', 'attempt', 'nonce', 'executionHost', 'admission', 'phase', 'id', 'exitCode', 'accepted', 'reviewRequired'],
    ['task', 'attempt', 'nonce', 'executionHost', 'admission', 'phase', 'id', 'accepted', 'reviewRequired'])
    || r.task !== claim.task || r.attempt !== candidate.attempt || r.nonce !== candidate.admissionNonce || !sameHost(r.executionHost, claim.executionHost)
    || r.admission !== 'CONFIRMED' || !['QUEUED', 'RUNNING', 'PAUSED', 'EXITED'].includes(r.phase) || !Number.isSafeInteger(r.id) || r.id < 0
    || r.exitCode !== undefined && (r.phase !== 'EXITED' || !Number.isSafeInteger(r.exitCode))
    || r.accepted !== false || r.reviewRequired !== true) fail();
  return { requestHash: value.requestHash, result: { task: r.task, attempt: r.attempt, nonce: r.nonce, executionHost: host(r.executionHost),
    admission: 'CONFIRMED', phase: r.phase, id: r.id, ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }), accepted: false, reviewRequired: true } };
}
async function controllerRevisionAdmissionRecords(ctx, claim, present, preparation) {
  const fence = await stageFence(ctx, claim, 'revision-admit'), directory = join(ctx.rootPath, claim.task);
  const send = present ? await readJSON(join(directory, 'revision-admit-send.json'), true) : null;
  const reply = present ? await readJSON(join(directory, 'revision-admit-reply.json'), true) : null;
  const done = present ? await readJSON(join(directory, 'revision-admit-complete.json'), true) : null;
  if (!preparation.candidate && (fence || send || reply || done)) fail();
  if (!fence) { if (send || reply || done) fail(); return { fence, send, reply, done }; }
  if (!send) { if (reply || done) fail(); return { fence, send, reply, done }; }
  const { candidate } = preparation, info = revisionAdmissionInfo(candidate, claim);
  if (!preparation.done || fence.prerequisiteHash !== digest(JSON.stringify(preparation))
    || !keys(send, ['version', 'task', 'fenceHash', 'requestHash', 'requestBytes', 'recordedAt']) || send.version !== 1 || send.task !== claim.task
    || send.fenceHash !== digest(JSON.stringify(fence)) || send.requestHash !== info.requestHash || send.requestBytes !== info.requestBytes || !time(send.recordedAt)) fail();
  if (reply) {
    if (!keys(reply, ['version', 'task', 'sendHash', 'response', 'recordedAt']) || reply.version !== 1 || reply.task !== claim.task
      || reply.sendHash !== digest(JSON.stringify(send)) || !time(reply.recordedAt)) fail();
    checkedRevisionAdmission(reply.response, candidate, claim);
  }
  if (done && (!reply || !keys(done, ['version', 'task', 'replyHash', 'recordedAt']) || done.version !== 1 || done.task !== claim.task
    || done.replyHash !== digest(JSON.stringify(reply)) || !time(done.recordedAt))) fail();
  return { fence, send, reply, done };
}
export async function createControllerRevisionIntent(input, options) {
  const req = revisionCreateInput(input), guard = options?.guard;
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    if (await exists(join(ctx.rootPath, '.locks', revisionClaimName(req.task)))
      || await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'remote-cleanup')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await resultContext(ctx, req), { claim, ready, collection } = before;
    const existing = await controllerRevisionRecords(ctx, claim, true, collection);
    const existingAdmission = await controllerRevisionAdmissionRecords(ctx, claim, true, existing);
    await controllerRevisionResults(ctx, claim, true, collection, existing, existingAdmission);
    if (!collection.complete || collection.result.fingerprint !== req.expectedResultFingerprint
      || new Set([claim.task, claim.preparationNonce, claim.admissionNonce, req.attempt, req.preparationNonce, req.admissionNonce]).size !== 6) fail();
    const plan = revisionPlan(req.plan, ready.intent.plan.environment);
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const intent = { version: 1, task: req.task, attempt: req.attempt, preparationNonce: req.preparationNonce, admissionNonce: req.admissionNonce,
      originalIntentFingerprint: claim.intentFingerprint, collectionHash: collectionHash(collection), previousNonce: claim.admissionNonce,
      previousFingerprint: collection.result.fingerprint, executionHost: claim.executionHost, plan, requestHash: '', requestBytes: 0, recordedAt: now() };
    const bytes = revisionRequest(intent); intent.requestHash = digest(bytes); intent.requestBytes = Buffer.byteLength(bytes);
    if (intent.requestBytes > CONTROLLER_LIMITS.control) fail(); intent.fingerprint = intentHash(intent);
    const candidate = { version: 1, task: req.task, attempt: req.attempt, preparationNonce: req.preparationNonce, admissionNonce: req.admissionNonce,
      intentFingerprint: claim.intentFingerprint, revisionFingerprint: intent.fingerprint, configHash: claim.configHash, collectionHash: intent.collectionHash,
      previousNonce: intent.previousNonce, previousFingerprint: intent.previousFingerprint, requestHash: intent.requestHash, requestBytes: intent.requestBytes, recordedAt: now() };
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), revisionClaimName(req.task), candidate);
      await reserveRevisionAttempt(ctx.lockRuntime, req.attempt);
      await reserveAdmissionNonce(ctx.lockRuntime, req.preparationNonce); await reserveAdmissionNonce(ctx.lockRuntime, req.admissionNonce);
      await writeRecord(join(ctx.rootPath, req.task), 'revision-intent.json', intent); await release();
      await unchangedResultContext(ctx, req, before);
      const current = await controllerRevisionRecords(ctx, claim, true, collection);
      const currentAdmission = await controllerRevisionAdmissionRecords(ctx, claim, true, current);
      const currentResults = await controllerRevisionResults(ctx, claim, true, collection, current, currentAdmission);
      if (!same(current, { candidate, intent, complete: null, fence: null, send: null, reply: null, done: null })
        || currentAdmission.fence || currentResults.collection.fence || currentResults.review.fence) fail();
      await assertRevisionAttempt(ctx.lockRuntime, req.attempt);
      await assertNonceReservation(ctx.lockRuntime, req.preparationNonce); await assertNonceReservation(ctx.lockRuntime, req.admissionNonce);
      await writeRecord(join(ctx.rootPath, req.task), 'revision-intent-complete.json', { version: 1, task: req.task, attempt: req.attempt,
        candidateHash: digest(JSON.stringify(candidate)), revisionFingerprint: intent.fingerprint, recordedAt: now() });
      return { task: req.task, attempt: req.attempt, preparationNonce: req.preparationNonce, admissionNonce: req.admissionNonce,
        revisionFingerprint: intent.fingerprint, previousFingerprint: intent.previousFingerprint, executionHost: claim.executionHost,
        localIntent: 'READY', remoteState: 'UNVERIFIED', accepted: false };
    } catch { throw new ControllerIntentError('LOCAL_REVISION_UNKNOWN'); }
  })));
}
async function dispatchControllerRevision(input, options, operation) {
  const req = revisionDispatchInput(input), sendRequest = options?.send, guard = options?.guard, admitting = operation === 'revision-admit';
  if (typeof sendRequest !== 'function') throw new ControllerIntentError('INVALID_INPUT');
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    if (await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, operation)))
      || !admitting && await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'revision-admit')))
      || await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'revision-collect')))
      || await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'revision-review')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await resultContext(ctx, req), { claim, ready, collection } = before;
    const preparation = await controllerRevisionRecords(ctx, claim, true, collection), { candidate, intent, complete } = preparation;
    const admission = await controllerRevisionAdmissionRecords(ctx, claim, true, preparation);
    const results = await controllerRevisionResults(ctx, claim, true, collection, preparation, admission);
    if (!complete || candidate.attempt !== req.attempt || candidate.revisionFingerprint !== req.expectedRevisionFingerprint
      || candidate.previousFingerprint !== req.expectedResultFingerprint || admitting && !preparation.done) fail();
    const info = admitting ? revisionAdmissionInfo(candidate, claim) : { bytes: revisionRequest(intent), requestHash: candidate.requestHash, requestBytes: candidate.requestBytes };
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const fence = { version: 1, task: req.task, intentFingerprint: claim.intentFingerprint, configHash: ctx.configHash,
      prerequisiteHash: digest(JSON.stringify(admitting ? preparation : { candidate, intent, complete })), recordedAt: now() }, directory = join(ctx.rootPath, req.task);
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), sendClaimName(req.task, operation), fence);
      const send = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), requestHash: info.requestHash,
        requestBytes: info.requestBytes, recordedAt: now() };
      await writeRecord(directory, `${operation}-send.json`, send); await release();
      const response = (admitting ? checkedRevisionAdmission : checkedRevisionPreparation)(await sendRequest({ operation, requestBytes: info.bytes,
        requestHash: info.requestHash, transport: structuredClone(ctx.transport) }), candidate, claim);
      await unchangedResultContext(ctx, req, before);
      const freshPreparation = await controllerRevisionRecords(ctx, claim, true, collection);
      const freshAdmission = await controllerRevisionAdmissionRecords(ctx, claim, true, freshPreparation);
      if (!same(await controllerRevisionResults(ctx, claim, true, collection, freshPreparation, freshAdmission), results)) fail();
      if (admitting ? !same(freshPreparation, preparation) || !same(freshAdmission, { ...admission, fence, send })
        : !same(freshPreparation, { ...preparation, fence, send }) || !same(freshAdmission, admission)) fail();
      const reply = { version: 1, task: req.task, sendHash: digest(JSON.stringify(send)), response, recordedAt: now() };
      await writeRecord(directory, `${operation}-reply.json`, reply);
      await writeRecord(directory, `${operation}-complete.json`, { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { task: req.task, attempt: candidate.attempt, nonce: admitting ? candidate.admissionNonce : candidate.preparationNonce,
        ...(!admitting ? { admissionNonce: candidate.admissionNonce } : {}), executionHost: claim.executionHost, operation, dispatch: 'ACKNOWLEDGED',
        remoteState: 'UNVERIFIED', accepted: false, ...(admitting ? { reviewRequired: true } : { admissionRequired: true }) };
    } catch { throw new ControllerIntentError('DISPATCH_UNKNOWN'); }
  })));
}
export const dispatchControllerRevisionPreparation = (input, options) => dispatchControllerRevision(input, options, 'revision-prepare');
export const dispatchControllerRevisionAdmission = (input, options) => dispatchControllerRevision(input, options, 'revision-admit');

// INITIAL and FIRST result operations share bounded record mechanics, never
// authority: separate operation fences/files and independently derived bindings.
const collectionStage = records => records.complete ? 'ACKNOWLEDGED' : records.reply ? 'REPLY_RECORDED' : records.result ? 'RESULT_RECORDED'
  : records.send ? 'SEND_RECORDED' : records.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED';
const reviewStage = records => records.complete ? 'ACKNOWLEDGED' : records.reply ? 'REPLY_RECORDED' : records.fence ? 'CLAIM_RECORDED' : 'NOT_CLAIMED';
const revisionAdmissionHash = (candidate, admission) => digest(JSON.stringify({ candidate, admission }));
function revisionBinding(claim, source, candidate) {
  return { ...initialBinding(claim, source), attempt: candidate.attempt, nonce: candidate.admissionNonce,
    revision: { preparationNonce: candidate.preparationNonce, previousNonce: candidate.previousNonce, previousFingerprint: candidate.previousFingerprint } };
}
function revisionCollectionRequest(claim, candidate) {
  return JSON.stringify({ task: claim.task, attempt: candidate.attempt, expectedHost: claim.executionHost, expectedNonce: candidate.admissionNonce });
}
async function controllerRevisionResults(ctx, claim, present, initial, preparation, admission) {
  const { candidate } = preparation;
  const collection = await collectionRecords(ctx, claim, present, admission, { candidate, initial });
  const review = await reviewRecords(ctx, claim, present, collection, 'revision-review');
  if (!candidate && (review.fence || review.reply || review.complete)) fail();
  await reviewCleanupRecords(ctx, claim, present, collection, review, true);
  const cleanup = await remoteCleanupRecords(ctx, claim, present, collection, review, true);
  if (!candidate && cleanup.fence) fail();
  return { collection, review };
}
async function revisionResultContext(ctx, req) {
  const initial = await resultContext(ctx, req), { claim } = initial;
  const preparation = await controllerRevisionRecords(ctx, claim, true, initial.collection);
  const admission = await controllerRevisionAdmissionRecords(ctx, claim, true, preparation), { candidate } = preparation;
  if (!preparation.complete || !admission.done || candidate.attempt !== req.attempt || candidate.revisionFingerprint !== req.expectedRevisionFingerprint
    || candidate.previousFingerprint !== req.expectedResultFingerprint) fail();
  const results = await controllerRevisionResults(ctx, claim, true, initial.collection, preparation, admission);
  return { initial, preparation, admission, ...results };
}
async function unchangedRevisionResultContext(ctx, req, before) {
  const current = await revisionResultContext(ctx, req);
  const project = state => ({ initial: resultContextProjection(state.initial), preparation: state.preparation, admission: state.admission,
    collection: collectionProjection(state.collection), review: state.review });
  if (!same(project(current), project(before))) fail();
  await rootMatches(ctx); await originMatches(ctx, before.initial.ready.intent.originIdentity);
}
export async function dispatchControllerRevisionCollection(input, options) {
  const req = revisionDispatchInput(input), sendRequest = options?.send, guard = options?.guard;
  if (typeof sendRequest !== 'function') throw new ControllerIntentError('INVALID_INPUT');
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    if (await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'revision-collect')))
      || await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'revision-review')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await revisionResultContext(ctx, req), { claim, ready, collection: initialCollection } = before.initial, { candidate } = before.preparation;
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const requestBytes = revisionCollectionRequest(claim, candidate), requestHash = digest(requestBytes), directory = join(ctx.rootPath, req.task);
    const fence = { version: 1, task: req.task, intentFingerprint: claim.intentFingerprint, configHash: ctx.configHash,
      prerequisiteHash: revisionAdmissionHash(candidate, before.admission), recordedAt: now() };
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), sendClaimName(req.task, 'revision-collect'), fence);
      const send = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), requestHash, requestBytes: Buffer.byteLength(requestBytes), recordedAt: now() };
      await writeRecord(directory, 'revision-collect-send.json', send); await release();
      const response = await sendRequest({ operation: 'revision-collect', requestBytes, requestHash, transport: structuredClone(ctx.transport) });
      if (!keys(response, ['requestHash', 'result']) || response.requestHash !== requestHash) fail();
      const result = validateRemoteResult(response.result, { binding: revisionBinding(claim, ready.source, candidate), origin: ready.source, previous: initialCollection.result }).envelope;
      await unchangedRevisionResultContext(ctx, req, { ...before, collection: { fence, send, result: null, reply: null, complete: null } });
      const text = JSON.stringify(result) + '\n';
      await writeRecord(directory, 'revision-collect-result.json', text, RESULT_LIMITS.envelope + 1);
      const reply = { version: 1, task: req.task, sendHash: digest(JSON.stringify(send)), resultHash: digest(text), resultBytes: Buffer.byteLength(text),
        resultFingerprint: result.fingerprint, recordedAt: now() };
      await writeRecord(directory, 'revision-collect-reply.json', reply);
      await writeRecord(directory, 'revision-collect-complete.json', { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { task: req.task, attempt: candidate.attempt, nonce: candidate.admissionNonce, executionHost: claim.executionHost, operation: 'revision-collect',
        dispatch: 'ACKNOWLEDGED', resultFingerprint: result.fingerprint, remoteState: 'UNVERIFIED', accepted: false, reviewRequired: true };
    } catch { throw new ControllerIntentError('DISPATCH_UNKNOWN'); }
  })));
}
function revisionResultInput(input) {
  if (!keys(input, ['task', 'expectedHost', 'expectedFingerprint', 'expectedResultFingerprint', 'attempt', 'expectedRevisionFingerprint', 'expectedRevisionResultFingerprint'])
    || !hash(input.expectedRevisionResultFingerprint)) throw new ControllerIntentError('INVALID_INPUT');
  const { expectedRevisionResultFingerprint, ...query } = input;
  return { ...revisionDispatchInput(query), expectedRevisionResultFingerprint };
}
export async function readControllerRevisionResult(input, options) {
  const req = revisionResultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await revisionResultContext(ctx, req), { claim, ready, collection: initialCollection } = state.initial;
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedRevisionResultFingerprint) fail();
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity);
    return { result: state.collection.result, binding: revisionBinding(claim, ready.source, state.preparation.candidate), origin: ready.source,
      previous: initialCollection.result, originIdentity: ready.intent.originIdentity, remoteState: 'UNVERIFIED', accepted: false, reviewRequired: true };
  }));
}
// Retained historical metadata only: never probe/recreate a cleaned mirror.
export async function readControllerRevisionReview(input, options) {
  const req = revisionResultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await revisionResultContext(ctx, req);
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedRevisionResultFingerprint || !state.review.complete) fail();
    await rootMatches(ctx); await originMatches(ctx, state.initial.ready.intent.originIdentity);
    return { mirror: state.review.reply.mirror, mirrorIdentity: state.review.reply.identity, sourceState: state.review.reply.sourceState,
      resultFingerprint: state.collection.result.fingerprint, remoteState: 'UNVERIFIED', accepted: false };
  }));
}
export async function materializeControllerRevisionReview(input, options) {
  const req = revisionResultInput(input), guard = options?.guard;
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    if (await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, 'revision-review')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await revisionResultContext(ctx, req), { claim, ready, collection: initialCollection } = before.initial, { collection } = before;
    if (!collection.complete || collection.result.fingerprint !== req.expectedRevisionResultFingerprint) fail();
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const fence = { version: 1, task: req.task, intentFingerprint: claim.intentFingerprint, configHash: ctx.configHash,
      prerequisiteHash: collectionHash(collection), recordedAt: now() }, directory = join(ctx.rootPath, req.task);
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), sendClaimName(req.task, 'revision-review'), fence); await release();
      const review = await importRemoteResult(collection.result, { binding: revisionBinding(claim, ready.source, before.preparation.candidate), origin: ready.source,
        previous: initialCollection.result, repo: ready.intent.originIdentity.path, originIdentity: ready.intent.originIdentity, runtime: ctx.runtime, mirrorRoot: ctx.mirrorRoot });
      await unchangedRevisionResultContext(ctx, req, { ...before, review: { fence, reply: null, complete: null } });
      const reply = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), resultFingerprint: collection.result.fingerprint,
        mirror: review.mirror, identity: review.mirrorIdentity, sourceState: review.sourceState, recordedAt: now() };
      await writeRecord(directory, 'revision-review-reply.json', reply);
      await writeRecord(directory, 'revision-review-complete.json', { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { ...review, handoff: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED' };
    } catch { throw new ControllerIntentError('REVIEW_UNKNOWN'); }
  })));
}

// LOCAL inert mirrors only. No permanent disposal claim or remote send: an
// explicitly repeated incomplete request must revalidate current exact contents,
// inode/materialization and the existing mirror's own closing-subset plan.
const cleanupStage = records => records.complete ? 'ACKNOWLEDGED' : records.reply ? 'REPLY_RECORDED' : records.intent ? 'REQUEST_RECORDED' : 'NO_RECORDS';
const validMirrorIdentity = value => keys(value, ['device', 'inode', 'materialization'])
  && validIdentity({ device: value.device, inode: value.inode }) && isUUID(value.materialization);
function mirrorCleanupInput(input, revision) {
  const fields = ['task', 'expectedHost', 'expectedFingerprint', 'expectedResultFingerprint', ...(revision ? ['attempt', 'expectedRevisionFingerprint', 'expectedRevisionResultFingerprint'] : []),
    'expectedIdentity', 'disposition', 'summary'];
  if (!keys(input, fields) || !validMirrorIdentity(input.expectedIdentity) || !['used', 'discarded'].includes(input.disposition)
    || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000) throw new ControllerIntentError('INVALID_INPUT');
  const { expectedIdentity, disposition, summary, ...query } = input;
  return { ...(revision ? revisionResultInput(query) : resultInput(query)),
    expectedIdentity: { device: expectedIdentity.device, inode: expectedIdentity.inode, materialization: expectedIdentity.materialization }, disposition, summary };
}
async function reviewCleanupRecords(ctx, claim, present, collection, review, revision) {
  const operation = revision ? 'revision-review-cleanup' : 'review-cleanup', directory = join(ctx.rootPath, claim.task);
  const intent = present ? await readJSON(join(directory, `${operation}-intent.json`), true) : null;
  const reply = present ? await readJSON(join(directory, `${operation}-reply.json`), true) : null;
  const complete = present ? await readJSON(join(directory, `${operation}-complete.json`), true) : null;
  if (!intent) { if (reply || complete) fail(); return { intent, reply, complete }; }
  if (!collection.complete || !review.complete || !keys(intent, ['version', 'task', 'operation', 'attempt', 'nonce', 'intentFingerprint', 'resultFingerprint',
    'collectionHash', 'reviewHash', 'identity', 'disposition', 'summary', 'recordedAt']) || intent.version !== 1 || intent.task !== claim.task
    || intent.operation !== operation || intent.attempt !== collection.result.binding.attempt || revision !== (intent.attempt !== null)
    || intent.nonce !== collection.result.binding.nonce || intent.intentFingerprint !== claim.intentFingerprint || intent.resultFingerprint !== collection.result.fingerprint
    || intent.collectionHash !== collectionHash(collection) || intent.reviewHash !== digest(JSON.stringify(review))
    || !validMirrorIdentity(intent.identity) || !same(intent.identity, review.reply.identity) || !['used', 'discarded'].includes(intent.disposition)
    || typeof intent.summary !== 'string' || !intent.summary.trim() || intent.summary.length > 2000 || !time(intent.recordedAt)) fail();
  if (reply) {
    const result = reply.result;
    if (!keys(reply, ['version', 'task', 'intentHash', 'result', 'recordedAt']) || reply.version !== 1 || reply.task !== claim.task
      || reply.intentHash !== digest(JSON.stringify(intent)) || !time(reply.recordedAt)
      || !keys(result, ['task', 'fingerprint', 'disposition', 'summary', 'removed', 'remoteCleanup', 'archived'])
      || result.task !== claim.task || result.fingerprint !== intent.resultFingerprint || result.disposition !== intent.disposition || result.summary !== intent.summary
      || result.removed !== join(ctx.mirrorRoot, reviewMirrorName(claim.task, intent.resultFingerprint)) || result.remoteCleanup !== false || result.archived !== false) fail();
  }
  if (complete && (!reply || !keys(complete, ['version', 'task', 'replyHash', 'recordedAt']) || complete.version !== 1 || complete.task !== claim.task
    || complete.replyHash !== digest(JSON.stringify(reply)) || !time(complete.recordedAt))) fail();
  return { intent, reply, complete };
}
// Reject orphan later-stage/local cleanup metadata before an early remote send;
// known filenames are not permission to ignore an invalid lifecycle prefix.
async function validateControllerTail(ctx, claim, admission) {
  const collection = await collectionRecords(ctx, claim, true, admission), review = await reviewRecords(ctx, claim, true, collection);
  const preparation = await controllerRevisionRecords(ctx, claim, true, collection);
  const revisionAdmission = await controllerRevisionAdmissionRecords(ctx, claim, true, preparation);
  await controllerRevisionResults(ctx, claim, true, collection, preparation, revisionAdmission);
  await reviewCleanupRecords(ctx, claim, true, collection, review, false);
  await remoteCleanupRecords(ctx, claim, true, collection, review, false);
}
async function cleanupControllerReview(input, options, revision) {
  const req = mirrorCleanupInput(input, revision), guard = options?.guard, sessionFiles = structuredClone(options?.sessionFiles ?? []);
  if (!Array.isArray(sessionFiles) || sessionFiles.some(path => !absolute(path))) throw new ControllerIntentError('INVALID_INPUT');
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    const before = await (revision ? revisionResultContext : resultContext)(ctx, req), initial = revision ? before.initial : before;
    const { claim, ready } = initial, { collection, review } = before;
    if (!collection.complete || !review.complete || collection.result.fingerprint !== (revision ? req.expectedRevisionResultFingerprint : req.expectedResultFingerprint)
      || !same(req.expectedIdentity, review.reply.identity)) fail();
    const saved = await reviewCleanupRecords(ctx, claim, true, collection, review, revision);
    if (saved.complete) throw new ControllerIntentError('ALREADY_ACKNOWLEDGED');
    if (saved.reply) throw new ControllerIntentError('CLEANUP_UNKNOWN'); // Never repair a missing completion marker.
    if (saved.intent && (saved.intent.disposition !== req.disposition || saved.intent.summary !== req.summary || !same(saved.intent.identity, req.expectedIdentity))) fail();
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    const operation = revision ? 'revision-review-cleanup' : 'review-cleanup', directory = join(ctx.rootPath, req.task);
    const intent = saved.intent ?? { version: 1, task: req.task, operation, attempt: collection.result.binding.attempt, nonce: collection.result.binding.nonce,
      intentFingerprint: claim.intentFingerprint, resultFingerprint: collection.result.fingerprint, collectionHash: collectionHash(collection), reviewHash: digest(JSON.stringify(review)),
      identity: req.expectedIdentity, disposition: req.disposition, summary: req.summary, recordedAt: now() };
    try {
      if (!saved.intent) await writeRecord(directory, `${operation}-intent.json`, intent);
      const result = await cleanupReviewMirror(collection.result, { binding: revision ? revisionBinding(claim, ready.source, before.preparation.candidate) : initialBinding(claim, ready.source), origin: ready.source,
        ...(revision ? { previous: initial.collection.result } : {}), originIdentity: ready.intent.originIdentity,
        runtime: ctx.runtime, mirrorRoot: ctx.mirrorRoot, sessionFiles }, { expectedIdentity: req.expectedIdentity, disposition: req.disposition, summary: req.summary },
      { guard: () => guard?.() });
      await (revision ? unchangedRevisionResultContext : unchangedResultContext)(ctx, req, before);
      const current = await reviewCleanupRecords(ctx, claim, true, collection, review, revision);
      if (!same(current, { intent, reply: null, complete: null })) fail();
      const reply = { version: 1, task: req.task, intentHash: digest(JSON.stringify(intent)), result, recordedAt: now() };
      await writeRecord(directory, `${operation}-reply.json`, reply);
      await writeRecord(directory, `${operation}-complete.json`, { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { ...result, cleanup: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED', accepted: false };
    } catch { throw new ControllerIntentError('CLEANUP_UNKNOWN'); }
  }));
}
export const cleanupControllerInitialReview = (input, options) => cleanupControllerReview(input, options, false);
export const cleanupControllerRevisionReview = (input, options) => cleanupControllerReview(input, options, true);

// REMOTE deletion is a separate one-shot send, never local mirror cleanup.
// A trusted transport callback must invoke the host's own current guards. Lost
// replies are INSPECT_ONLY: the host's explicit subset API is not replay authority.
function validRemoteRoots(roots, task) {
  return Array.isArray(roots) && roots.length === 3 && roots.every(p => absolute(p) && normalize(p) === p)
    && roots[1].endsWith('/' + task) && roots[0] === roots[1] + '.worktrees' && roots[2].endsWith('/' + task)
    && roots.every((p, i) => roots.every((other, j) => i === j || !inside(p, other) && !inside(other, p)));
}
function remoteCleanupInput(input, revision) {
  if (!keys(input, ['task', 'expectedHost', 'expectedFingerprint', 'expectedResultFingerprint',
    ...(revision ? ['attempt', 'expectedRevisionFingerprint', 'expectedRevisionResultFingerprint'] : []), 'expectedRemoved', 'disposition', 'summary'])
    || !validRemoteRoots(input.expectedRemoved, input.task) || !['used', 'discarded'].includes(input.disposition)
    || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 2000) throw new ControllerIntentError('INVALID_INPUT');
  const { expectedRemoved, disposition, summary, ...query } = input;
  return { ...(revision ? revisionResultInput(query) : resultInput(query)), expectedRemoved: [...expectedRemoved], disposition, summary };
}
function remoteCleanupRequest(claim, binding, disposition, summary) {
  return { task: claim.task, ...(binding.attempt === null ? {} : { attempt: binding.attempt }), expectedHost: host(claim.executionHost),
    expectedNonce: binding.nonce, expectedFingerprint: binding.fingerprint, disposition, summary };
}
const remoteCleanupPrefix = (collection, review) => digest(JSON.stringify({ collection: collectionProjection(collection), review }));
function checkedRemoteCleanup(value, fence, claim, revision) {
  if (!keys(value, ['requestHash', 'result']) || value.requestHash !== fence.requestHash) fail();
  const r = value.result, request = fence.request;
  if (!keys(r, ['task', ...(revision ? ['attempt'] : []), 'executionHost', 'disposition', 'summary', 'removed', 'localMirrorCleanup', 'archived'])
    || r.task !== claim.task || revision && r.attempt !== request.attempt || !sameHost(r.executionHost, claim.executionHost)
    || r.disposition !== request.disposition || r.summary !== request.summary || !same(r.removed, fence.expectedRemoved)
    || r.localMirrorCleanup !== false || r.archived !== false) fail();
  return { requestHash: value.requestHash, result: { task: r.task, ...(revision ? { attempt: r.attempt } : {}), executionHost: host(r.executionHost),
    disposition: r.disposition, summary: r.summary, removed: [...r.removed], localMirrorCleanup: false, archived: false } };
}
async function remoteCleanupRecords(ctx, claim, present, collection, review, revision) {
  const operation = revision ? 'revision-remote-cleanup' : 'remote-cleanup', directory = join(ctx.rootPath, claim.task);
  const fence = await readJSON(join(ctx.rootPath, '.locks', sendClaimName(claim.task, operation)), true);
  const send = present ? await readJSON(join(directory, `${operation}-send.json`), true) : null;
  const reply = present ? await readJSON(join(directory, `${operation}-reply.json`), true) : null;
  const complete = present ? await readJSON(join(directory, `${operation}-complete.json`), true) : null;
  if (!fence) { if (send || reply || complete) fail(); return { fence, send, reply, complete }; }
  if (!keys(fence, ['version', 'task', 'intentFingerprint', 'configHash', 'prerequisiteHash', 'request', 'requestHash', 'expectedRemoved', 'recordedAt'])
    || fence.version !== 1 || fence.task !== claim.task || fence.intentFingerprint !== claim.intentFingerprint || fence.configHash !== ctx.configHash
    || !hash(fence.prerequisiteHash) || !validRemoteRoots(fence.expectedRemoved, claim.task) || !time(fence.recordedAt)) fail();
  const r = fence.request;
  if (!keys(r, ['task', ...(revision ? ['attempt'] : []), 'expectedHost', 'expectedNonce', 'expectedFingerprint', 'disposition', 'summary'])
    || r.task !== claim.task || !sameHost(r.expectedHost, claim.executionHost) || !isUUID(r.expectedNonce) || !hash(r.expectedFingerprint)
    || revision && !isUUID(r.attempt) || !revision && r.expectedNonce !== claim.admissionNonce
    || !['used', 'discarded'].includes(r.disposition) || typeof r.summary !== 'string' || !r.summary.trim() || r.summary.length > 2000
    || fence.requestHash !== digest(JSON.stringify(r))) fail();
  // Even a fence alone survives bundle loss. Mutable records always require the
  // complete independently validated result/review prefix, not response-learned IDs.
  if (!send) { if (reply || complete) fail(); return { fence, send, reply, complete }; }
  if (!collection.complete || !review.complete || fence.prerequisiteHash !== remoteCleanupPrefix(collection, review)
    || r.expectedNonce !== collection.result.binding.nonce || r.expectedFingerprint !== collection.result.fingerprint
    || (revision ? r.attempt !== collection.result.binding.attempt : collection.result.binding.attempt !== null)
    || !keys(send, ['version', 'task', 'fenceHash', 'requestHash', 'requestBytes', 'recordedAt']) || send.version !== 1 || send.task !== claim.task
    || send.fenceHash !== digest(JSON.stringify(fence)) || send.requestHash !== fence.requestHash
    || send.requestBytes !== Buffer.byteLength(JSON.stringify(r)) || !time(send.recordedAt)) fail();
  if (reply) {
    if (!keys(reply, ['version', 'task', 'sendHash', 'response', 'recordedAt']) || reply.version !== 1 || reply.task !== claim.task
      || reply.sendHash !== digest(JSON.stringify(send)) || !time(reply.recordedAt)) fail();
    checkedRemoteCleanup(reply.response, fence, claim, revision);
  }
  if (complete && (!reply || !keys(complete, ['version', 'task', 'replyHash', 'recordedAt']) || complete.version !== 1 || complete.task !== claim.task
    || complete.replyHash !== digest(JSON.stringify(reply)) || !time(complete.recordedAt))) fail();
  return { fence, send, reply, complete };
}
async function dispatchControllerRemoteCleanup(input, options, revision) {
  const req = remoteCleanupInput(input, revision), sendRequest = options?.send, guard = options?.guard;
  if (typeof sendRequest !== 'function') throw new ControllerIntentError('INVALID_INPUT');
  return withContext(options, ctx => withAdmissionLock(ctx.lockRuntime, release => withTaskLock(ctx.lockRuntime, req.task, false, async () => {
    const operation = revision ? 'revision-remote-cleanup' : 'remote-cleanup', directory = join(ctx.rootPath, req.task);
    // Check permanent fences before reading mutable data; deletion/lost replies
    // never turn a previously dispatched request into a fresh cleanup opportunity.
    if (await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, operation)))
      || await exists(join(ctx.rootPath, '.locks', sendClaimName(req.task, revision ? 'remote-cleanup' : 'revision-remote-cleanup')))) throw new ControllerIntentError('ALREADY_CLAIMED');
    const before = await (revision ? revisionResultContext : resultContext)(ctx, req), initial = revision ? before.initial : before;
    const { claim, ready } = initial, { collection, review } = before;
    await validateControllerTail(ctx, claim, initial.admission);
    if (!revision && await exists(join(ctx.rootPath, '.locks', revisionClaimName(req.task)))) fail();
    if (!collection.complete || !review.complete || collection.result.fingerprint !== (revision ? req.expectedRevisionResultFingerprint : req.expectedResultFingerprint)) fail();
    const request = remoteCleanupRequest(claim, { ...collection.result.binding, fingerprint: collection.result.fingerprint }, req.disposition, req.summary);
    const requestBytes = JSON.stringify(request), requestHash = digest(requestBytes);
    const fence = { version: 1, task: req.task, intentFingerprint: claim.intentFingerprint, configHash: ctx.configHash,
      prerequisiteHash: remoteCleanupPrefix(collection, review), request, requestHash, expectedRemoved: req.expectedRemoved, recordedAt: now() };
    await rootMatches(ctx); await originMatches(ctx, ready.intent.originIdentity); guard?.();
    try {
      await writeRecord(join(ctx.rootPath, '.locks'), sendClaimName(req.task, operation), fence);
      const send = { version: 1, task: req.task, fenceHash: digest(JSON.stringify(fence)), requestHash, requestBytes: Buffer.byteLength(requestBytes), recordedAt: now() };
      await writeRecord(directory, `${operation}-send.json`, send); await release();
      const response = checkedRemoteCleanup(await sendRequest({ operation, requestBytes, requestHash, transport: structuredClone(ctx.transport) }), fence, claim, revision);
      await (revision ? unchangedRevisionResultContext : unchangedResultContext)(ctx, req, before);
      await validateControllerTail(ctx, claim, initial.admission);
      if (!revision && await exists(join(ctx.rootPath, '.locks', revisionClaimName(req.task)))) fail();
      const current = await remoteCleanupRecords(ctx, claim, true, collection, review, revision);
      if (!same(current, { fence, send, reply: null, complete: null })) fail();
      const reply = { version: 1, task: req.task, sendHash: digest(JSON.stringify(send)), response, recordedAt: now() };
      await writeRecord(directory, `${operation}-reply.json`, reply);
      await writeRecord(directory, `${operation}-complete.json`, { version: 1, task: req.task, replyHash: digest(JSON.stringify(reply)), recordedAt: now() });
      return { ...response.result, operation, dispatch: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED', accepted: false };
    } catch { throw new ControllerIntentError('DISPATCH_UNKNOWN'); }
  })));
}
export async function readControllerInitialRemoteCleanup(input, options) {
  const req = resultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await resultContext(ctx, req), records = await remoteCleanupRecords(ctx, state.claim, true, state.collection, state.review, false);
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedResultFingerprint || !records.complete) fail();
    await rootMatches(ctx); await originMatches(ctx, state.ready.intent.originIdentity);
    return { result: records.reply.response.result, dispatch: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED', accepted: false };
  }));
}
export async function readControllerRevisionRemoteCleanup(input, options) {
  const req = revisionResultInput(input);
  return withContext(options, ctx => withTaskLock(ctx.lockRuntime, req.task, true, async () => {
    const state = await revisionResultContext(ctx, req), records = await remoteCleanupRecords(ctx, state.initial.claim, true, state.collection, state.review, true);
    if (!state.collection.complete || state.collection.result.fingerprint !== req.expectedRevisionResultFingerprint || !records.complete) fail();
    await rootMatches(ctx); await originMatches(ctx, state.initial.ready.intent.originIdentity);
    return { result: records.reply.response.result, dispatch: 'ACKNOWLEDGED', remoteState: 'UNVERIFIED', accepted: false };
  }));
}
export const dispatchControllerInitialRemoteCleanup = (input, options) => dispatchControllerRemoteCleanup(input, options, false);
export const dispatchControllerRevisionRemoteCleanup = (input, options) => dispatchControllerRemoteCleanup(input, options, true);
