// Trusted check-control files, never worker/check namespace outputs. No repair
// or path selected from a result. Callers hold the task lock and verified task.
import { constants } from 'node:fs';
import { open, mkdir, lstat, realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, attemptDirectory } from './core.mjs';
import { checkScopeBinding } from './check-containment.mjs';
import { assertNoPayloadMounts } from './repository.mjs';

const fail = () => { throw new Error('Check control data missing, unsafe or changed; retain evidence, no replay'); };
const stamp = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
async function directory(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 || await realpath(path) !== path) fail();
}
export async function checkRunDirectory(task, input, create = false) {
  const binding = checkScopeBinding(input);
  if (task.id !== binding.task) fail();
  const attempt = attemptDirectory(task, binding.attempt === null ? undefined : binding.attempt), parent = join(attempt, 'checks');
  await directory(task.directory); await directory(attempt);
  if (create) {
    try { await mkdir(parent, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  await directory(parent);
  const path = join(parent, binding.nonce);
  if (create) {
    await mkdir(path, { mode: 0o700 }); // nonce is exclusive, including interrupted attempts
    for (const dir of [attempt, parent]) {
      const fd = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await fd.sync(); } finally { await fd.close(); }
    }
  }
  await directory(path);
  assertNoPayloadMounts(task.directory, [path], await readFile('/proc/self/mountinfo', 'utf8'));
  return path;
}
export async function saveCheckRecord(path, name, value) {
  if (!['intent.json', 'execution.json', 'result.json'].includes(name)) fail();
  const bytes = Buffer.from(JSON.stringify(value) + '\n'); if (bytes.length > 65536) fail();
  await directory(path);
  const parent = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const before = await parent.stat(), file = await open(`/proc/self/fd/${parent.fd}/${name}`,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await parent.sync();
    const current = await lstat(path); if (before.dev !== current.dev || before.ino !== current.ino) fail();
    await directory(path);
  } finally { await parent.close(); }
}
async function bytes(path, name, limit) {
  await directory(path);
  const file = await open(join(path, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size > BigInt(limit)) fail();
    const buffer = Buffer.alloc(Number(before.size) + 1), read = await file.read(buffer, 0, buffer.length, 0);
    if (read.bytesRead !== Number(before.size) || stamp(before) !== stamp(await file.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(join(path, name), { bigint: true }))) fail();
    return buffer.subarray(0, read.bytesRead);
  } finally { await file.close(); }
}
export async function readCheckRecord(path, name) {
  if (!['intent.json', 'execution.json', 'result.json'].includes(name)) fail();
  const data = await bytes(path, name, 65536);
  return { value: JSON.parse(data.toString('utf8')), sha256: digest(data), bytes: data.length };
}
export async function readCheckLog(path) {
  // Oversized/missing logs stay incomplete; no truncation disguised as a full
  // artifact, and no retry of the check. The host retains its original log.
  const data = await bytes(path, 'output.log', 1024 * 1024);
  return { sha256: digest(data), bytes: data.length };
}
