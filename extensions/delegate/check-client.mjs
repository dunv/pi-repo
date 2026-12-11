// Worker-side transport only: no runtime loading, process spawn, host locks,
// command selection or resends. A dropped reply leaves host execution untouched.
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import { keys, isUUID } from './host-protocol.mjs';
import { CHECK_REQUEST_LIMIT, CHECK_REPLY_LIMIT } from './check-wire.mjs';

const failure = () => new Error('Remote check failed/incomplete; inspect trusted host evidence, do not retry/fallback');
export function createCheckClient(environment, count) {
  const path = environment.PI_DELEGATE_CHECK_SOCKET, capability = environment.PI_DELEGATE_CHECK_CAPABILITY;
  if (typeof path !== 'string' || !isAbsolute(path) || Buffer.byteLength(path) > 103 || /[\x00-\x1f]/.test(path)
    || typeof capability !== 'string' || !/^[a-f0-9]{64}$/.test(capability)
    || !Number.isInteger(count) || count < 1 || count > 8) throw failure();
  const selected = new Set(), pending = new Set();
  let closed = false;
  return {
    close() { closed = true; for (const cancel of pending) cancel(); },
    async check(index, signal) {
      if (closed || !Number.isInteger(index) || index < 0 || index >= count || selected.has(index)) throw failure();
      // Even connection failure consumes this client index. There is no safe
      // inference from a transport failure that authorizes another send.
      selected.add(index);
      if (signal?.aborted) throw failure();
      const request = JSON.stringify({ version: 1, capability, index });
      if (Buffer.byteLength(request) > CHECK_REQUEST_LIMIT) throw failure();
      const result = await new Promise((resolve, reject) => {
        const socket = createConnection({ path });
        let data = Buffer.alloc(0), done = false;
        const finish = (error, value) => {
          if (done) return; done = true;
          pending.delete(cancel); signal?.removeEventListener('abort', cancel);
          socket.destroy(); error ? reject(failure()) : resolve(value);
        };
        const cancel = () => finish(true);
        pending.add(cancel); signal?.addEventListener('abort', cancel, { once: true });
        socket.once('connect', () => socket.end(request));
        socket.on('error', () => finish(true));
        socket.on('data', chunk => {
          if (data.length + chunk.length > CHECK_REPLY_LIMIT) { finish(true); return; }
          data = Buffer.concat([data, chunk]);
        });
        socket.once('end', () => {
          try {
            const value = JSON.parse(data.toString('utf8'));
            if (!keys(value, ['version', 'index', 'nonce', 'state', 'passed', 'code', 'signal', 'replayAllowed'])
              || value.version !== 1 || value.index !== index || !isUUID(value.nonce)
              || !['COMPLETE', 'STALE', 'INCOMPLETE'].includes(value.state) || typeof value.passed !== 'boolean'
              || value.replayAllowed !== false || !(value.code === null || Number.isInteger(value.code) && value.code >= 0 && value.code <= 255)
              || !(value.signal === null || typeof value.signal === 'string' && /^SIG[A-Z0-9]+$/.test(value.signal))
              || value.passed && (value.state !== 'COMPLETE' || value.code !== 0 || value.signal !== null)) throw failure();
            finish(false, value);
          } catch { finish(true); }
        });
        socket.once('close', () => { if (!done) finish(true); });
      });
      if (result.state !== 'COMPLETE' || !result.passed) throw failure();
      return result;
    },
  };
}
