import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

export const INVALID_TOOL_LIMIT = 3;
export const INVALID_TOOL_ARTIFACT = 'invalid-tools.json';
export const INVALID_TOOL_ARTIFACT_LIMIT = 64 * 1024;
const safeName = name => typeof name === 'string' && /^[a-zA-Z0-9_.:-]{1,80}$/.test(name) ? name : '[invalid tool name]';

// Per worker process/attempt, cumulative rather than consecutive. Only finalized
// assistant calls to names outside the offered loadout count, never tool errors.
export function observeInvalidTools(pi, onTrip) {
  let count = 0, pending, stopped = false;
  const names = [];
  pi.on('message_end', event => {
    if (stopped || pending || event.message.role !== 'assistant') return;
    const calls = (event.message.content ?? []).filter(block => block.type === 'toolCall');
    if (!calls.length) return;
    const offered = new Set(pi.getActiveTools());
    for (const block of calls) {
      if (offered.has(block.name)) continue;
      count++;
      if (names.length < INVALID_TOOL_LIMIT) names.push(safeName(block.name));
    }
    if (count >= INVALID_TOOL_LIMIT) pending = {
      schemaVersion: 1, reason: 'invalid-tool-limit', limit: INVALID_TOOL_LIMIT, count, tools: [...names],
    };
  });
  // A batch can contain the third invalid call plus valid writes/checks. Once
  // tripped, block those too while Pi records the current batch's tool results.
  pi.on('tool_call', () => {
    if (pending || stopped) return { block: true, reason: 'Delegate stopped: invalid-tool-limit; retain work and logs for review' };
  });
  pi.on('turn_end', async (_event, ctx) => {
    if (!pending || stopped) return;
    stopped = true;
    try { await onTrip(pending); }
    finally { ctx.abort(); } // No next model turn, process signals, retry or cleanup.
  });
}

// Keep a guard trip a failure even if a CLI version reports a graceful abort as
// exit zero. Never echo malformed evidence or treat unreadable evidence as clear.
export async function invalidToolFailure(directory) {
  let record;
  try {
    const file = await open(join(directory, INVALID_TOOL_ARTIFACT), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid()) || before.mode & 0o022n
        || before.size > BigInt(INVALID_TOOL_ARTIFACT_LIMIT)) throw new Error('Unsafe worker guard artifact');
      const buffer = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const after = await file.stat({ bigint: true });
      if (bytesRead !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error('Worker guard artifact changed');
      record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await file.close(); }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    return { failureReason: 'invalid-tool-evidence' };
  }
  if (record?.schemaVersion !== 1 || record.reason !== 'invalid-tool-limit' || record.limit !== INVALID_TOOL_LIMIT ||
      !Number.isSafeInteger(record.count) || record.count < INVALID_TOOL_LIMIT ||
      !Array.isArray(record.tools) || record.tools.length !== INVALID_TOOL_LIMIT ||
      !record.tools.every(name => typeof name === 'string' && safeName(name) === name)) {
    return { failureReason: 'invalid-tool-evidence' };
  }
  return { failureReason: 'invalid-tool-limit', invalidTools: {
    limit: record.limit, count: record.count, tools: record.tools,
  } };
}
