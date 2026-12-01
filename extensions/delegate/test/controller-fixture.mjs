// Temporary LOCAL journal fixture; callbacks are fake unless a test explicitly
// supplies a model-free host API. No installed SSH/model/daemon is invoked.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sourceFixture, executable } from './source-transfer-fixture.mjs';
import { currentExecutionHost } from '../execution-host.mjs';
import { remoteSourceBase } from '../result-transfer.mjs';
import { createControllerIntent, dispatchControllerPreparation, dispatchControllerAdmission, inspectControllerIntent } from '../controller-intent.mjs';

export async function setupController(f) {
  const controllerRoot = join(f.dir, 'controller'), mirrorRoot = join(f.dir, 'local-mirrors'), state = join(f.dir, 'local-disposable');
  for (const root of [controllerRoot, mirrorRoot, state]) await mkdir(root, { mode: 0o700 });
  const expectedHost = await currentExecutionHost({ executionHostId: 'fixture-execution' });
  const options = { runtime: { ...f.runtime, flock: executable('flock'), state, executionHostId: 'fixture-controller', privateToken: 'MUST_NOT_COPY_CREDENTIALS' },
    controllerRoot, mirrorRoot, repo: f.repo, protectedRoots: [state],
    transport: { ssh: '/fixture/never-executed-ssh', target: 'fixture-execution', runner: '/fixed/not-installed-controller', operatorConfig: '/private/remote-operator.json',
      home: f.dir, path: process.env.PATH, expectedHost } };
  const input = { task: randomUUID(), preparationNonce: randomUUID(), admissionNonce: randomUUID(), expectedHost,
    plan: { environment: 'implementation', backend: 'pi', model: 'fixture/model', thinking: 'low', brief: 'PRIVATE_BRIEF for the frozen remote source.', checks: [] }, owner: { session: randomUUID(), name: 'controller fixture' } };
  const directory = join(controllerRoot, input.task), claimPath = join(controllerRoot, '.locks', `controller-${input.task}.json`);
  return { ...f, controllerRoot, mirrorRoot, state, options, input, directory, claimPath,
    fencePath: join(controllerRoot, '.locks', `controller-prepare-${input.task}.json`), admitFencePath: join(controllerRoot, '.locks', `controller-admit-${input.task}.json`),
    create: (req = input, config = options) => createControllerIntent(req, config),
    inspect: (req = { task: input.task, expectedHost: input.expectedHost }, config = options) => inspectControllerIntent(req, config),
    send: (fingerprint, callback, req = { task: input.task, expectedHost: input.expectedHost, expectedFingerprint: fingerprint }, config = options) => dispatchControllerPreparation(req, { ...config, send: callback }),
    admit: (fingerprint, callback, req = { task: input.task, expectedHost: input.expectedHost, expectedFingerprint: fingerprint }, config = options) => dispatchControllerAdmission(req, { ...config, send: callback }) };
}
export const controllerFixture = fn => sourceFixture(async f => fn(await setupController(f)));
export function preparationReply(frame) {
  const request = JSON.parse(frame.requestBytes);
  return { requestHash: frame.requestHash, result: { task: request.task, nonce: request.nonce, executionHost: request.expectedHost, preparation: 'PREPARED',
    sourceFingerprint: request.source.fingerprint, base: remoteSourceBase(request.source), accepted: false, admissionRequired: true } };
}
export function admissionReply(frame, phase = 'QUEUED') {
  const request = JSON.parse(frame.requestBytes);
  return { requestHash: frame.requestHash, result: { task: request.task, attempt: null, nonce: request.nonce, executionHost: request.expectedHost,
    admission: 'CONFIRMED', phase, id: 43, ...(phase === 'EXITED' ? { exitCode: 0 } : {}), accepted: false, reviewRequired: true } };
}
