// Durable one-shot queue intent. Records are task scratch, not recovery/retry
// authority. Old tasks without these records keep their existing behaviour.
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join, dirname, isAbsolute } from 'node:path';
import { privateJSON, digest, git } from './core.mjs';
import { repositoryIdentity } from './repository.mjs';
import { assertPreparationReady } from './preparation-records.mjs';
import { verifyCleanSourceHead } from './source-transfer.mjs';
import { taskSourceOptions } from './inert-source-lifecycle.mjs';
import { assertNoRemoteRevision } from './remote-revision-records.mjs';
import { keys, isUUID, sameHost } from './host-protocol.mjs';

export const INTENT = 'admission-intent.json';
export const RECEIPT = 'admission-receipt.json';
export const COMPLETE = 'admission-complete.json';
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const admissionGroup = namespace => {
  if (!isUUID(namespace)) throw new Error('Admission requires a full backend namespace');
  return `pi-delegates-${namespace}`;
};
export const recordHash = record => digest(JSON.stringify(record));
export async function admissionBriefHash(task) {
  const file = await open(join(task.directory, 'brief.md'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.uid !== process.getuid() || before.mode & 0o077 || before.size > 128000) throw new Error('Unsafe admission brief');
    const data = Buffer.alloc(before.size + 1), { bytesRead } = await file.read(data, 0, data.length, 0);
    const after = await file.stat(), text = data.subarray(0, bytesRead).toString('utf8');
    if (bytesRead !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || !text.trim() || text.length > 32000) throw new Error('Admission brief changed or is invalid');
    return digest(data.subarray(0, bytesRead));
  } finally { await file.close(); }
}
export function admissionPlanHash(task) {
  const { nonce: _nonce, closing: _closing, ...plan } = task;
  // The intent precedes the manifest update, so inspection must also work when
  // a crash left the original manifest without its remoteAdmission annotation.
  return recordHash({ ...plan, remoteAdmission: 1 });
}
export async function durableRecord(directory, name, value) {
  if (![INTENT, RECEIPT, COMPLETE, 'submission.json'].includes(name)) throw new Error('Unsupported admission record');
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await dir.stat();
    if (st.uid !== process.getuid() || st.mode & 0o077) throw new Error('Private admission directory required');
    const file = await open(`/proc/self/fd/${dir.fd}/${name}`,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
    finally { await file.close(); }
    await dir.sync();
  } finally { await dir.close(); }
}
export async function reserveAdmissionNonce(runtime, nonce) {
  if (!isUUID(nonce)) throw new Error('Full admission nonce required');
  // Minimal permanent zero-content fence, like the existing external task lock
  // files. No source, reports, credentials or recovery instructions are retained.
  const directory = join(runtime.state, '.locks');
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await dir.stat();
    if (st.uid !== process.getuid() || st.mode & 0o077) throw new Error('Private nonce reservation directory required');
    const file = await open(`/proc/self/fd/${dir.fd}/nonce-${nonce}`,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.sync(); } finally { await file.close(); }
    await dir.sync();
  } finally { await dir.close(); }
}
export async function assertRegisteredAdmissionWorktree(task, runtime) {
  if (JSON.stringify(await repositoryIdentity(task.worktree, runtime)) !== JSON.stringify(task.repository)) throw new Error('Admission worktree repository changed');
  const rows = (await git(runtime, task.repository.main, ['worktree', 'list', '--porcelain', '-z']))
    .split('\0\0').map(block => block.split('\0')).filter(row => row[0] === `worktree ${task.worktree}`);
  if (rows.length !== 1 || !rows[0].includes(`branch refs/heads/${task.branch}`)
    || rows[0].some(row => /^(?:locked|prunable)(?: |$)/.test(row))) throw new Error('Admission worktree registration changed or locked');
}
export async function assertNonceReservation(runtime, nonce) {
  if (!isUUID(nonce)) throw new Error('Full admission nonce required');
  const file = await open(join(runtime.state, '.locks', `nonce-${nonce}`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.nlink !== 1 || st.size !== 0) throw new Error('Unsafe admission nonce fence');
  } finally { await file.close(); }
}
export async function syncTask(task) {
  // writeTask has already atomically renamed the new manifest; seal that rename
  // before any queue action, as well as its newly written bytes.
  const file = await open(join(task.directory, 'task.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await file.sync(); } finally { await file.close(); }
  const dir = await open(task.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dir.sync(); } finally { await dir.close(); }
  const parent = await open(dirname(task.directory), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await parent.sync(); } finally { await parent.close(); }
}
async function optional(directory, name) {
  try {
    const value = await privateJSON(join(directory, name));
    // Only ENOENT means absent. A present JSON null/false/array is corrupt
    // evidence, not permission to treat an interrupted transaction as unclaimed.
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid admission record; retain evidence');
    return value;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function validateIntent(task, value) {
  if (!keys(value, ['version', 'task', 'attempt', 'nonce', 'host', 'namespace', 'runtime', 'fingerprint', 'planHash', 'briefHash', 'argv', 'group', 'recordedAt'])
    || value.version !== 1 || value.task !== task.id || value.attempt !== null || task.attempt !== undefined
    || !isUUID(value.nonce) || value.namespace !== task.namespace || !sameHost(value.host, task.executionHost)
    || !keys(value.runtime, ['path', 'sha256']) || typeof value.runtime.path !== 'string' || !isAbsolute(value.runtime.path)
    || !hash(value.runtime.sha256) || !hash(value.fingerprint) || value.planHash !== admissionPlanHash(task) || !hash(value.briefHash) || !time(value.recordedAt)
    || value.group !== admissionGroup(task.namespace) || !Array.isArray(value.argv) || value.argv.length !== 3
    || typeof value.argv[0] !== 'string' || !isAbsolute(value.argv[0]) || value.argv[1] !== value.runtime.path || value.argv[2] !== task.id) {
    throw new Error('Invalid one-shot admission intent; retain evidence');
  }
  return value;
}
export function validateReceipt(intent, value) {
  if (!keys(value, ['version', 'task', 'attempt', 'nonce', 'intentHash', 'id', 'created', 'recordedAt'])
    || value.version !== 1 || value.task !== intent.task || value.attempt !== intent.attempt || value.nonce !== intent.nonce
    || value.intentHash !== recordHash(intent) || !Number.isSafeInteger(value.id) || value.id < 0
    || !time(value.created) || !time(value.recordedAt)) throw new Error('Invalid one-shot admission receipt; retain evidence');
  return value;
}
export async function admissionRecords(task) {
  const intent = await optional(task.directory, INTENT);
  const receipt = await optional(task.directory, RECEIPT), complete = await optional(task.directory, COMPLETE);
  const submission = await optional(task.directory, 'submission.json');
  return validateAdmissionRecords(task, { intent, receipt, complete, submission });
}
// Pure binding validation, also used for evidence retained inside an already
// authorized closing transaction. Copies are never historical liveness proof.
export function validateAdmissionRecords(task, records) {
  if (!keys(records, ['intent', 'receipt', 'complete', 'submission'])) throw new Error('Invalid admission evidence');
  const { intent, receipt, complete, submission } = records;
  if (!intent) {
    if (receipt || complete || task.remoteAdmission !== undefined) throw new Error('Admission records have no intent; retain evidence');
    return null;
  }
  validateIntent(task, intent);
  if (task.remoteAdmission !== undefined && task.remoteAdmission !== 1) throw new Error('Unsupported task admission protocol');
  // A crash before the manifest update may leave both bindings absent. Once
  // either is present it must be exact; durable later stages require both.
  if ((task.nonce !== undefined && task.nonce !== intent.nonce)
    || ((task.nonce !== undefined) !== (task.remoteAdmission === 1))
    || ((receipt || complete) && (task.remoteAdmission !== 1 || task.nonce !== intent.nonce))) {
    throw new Error('Admission manifest binding changed; retain evidence');
  }
  if (receipt) validateReceipt(intent, receipt);
  if (complete && (!receipt || !keys(complete, ['version', 'task', 'nonce', 'receiptHash', 'recordedAt'])
    || complete.version !== 1 || complete.task !== task.id || complete.nonce !== intent.nonce
    || complete.receiptHash !== recordHash(receipt) || !time(complete.recordedAt))) throw new Error('Invalid admission completion record; retain evidence');
  if ((submission && (!keys(submission, ['nonce']) || submission.nonce !== intent.nonce || task.remoteAdmission !== 1))
    || ((receipt || complete) && !submission)) throw new Error('Admission submission binding changed; retain evidence');
  return { intent, receipt, complete, submission };
}
export async function assertAdmissionIdle(task, runtime) {
  await assertNoRemoteRevision(task, runtime);
  // Cleanup sets closing only after its full idle gates. Removal may already
  // have deleted some records; preserve the existing explicit-finish protocol.
  // Current backend/scope/lock checks still run in assertWorkspaceIdle.
  if (task.closing) return;
  const records = await admissionRecords(task);
  if (records && !records.complete) throw new Error('Admission outcome is uncertain; inspect retained intent/backend evidence. No retry, revision or cleanup');
  if (records && task.nonce !== records.intent.nonce) throw new Error('Admission nonce changed; retain evidence');
  if (records) await assertNonceReservation(runtime, records.intent.nonce);
}
export async function assertAdmissionLaunch(task, runtimePath, runtime, attempt) {
  if (attempt !== undefined && (task.remotePreparation !== undefined || task.remoteAdmission !== undefined)) {
    const { assertRemoteRevisionLaunch } = await import('./remote-revision-admission.mjs');
    return assertRemoteRevisionLaunch(task, runtimePath, runtime, attempt);
  }
  await assertNoRemoteRevision(task, runtime);
  await assertPreparationReady(task, runtime, runtimePath);
  const records = await admissionRecords(task);
  if (!records) {
    if (task.remotePreparation !== undefined) throw new Error('Prepared remote source requires explicit one-shot admission');
    return;
  }
  const { intent, receipt } = records;
  await assertNonceReservation(runtime, intent.nonce);
  // A worker may start after controller death following enqueue but before the
  // completion marker. Its durable receipt and exact runtime seal still apply.
  if (!receipt || task.nonce !== intent.nonce || task.remoteAdmission !== 1 || runtime.remoteAdmissionProtocol !== 1 || !runtime.workerSlice
    || intent.runtime.path !== runtimePath || digest(await readFile(runtimePath)) !== intent.runtime.sha256
    || await admissionBriefHash(task) !== intent.briefHash
    || JSON.stringify(intent.argv) !== JSON.stringify([runtime.launcher, runtimePath, task.id])) {
    throw new Error('One-shot admission launch binding changed; no execution or fallback');
  }
  await assertRegisteredAdmissionWorktree(task, runtime);
  if (task.remotePreparation === 1) await verifyCleanSourceHead(task.worktree, runtime, task.base, taskSourceOptions(task));
}
