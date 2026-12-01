// Source-only first-follow-up preparation evidence. No queue/admission authority.
import { constants } from 'node:fs';
import { open, opendir, lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, privateJSON } from './core.mjs';
import { keys, isUUID, validHost } from './host-protocol.mjs';

export const REVISION_INTENT = 'revision-preparation-intent.json', REVISION_COMPLETE = 'revision-preparation-complete.json';
export const REVISION_CLEANUP_PLAN = 'remote-revision-cleanup.json', REVISION_CLEANUP_CLOSING = 'remote-revision-cleanup-closing.json';
const fail = () => { throw new Error('Remote revision preparation is incomplete, unsupported or changed; retain evidence, no replay or local fallback'); };
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const time = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
export const revisionHash = value => digest(JSON.stringify(value));
export const revisionAdmissionClaimName = attempt => {
  if (!isUUID(attempt)) fail();
  return `revision-admission-${attempt}.json`;
};
export function revisionClaimDirectory(runtime, task) {
  if (!isUUID(task)) fail();
  return join(runtime.state, '.locks', `revisions-${task}`);
}
export async function revisionDirectory(path, allowMissing = false) {
  let st;
  try { st = await lstat(path); } catch (e) { if (allowMissing && e.code === 'ENOENT') return false; throw e; }
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700 || await realpath(path) !== path) fail();
  return true;
}
async function claimNames(runtime, task) {
  const path = revisionClaimDirectory(runtime, task);
  if (!await revisionDirectory(path, true)) return [];
  const names = [], iterator = await opendir(path);
  for await (const entry of iterator) {
    // This first-follow-up pilot cannot interpret a chain or a second candidate.
    if (names.length || !entry.isFile() || !/^[a-f0-9-]{36}\.json$/.test(entry.name) || !isUUID(entry.name.slice(0, -5))) fail();
    names.push(entry.name);
  }
  return names;
}
export async function assertNoRemoteRevision(task, runtime) {
  // Ordinary local tasks cannot enter this protocol and need no remote control
  // view in their v2 namespaces. Removed remote annotations still fail the
  // existing permanent source-preparation binding checks.
  if (task.remotePreparation === undefined && task.remoteAdmission === undefined) return;
  if ((await claimNames(runtime, task.id)).length) fail();
}
export async function revisionClaim(runtime, task) {
  const names = await claimNames(runtime, task);
  if (!names.length) return null;
  const claim = validateRevisionClaim(await privateJSON(join(revisionClaimDirectory(runtime, task), names[0])), task);
  if (names[0] !== claim.attempt + '.json') fail();
  return claim;
}
// Pure binding validation for evidence retained inside an authorized closing
// transaction. Copies are not current liveness or replay authority.
export function validateRevisionClaim(claim, task) {
  if (!keys(claim, ['version', 'task', 'attempt', 'nonce', 'previousAttempt', 'previousNonce', 'host', 'taskHash', 'requestHash', 'recordedAt'])
    || claim.version !== 1 || claim.task !== task || !isUUID(claim.attempt) || !isUUID(claim.nonce)
    || claim.previousAttempt !== null || !isUUID(claim.previousNonce) || !validHost(claim.host) || !hash(claim.taskHash) || !hash(claim.requestHash) || !time(claim.recordedAt)) fail();
  return claim;
}
export async function revisionRecord(directory, name, value) {
  if (![REVISION_INTENT, REVISION_COMPLETE, 'attempt.json', 'brief.md'].includes(name) && !/^(?:revision-admission-)?[a-f0-9-]{36}\.json$/.test(name)) fail();
  const root = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await root.stat();
    if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) fail();
    const fd = await open(`/proc/self/fd/${root.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(name === 'brief.md' ? value : JSON.stringify(value) + '\n'); await fd.sync(); }
    finally { await fd.close(); }
    await root.sync();
  } finally { await root.close(); }
}
export async function reserveRevisionAttempt(runtime, attempt) {
  if (!isUUID(attempt)) fail();
  const root = await open(join(runtime.state, '.locks'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await root.stat(); if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) fail();
    const fd = await open(`/proc/self/fd/${root.fd}/revision-attempt-${attempt}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.sync(); } finally { await fd.close(); }
    await root.sync();
  } finally { await root.close(); }
}
export async function assertRevisionAttempt(runtime, attempt) {
  if (!isUUID(attempt)) fail();
  const fd = await open(join(runtime.state, '.locks', `revision-attempt-${attempt}`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600 || st.nlink !== 1 || st.size !== 0) fail();
  } finally { await fd.close(); }
}
export function validateRevisionIntent(value, claim) {
  if (!keys(value, ['version', 'task', 'attempt', 'nonce', 'claimHash', 'runtime', 'resultFingerprint', 'verificationFingerprint', 'sourceFingerprint', 'planHash', 'briefHash', 'recordedAt'])
    || value.version !== 1 || value.task !== claim.task || value.attempt !== claim.attempt || value.nonce !== claim.nonce || value.claimHash !== revisionHash(claim)
    || !keys(value.runtime, ['path', 'sha256']) || typeof value.runtime.path !== 'string' || !value.runtime.path.startsWith('/') || !hash(value.runtime.sha256)
    || !['resultFingerprint', 'verificationFingerprint', 'sourceFingerprint', 'planHash', 'briefHash'].every(k => hash(value[k])) || !time(value.recordedAt)) fail();
  return value;
}
export function validateRevisionComplete(value, claim, intent) {
  if (!keys(value, ['version', 'task', 'attempt', 'nonce', 'intentHash', 'recordedAt']) || value.version !== 1 || value.task !== claim.task
    || value.attempt !== claim.attempt || value.nonce !== claim.nonce || value.intentHash !== revisionHash(intent) || !time(value.recordedAt)) fail();
  return value;
}
