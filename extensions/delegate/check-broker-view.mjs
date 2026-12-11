// Host-only immutable attempt binding for the worker's single socket mount.
// A capability hash is evidence, never authority to restart a listener/check.
import { constants } from 'node:fs';
import { open, lstat, realpath, readFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { digest, attemptDirectory } from './core.mjs';
import { keys, isUUID, sameHost } from './host-protocol.mjs';
import { admissionPlanHash } from './admission-records.mjs';

const fail = () => { throw new Error('Remote worker broker view changed/unavailable; retain evidence, no retry/fallback'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const identity = st => ({ device: st.dev, inode: st.ino });
async function socketIdentity(path, socketRoot = `/run/user/${process.getuid()}`) {
  if (typeof path !== 'string' || dirname(dirname(path)) !== socketRoot || basename(path) !== 's'
    || !/^pcb-[a-zA-Z0-9]{6}$/.test(basename(dirname(path)))) fail();
  const parent = dirname(path), directory = await lstat(parent), socket = await lstat(path);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || (directory.mode & 0o7777) !== 0o700
    || !socket.isSocket() || socket.uid !== process.getuid() || (socket.mode & 0o7777) !== 0o600 || socket.nlink !== 1
    || await realpath(parent) !== parent || await realpath(path) !== path
    || [directory.dev, directory.ino, socket.dev, socket.ino].some(value => !Number.isSafeInteger(value) || value < 0)) fail();
  return { path, ...identity(socket), directory: { path: parent, ...identity(directory) } };
}
function expected(task, runtimePath, runtimeHash, { attempt = null, workerNonce = task.nonce } = {}) {
  if (task.remoteCheck?.version !== 1 || !isUUID(task.id) || !isUUID(task.nonce) || !isUUID(workerNonce)
    || !(attempt === null || isUUID(attempt) && attempt !== task.id) || workerNonce === task.id || workerNonce === attempt
    || (attempt === null ? workerNonce !== task.nonce : workerNonce === task.nonce)) fail();
  return { version: 1, task: task.id, attempt, workerNonce, executionHost: task.executionHost,
    taskPlanHash: admissionPlanHash(task), runtime: { path: runtimePath, sha256: runtimeHash } };
}
export async function saveCheckBrokerView(task, runtimePath, environment, { socketRoot, attempt = null, workerNonce = task.nonce } = {}) {
  const socket = await socketIdentity(environment.PI_DELEGATE_CHECK_SOCKET, socketRoot), capability = environment.PI_DELEGATE_CHECK_CAPABILITY;
  if (typeof capability !== 'string' || !/^[a-f0-9]{64}$/.test(capability)) fail();
  const value = { ...expected(task, runtimePath, digest(await readFile(runtimePath)), { attempt, workerNonce }), socket, capabilitySha256: digest(capability) };
  const directory = attemptDirectory(task, attempt === null ? undefined : attempt);
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await dir.stat();
    if (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 || await realpath(directory) !== directory) fail();
    const fd = await open(`/proc/self/fd/${dir.fd}/check-broker.json`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(JSON.stringify(value) + '\n'); await fd.sync(); } finally { await fd.close(); }
    await dir.sync();
  } finally { await dir.close(); }
  return value;
}
export async function validateCheckBrokerView(task, runtimePath, environment, { socketRoot, attempt = null, workerNonce = task.nonce } = {}) {
  const path = join(attemptDirectory(task, attempt === null ? undefined : attempt), 'check-broker.json');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let value;
  try {
    const before = await fd.stat({ bigint: true });
    const stamp = st => [st.dev, st.ino, st.uid, st.mode, st.nlink, st.size, st.mtimeNs, st.ctimeNs].map(String).join(':');
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size > 8192n) fail();
    const bytes = Buffer.alloc(Number(before.size) + 1), read = await fd.read(bytes, 0, bytes.length, 0);
    if (read.bytesRead !== Number(before.size) || stamp(before) !== stamp(await fd.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true }))) fail();
    value = JSON.parse(bytes.subarray(0, read.bytesRead).toString('utf8'));
  } finally { await fd.close(); }
  if (!keys(value, ['version', 'task', 'attempt', 'workerNonce', 'executionHost', 'taskPlanHash', 'runtime', 'socket', 'capabilitySha256'])) fail();
  const { socket, capabilitySha256, ...binding } = value;
  if (!same(binding, expected(task, runtimePath, digest(await readFile(runtimePath)), { attempt, workerNonce })) || !sameHost(value.executionHost, task.executionHost)
    || typeof environment.PI_DELEGATE_CHECK_CAPABILITY !== 'string' || !/^[a-f0-9]{64}$/.test(environment.PI_DELEGATE_CHECK_CAPABILITY)
    || capabilitySha256 !== digest(environment.PI_DELEGATE_CHECK_CAPABILITY)
    || !same(socket, await socketIdentity(environment.PI_DELEGATE_CHECK_SOCKET, socketRoot))) fail();
  return value;
}
