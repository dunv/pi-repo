// Deterministic notification after the controller opens its lock FD, BEFORE
// real flock acquisition. Arming happens only after the competing holder enters.
// This wrapper is a temporary test executable, never installed or packaged.
import { watch } from 'node:fs';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export async function observeControllerLock(root, flock, name) {
  const prefix = join(root, `observe-lock-${randomUUID()}`), path = prefix + '.mjs';
  const armed = prefix + '.armed', notification = prefix + '.attempted';
  const { promise, resolve, reject } = Promise.withResolvers();
  // Attach rejection handling immediately, even while a test is setting up.
  let timer;
  promise.finally(() => clearTimeout(timer)).catch(() => {});
  const watcher = watch(root, (_event, file) => {
    if (String(file) === notification.slice(root.length + 1)) {
      readFile(notification, 'utf8').then(text => JSON.parse(text)).then(resolve, reject);
    }
  });
  watcher.on('error', reject);
  await writeFile(path, `#!${process.execPath}
import { existsSync, readlinkSync, writeFileSync, renameSync } from 'node:fs';
import { basename } from 'node:path';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2), lock = readlinkSync('/proc/self/fd/3');
const matches = ${name === null ? "/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(basename(lock)) && args.includes('--exclusive')" : `basename(lock) === ${JSON.stringify(name)}`};
if (matches && existsSync(${JSON.stringify(armed)}) && !existsSync(${JSON.stringify(notification)})) {
  const temporary = ${JSON.stringify(notification)} + '.tmp-' + process.pid;
  writeFileSync(temporary, JSON.stringify({ lock, args }), { flag: 'wx', mode: 0o600 });
  renameSync(temporary, ${JSON.stringify(notification)});
}
const result = spawnSync(${JSON.stringify(flock)}, args, { stdio: ['ignore', 'ignore', 'ignore', 3] });
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
  return { path, attempted: promise, arm: async () => {
    timer = setTimeout(() => reject(new Error(`No controller lock attempt observed: ${name}`)), 30000);
    timer.unref();
    await writeFile(armed, '', { flag: 'wx', mode: 0o600 });
  }, close: () => { clearTimeout(timer); watcher.close(); } };
}
