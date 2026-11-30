// Source-preparation evidence. No repair, resume, queue or cleanup authority.
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { privateJSON, digest } from './core.mjs';
import { keys, isUUID, validHost, sameHost } from './host-protocol.mjs';
import { assertNonceReservation } from './admission-records.mjs';

export const PREP_INTENT = 'preparation-intent.json', PREP_COMPLETE = 'preparation-complete.json';
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const oid = v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const time = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
export const preparationClaimName = id => {
  if (!isUUID(id)) throw new Error('Full preparation task UUID required');
  return `prepare-${id}.json`;
};
export const preparationHash = value => digest(JSON.stringify(value));
export function preparationTaskHash(task) {
  const { nonce: _nonce, remoteAdmission: _admission, closing: _closing, ...plan } = task;
  return preparationHash(plan);
}
export async function preparationRecord(directory, name, value) {
  if (![PREP_INTENT, PREP_COMPLETE].includes(name) && !/^prepare-[a-f0-9-]{36}\.json$/.test(name)) throw new Error('Unsupported preparation record');
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await dir.stat();
    if (st.uid !== process.getuid() || st.mode & 0o077) throw new Error('Private preparation directory required');
    const fd = await open(`/proc/self/fd/${dir.fd}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try { await fd.writeFile(JSON.stringify(value, null, 2) + '\n'); await fd.sync(); }
    finally { await fd.close(); }
    await dir.sync();
  } finally { await dir.close(); }
}
export async function preparationClaim(runtime, id) {
  const claim = await privateJSON(join(runtime.state, '.locks', preparationClaimName(id)));
  return validatePreparationClaim(claim, id);
}
export function validatePreparationClaim(claim, id) {
  if (!keys(claim, ['version', 'task', 'nonce', 'host', 'requestHash', 'recordedAt']) || claim.version !== 1
    || claim.task !== id || !isUUID(claim.nonce) || !validHost(claim.host) || !hash(claim.requestHash) || !time(claim.recordedAt)) {
    throw new Error('Invalid permanent preparation claim; retain evidence');
  }
  return claim;
}
export async function preparationIntent(directory, claim) {
  const intent = await privateJSON(join(directory, PREP_INTENT));
  return validatePreparationIntent(intent, claim);
}
export function validatePreparationIntent(intent, claim) {
  if (!keys(intent, ['version', 'task', 'nonce', 'claimHash', 'runtime', 'sourceFingerprint', 'head', 'tree', 'recordedAt'])
    || intent.version !== 1 || intent.task !== claim.task || intent.nonce !== claim.nonce || intent.claimHash !== preparationHash(claim)
    || !keys(intent.runtime, ['path', 'sha256']) || typeof intent.runtime.path !== 'string' || !isAbsolute(intent.runtime.path)
    || !hash(intent.runtime.sha256) || !hash(intent.sourceFingerprint) || !oid(intent.head) || !oid(intent.tree) || !time(intent.recordedAt)) {
    throw new Error('Invalid preparation intent; retain evidence');
  }
  return intent;
}
export async function assertPreparationReady(task, runtime, runtimePath) {
  let claim;
  try { claim = await preparationClaim(runtime, task.id); }
  catch (error) { if (error.code === 'ENOENT' && task.remotePreparation === undefined) return; throw error; }
  if (task.remotePreparation !== 1 || !isUUID(task.id) || task.directory !== join(runtime.state, task.id)) throw new Error('Unsupported or changed source preparation');
  await assertNonceReservation(runtime, claim.nonce);
  const intent = await preparationIntent(task.directory, claim);
  const complete = await privateJSON(join(task.directory, PREP_COMPLETE));
  validatePreparationRecords(task, { claim, intent, complete });
  if (runtimePath !== undefined && (intent.runtime.path !== runtimePath || digest(await readFile(runtimePath)) !== intent.runtime.sha256)) {
    throw new Error('Prepared runtime changed; no execution or fallback');
  }
  return { claim, intent, complete };
}
export function validatePreparationRecords(task, records) {
  if (!keys(records, ['claim', 'intent', 'complete']) || task.remotePreparation !== 1) throw new Error('Invalid preparation evidence');
  const { claim, intent, complete } = records;
  validatePreparationClaim(claim, task.id); validatePreparationIntent(intent, claim);
  if (!sameHost(claim.host, task.executionHost) || !keys(complete, ['version', 'task', 'nonce', 'intentHash', 'taskHash', 'recordedAt'])
    || complete.version !== 1 || complete.task !== task.id || complete.nonce !== claim.nonce || !time(complete.recordedAt)
    || complete.intentHash !== preparationHash(intent) || complete.taskHash !== preparationTaskHash(task)
    || task.sourceFingerprint !== intent.sourceFingerprint || task.sourceHead !== intent.head || task.sourceTree !== intent.tree) {
    throw new Error('Incomplete or changed preparation binding; retain evidence, no execution or cleanup');
  }
  return { claim, intent, complete };
}
