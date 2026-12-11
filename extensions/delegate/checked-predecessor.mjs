// Exact immutable checked INITIAL predecessor for ONE FIRST candidate. No
// queue, transport, current-idle, acceptance or cleanup authority from a copy.
import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from './core.mjs';
import { keys } from './host-protocol.mjs';
import { CHECKED_RESULT_LIMITS } from './checked-result.mjs';
export const CHECKED_PREDECESSOR = 'initial-checked-result.json';
const fail = () => { throw new Error('Checked FIRST predecessor missing/changed; retain evidence, no replay/fallback'); };
const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String).join(':');
export function checkedPredecessorSeal(value) {
  const data = Buffer.from(JSON.stringify(value) + '\n');
  if (data.length > CHECKED_RESULT_LIMITS.envelope) fail();
  return { version: 1, fingerprint: value.fingerprint, sha256: digest(data), bytes: data.length };
}
export function validateCheckedPredecessorSeal(value) {
  if (!keys(value, ['version', 'fingerprint', 'sha256', 'bytes']) || value.version !== 1
    || typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint)
    || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
    || !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes > CHECKED_RESULT_LIMITS.envelope) fail();
  return value;
}
export async function writeCheckedPredecessor(directory, value, expected) {
  validateCheckedPredecessorSeal(expected);
  const data = Buffer.from(JSON.stringify(value) + '\n');
  if (data.length !== expected.bytes || digest(data) !== expected.sha256 || value.fingerprint !== expected.fingerprint) fail();
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await parent.stat();
    if (st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700 || await realpath(directory) !== directory) fail();
    const fd = await open(`/proc/self/fd/${parent.fd}/${CHECKED_PREDECESSOR}`,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    await parent.sync();
  } finally { await parent.close(); }
}
export async function readCheckedPredecessor(directory, expected) {
  validateCheckedPredecessorSeal(expected);
  const path = join(directory, CHECKED_PREDECESSOR), fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n
      || before.size !== BigInt(expected.bytes) || await realpath(path) !== path) fail();
    const data = Buffer.alloc(expected.bytes + 1); let length = 0;
    while (length < data.length) {
      const read = await fd.read(data, length, data.length - length, length);
      if (!read.bytesRead) break; length += read.bytesRead;
    }
    if (length !== expected.bytes || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true })) || digest(data.subarray(0, length)) !== expected.sha256) fail();
    const value = JSON.parse(data.subarray(0, length).toString('utf8'));
    if (value.fingerprint !== expected.fingerprint || value.kind !== 'remote-checked-initial-result' || value.version !== 1) fail();
    return value;
  } finally { await fd.close(); }
}
