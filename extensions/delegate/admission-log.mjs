// Read-only bounded logs for explicit INITIAL or FIRST-revision admission.
// A receipt binds log identity even if enqueue completion was lost. Logs never
// authorize recovery/replay, provider success, stopped descendants or cleanup.
import { readFile } from 'node:fs/promises';
import { runtimeFrom, digest } from './core.mjs';
import { withTaskLock } from './lock.mjs';
import { sliceLog } from '../pueue/backend.ts';
import { inspectAdmission } from './admission.mjs';
import { inspectRemoteRevisionAdmission } from './remote-revision-admission.mjs';
import { keys, isUUID, validHost, HostProtocolError, validateAdmissionStatus, validateRevisionAdmissionStatus, validateLogSlice } from './host-protocol.mjs';

const fail = () => { throw new HostProtocolError('UNAVAILABLE'); };
export async function readAdmissionLog(runtimePath, input, { backend } = {}) {
  if (!keys(input, ['task', 'attempt', 'nonce', 'expectedHost', 'offset', 'limit'], ['task', 'attempt', 'nonce', 'expectedHost'])
    || !isUUID(input.task) || !(input.attempt === null || isUUID(input.attempt)) || !isUUID(input.nonce) || !validHost(input.expectedHost)
    || input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)
    || input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 16384)) {
    throw new HostProtocolError('INVALID_REQUEST');
  }
  const req = structuredClone(input);
  try {
    const bytes = await readFile(runtimePath), runtime = await runtimeFrom(runtimePath), seal = digest(bytes);
    if (JSON.stringify(runtime) !== JSON.stringify(JSON.parse(bytes))) fail();
    // Retain this shared lock across BOTH inspections and the log read. The
    // inspectors take compatible nested shared locks; no exclusive lock upgrade.
    return await withTaskLock(runtime, req.task, true, async () => {
      const inspect = req.attempt === null ? inspectAdmission : inspectRemoteRevisionAdmission;
      const validate = req.attempt === null ? validateAdmissionStatus : validateRevisionAdmissionStatus;
      const query = { task: req.task, expectedHost: req.expectedHost, nonce: req.nonce,
        ...(req.attempt === null ? {} : { attempt: req.attempt }) };
      const before = await inspect(runtimePath, query, { backend });
      if (!validate(before, req) || !before.receiptVerified || digest(await readFile(runtimePath)) !== seal) fail();
      const { path: _path, ...log } = await sliceLog(backend.logPath(before.id), req.offset, req.limit ?? 4096);
      if (!validateLogSlice(log, req)) fail();
      const after = await inspect(runtimePath, query, { backend });
      // Current phases may progress while reading; identity/admission bindings
      // cannot. The inspector rechecks numeric ID AND receipt creation time.
      if (!validate(after, req) || !after.receiptVerified || after.id !== before.id
        || after.recordStage !== before.recordStage || after.runtimeMatches !== before.runtimeMatches
        || digest(await readFile(runtimePath)) !== seal) fail();
      return { status: after, log };
    });
  } catch (error) {
    throw new HostProtocolError(error?.code === 'HOST_MISMATCH' ? 'HOST_MISMATCH' : 'UNAVAILABLE');
  }
}
