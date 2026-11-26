// Fixed-operator SSH transport for read-only host protocol requests. No
// retries, local execution fallback, provider calls or mutation operations.
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { quote } from '../pueue/backend.ts';
import { HostProtocolError, MAX_RESPONSE_BYTES, encodeRequest, decodeJSON, validateRequest,
  validateResponse, validHost, sameHost, keys } from './host-protocol.mjs';

export function sshInvocation(config, input) {
  if (!keys(config, ['ssh', 'target', 'runner', 'operatorConfig', 'home', 'path', 'expectedHost'],
    ['ssh', 'target', 'runner', 'operatorConfig', 'home', 'path'])
    || !['ssh', 'runner', 'operatorConfig', 'home'].every(k => typeof config[k] === 'string'
      && isAbsolute(config[k]) && config[k].length <= 4096 && !/[\x00-\x1f]/.test(config[k]))
    || typeof config.path !== 'string' || !config.path || config.path.split(':').some(p => !isAbsolute(p) || /[\x00-\x1f]/.test(p))
    || typeof config.target !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,254}$/.test(config.target)
    || (config.expectedHost !== undefined && !validHost(config.expectedHost))) throw new HostProtocolError('INVALID_REQUEST');
  validateRequest(input);
  // Initial discovery is possible without a machine pin. It does not install a
  // pin or grant readiness. All task queries require a previously pinned host.
  if (input.operation !== 'describe' && !config.expectedHost) throw new HostProtocolError('HOST_MISMATCH');
  if (input.expectedHost && config.expectedHost && !sameHost(input.expectedHost, config.expectedHost)) throw new HostProtocolError('HOST_MISMATCH');
  const request = config.expectedHost ? { ...input, expectedHost: config.expectedHost } : input;
  const stdin = encodeRequest(request);
  return { command: config.ssh, args: ['-T', '-o', 'BatchMode=yes', '-o', 'IdentityAgent=none', '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectionAttempts=1',
    '-o', 'ConnectTimeout=8', '-o', 'PermitLocalCommand=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '--', config.target, `${quote(config.runner)} ${quote(config.operatorConfig)}`],
    env: { HOME: config.home, PATH: config.path, LANG: 'C.UTF-8' }, stdin, request };
}
export async function requestHost(config, input) {
  const plan = sshInvocation(config, input);
  const text = await new Promise((resolve, reject) => {
    const child = execFile(plan.command, plan.args, { env: plan.env, maxBuffer: MAX_RESPONSE_BYTES, encoding: 'utf8' }, (error, stdout) => {
      // Errors can embed argv, stderr and other host secrets. Never return them.
      // Stopping a failed/oversized SSH client does not stop a remote task.
      if (error) reject(new HostProtocolError('UNAVAILABLE'));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => {}); // EPIPE is handled by the process result.
    child.stdin?.end(plan.stdin);
  });
  return validateResponse(decodeJSON(text, MAX_RESPONSE_BYTES, 'INVALID_RESPONSE'), plan.request);
}
