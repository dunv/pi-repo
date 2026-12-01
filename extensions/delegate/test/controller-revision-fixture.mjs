// Temporary LOCAL journals and fake transport replies only. Actual host APIs are
// used only by tests that explicitly provide them; no installed endpoint/model.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { controllerFixture, preparationReply, admissionReply } from './controller-fixture.mjs';
import { dispatchControllerCollection } from '../controller-intent.mjs';
import { sealRemoteResult } from '../result-transfer.mjs';
import { validateSourceSnapshot } from '../source-transfer.mjs';

export async function retained(f, { createOnly = false } = {}) {
  const created = await f.create(), query = { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint };
  if (createOnly) return { created, query };
  await f.send(created.fingerprint, preparationReply); await f.admit(created.fingerprint, admissionReply);
  const ack = await dispatchControllerCollection(query, { ...f.options, send: async frame => {
    const intent = JSON.parse(await readFile(join(f.directory, 'intent.json'))), origin = JSON.parse(await readFile(join(f.directory, 'source.json')));
    const binding = { task: f.input.task, attempt: null, nonce: f.input.admissionNonce, host: f.input.expectedHost,
      sourceFingerprint: origin.fingerprint, sourceHead: origin.head.oid, sourceTree: validateSourceSnapshot(origin).baselineTree, base: intent.base };
    return { requestHash: frame.requestHash, result: sealRemoteResult(binding, 'a'.repeat(64), origin,
      { task: binding.task, attempt: null, nonce: binding.nonce, phase: 'EXITED', id: 43, exitCode: 0 }, [null, null, null]) };
  } });
  return { created, query: { ...query, expectedResultFingerprint: ack.resultFingerprint } };
}
export function candidateInput(query) {
  return { ...query, attempt: randomUUID(), preparationNonce: randomUUID(), admissionNonce: randomUUID(),
    plan: { backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'Explicit first follow-up; same host/workspace.' } };
}
export const dispatchInput = (input, created) => ({ task: input.task, expectedHost: input.expectedHost, expectedFingerprint: input.expectedFingerprint,
  expectedResultFingerprint: input.expectedResultFingerprint, attempt: input.attempt, expectedRevisionFingerprint: created.revisionFingerprint });
export function revisionReply(frame) {
  const req = JSON.parse(frame.requestBytes);
  return { requestHash: frame.requestHash, result: { task: req.task, attempt: req.attempt, nonce: req.nonce, previousNonce: req.expectedNonce,
    executionHost: req.expectedHost, revisionPreparation: 'PREPARED', accepted: false, admissionRequired: true, workerAdmitted: false } };
}
export function revisionAdmissionReply(frame, phase = 'QUEUED') {
  const req = JSON.parse(frame.requestBytes);
  return { requestHash: frame.requestHash, result: { task: req.task, attempt: req.attempt, nonce: req.nonce,
    executionHost: req.expectedHost, admission: 'CONFIRMED', phase, id: 44, ...(phase === 'EXITED' ? { exitCode: 0 } : {}), accepted: false, reviewRequired: true } };
}
export const fixture = fn => controllerFixture(async f => {
  const { query } = await retained(f), input = candidateInput(query);
  await fn({ ...f, query, revisionInput: input });
});
