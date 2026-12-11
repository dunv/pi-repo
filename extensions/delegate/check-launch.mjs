// Standard environment-v2 checkLauncher bridge. The immutable Nix wrapper
// supplies Python as an OPERATOR argument, followed by the unchanged v2 argv.
// This resolves only the exact permanent index slot, never a newest directory.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { runtimeFrom, verificationProfile } from './core.mjs';
import { isUUID } from './host-protocol.mjs';
import { withTaskLock } from './lock.mjs';
import { readCheckRequestForIndex } from './check-journal.mjs';
import { prepareCheckRequest } from './check-context.mjs';
import { loadWorkspace } from './workspace.mjs';
import { validatePolicy } from './prepared.mjs';

const fail = () => { throw new Error('Remote v2 check invocation refused; no retry/fallback'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Data-only validation/projection for tests and the trusted launcher. No exec,
// startup record, journal allocation or output-directory reconstruction here.
export async function resolveCheckLaunch(argv) {
  argv = structuredClone(argv);
  if (!Array.isArray(argv) || argv.length < 7 || argv.length > 200 || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || Buffer.byteLength(JSON.stringify(argv)) > 65536 || argv[0] !== '2' || argv[1] !== 'check'
    || !isUUID(argv[3]) || !(argv[4] === '-' || isUUID(argv[4])) || !/^[0-7]$/.test(argv[5])) fail();
  const [, , runtimePath, taskId, attemptText, indexText, command, ...args] = argv;
  const attempt = attemptText === '-' ? null : attemptText, index = Number(indexText), runtime = await runtimeFrom(runtimePath);
  return withTaskLock(runtime, taskId, true, async () => {
    const retained = await readCheckRequestForIndex(runtime, { task: taskId, attempt, index });
    if (!retained.dispatch || retained.started) fail();
    const request = retained.claim.request;
    const current = await prepareCheckRequest(runtimePath, { task: taskId, attempt, index, nonce: request.binding.nonce }, { createOutput: false });
    if (!same(current, request)) fail();
    const task = await loadWorkspace(runtime, taskId), profile = verificationProfile(task.verification), planned = task.checks[index];
    const values = { worktree: task.worktree, outputBase: join(task.directory, 'build-output'), kind: planned.kind };
    const expected = profile.args.flatMap(arg => arg === '{targets}' ? planned.targets
      : [arg.replace(/\{(worktree|outputBase|kind)\}/g, (_token, name) => values[name])]);
    if (command !== profile.command || !same(args, expected)) fail();
    const policy = await validatePolicy(task.execution);
    if (policy.settings.checkEntrypoint !== task.execution.checkLauncher) fail();
    return { runtimePath, worktree: task.worktree, sourceRoot: policy.settings.sourceRoot,
      args: [runtimePath, taskId, attemptText, indexText, request.binding.nonce, retained.claim.fingerprint] };
  });
}
async function immutable(path, executable = false) {
  if (typeof path !== 'string' || !path.startsWith('/nix/store/') || /[\x00-\x1f\x7f]/.test(path)) fail();
  const resolved = await realpath(path);
  if (!resolved.startsWith('/nix/store/')) fail();
  const metadata = await stat(resolved);
  if (!metadata.isFile() || metadata.mode & 0o022 || executable && !(metadata.mode & 0o111)) fail();
  return path;
}
export async function launchCheck(python, argv) {
  const selected = await resolveCheckLaunch(argv);
  await immutable(python, true);
  if (await realpath(selected.runtimePath) !== selected.runtimePath) fail();
  await immutable(selected.runtimePath);
  const script = await immutable(join(selected.sourceRoot, 'extensions/delegate/remote-check-sandbox.py'));
  if (process.cwd() !== selected.worktree) fail();
  const runtime = await runtimeFrom(selected.runtimePath);
  // No host/model HOME, agent sockets, credential variables or LD/NODE hooks.
  return withTaskLock(runtime, selected.args[1], true, () => new Promise((resolve, reject) => {
    const child = spawn(python, ['-B', script, ...selected.args], { cwd: selected.worktree, stdio: 'inherit',
      env: { HOME: '/nonexistent', PATH: runtime.path, LANG: 'C.UTF-8' } });
    child.once('error', reject); child.once('close', (code, signal) => resolve(signal || code === null ? 1 : code));
  }));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [python, ...args] = process.argv.slice(2);
  launchCheck(python, args).then(code => { process.exitCode = code; }).catch(() => {
    console.error('Remote check launcher refused/incomplete; retain evidence, no retry/fallback.'); process.exitCode = 77;
  });
}
