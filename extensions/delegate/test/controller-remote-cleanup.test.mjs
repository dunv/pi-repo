// Temporary LOCAL journals/Git/inert mirrors + fake host callbacks. No live
// SSH, worker, model, backend mutation or retained remote workspace deletion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat, readdir, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { controllerFixture } from './controller-fixture.mjs';
import { retained, candidateInput, dispatchInput, revisionReply, revisionAdmissionReply } from './controller-revision-fixture.mjs';
import { createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission, dispatchControllerRevisionCollection,
  materializeControllerInitialReview, materializeControllerRevisionReview, readControllerInitialResult, readControllerRevisionResult,
  cleanupControllerInitialReview, cleanupControllerRevisionReview, dispatchControllerInitialRemoteCleanup, dispatchControllerRevisionRemoteCleanup } from '../controller-intent.mjs';
import { sealRemoteResult } from '../result-transfer.mjs';
import { digest } from '../core.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
async function setup(f, revision, { materialize = true } = {}) {
  const { query: initialQuery } = await retained(f); let query = initialQuery;
  if (revision) {
    const input = candidateInput(query), candidate = await createControllerRevisionIntent(input, f.options), req = dispatchInput(input, candidate);
    await dispatchControllerRevisionPreparation(req, { ...f.options, send: revisionReply });
    await dispatchControllerRevisionAdmission(req, { ...f.options, send: revisionAdmissionReply });
    const ack = await dispatchControllerRevisionCollection(req, { ...f.options, send: async frame => {
      const previous = JSON.parse(await readFile(join(f.directory, 'collect-result.json')));
      const binding = { ...previous.binding, attempt: input.attempt, nonce: input.admissionNonce,
        revision: { preparationNonce: input.preparationNonce, previousNonce: f.input.admissionNonce, previousFingerprint: previous.fingerprint } };
      return { requestHash: frame.requestHash, result: sealRemoteResult(binding, 'b'.repeat(64), previous.source,
        { task: binding.task, attempt: binding.attempt, nonce: binding.nonce, phase: 'EXITED', id: 44, exitCode: 0 }, [null, null, null]) };
    } });
    query = { ...req, expectedRevisionResultFingerprint: ack.resultFingerprint };
  }
  const review = materialize ? await (revision ? materializeControllerRevisionReview : materializeControllerInitialReview)(query, f.options) : null;
  // Independently supplied REMOTE path expectations; never local FS identities.
  const repo = '/remote/private/sources/' + f.input.task;
  const request = { ...query, expectedRemoved: [repo + '.worktrees', repo, '/remote/private/state/' + f.input.task],
    disposition: 'discarded', summary: 'Retained exact result and outcome; remote scratch only.' };
  const operation = revision ? 'revision-remote-cleanup' : 'remote-cleanup';
  const fencePath = join(f.controllerRoot, '.locks', `controller-${operation}-${f.input.task}.json`);
  const replyPath = join(f.directory, `${operation}-reply.json`), completePath = join(f.directory, `${operation}-complete.json`);
  function response(frame) {
    const req = JSON.parse(frame.requestBytes);
    return { requestHash: frame.requestHash, result: { task: req.task, ...(revision ? { attempt: req.attempt } : {}), executionHost: req.expectedHost,
      disposition: req.disposition, summary: req.summary, removed: [...request.expectedRemoved], localMirrorCleanup: false, archived: false } };
  }
  return { ...f, initialQuery, query, review, request, operation, fencePath, replyPath, completePath, response,
    cleanup: (input = request, options = {}) => (revision ? dispatchControllerRevisionRemoteCleanup : dispatchControllerInitialRemoteCleanup)(input, { ...f.options, send: response, ...options }),
    read: () => (revision ? readControllerRevisionResult : readControllerInitialResult)(query, f.options),
    stage: async () => { const seen = await f.inspect(); return revision ? seen.firstRevision.remoteCleanupDispatch : seen.remoteCleanupDispatch; } };
}
const fixture = (revision, fn, options) => controllerFixture(async f => fn(await setup(f, revision, options)));

for (const revision of [false, true]) {
  const kind = revision ? 'FIRST' : 'INITIAL';
  test(`${kind}: remote cleanup sends once after durable fence/send, binds independent expectations, preserves all local data`, () => fixture(revision, async f => {
    const originals = new Map(await Promise.all((await readdir(f.directory)).map(async name => [name, await readFile(join(f.directory, name))])));
    const index = await readFile(join(f.repo, '.git', 'index')), saved = (await f.read()).result; let calls = 0;
    const result = await f.cleanup(undefined, { send: async frame => {
      calls++; assert.equal(frame.operation, f.operation); assert.equal(frame.requestHash, digest(frame.requestBytes));
      assert.deepEqual(frame.transport, f.options.transport); assert.ok((await lstat(f.fencePath)).isFile());
      assert.ok((await lstat(join(f.directory, `${f.operation}-send.json`))).isFile());
      const request = JSON.parse(frame.requestBytes);
      assert.equal(request.expectedNonce, saved.binding.nonce); assert.equal(request.expectedFingerprint, saved.fingerprint);
      assert.equal(request.attempt, revision ? saved.binding.attempt : undefined); assert.equal(request.expectedRemoved, undefined);
      return f.response(frame);
    } });
    assert.equal(calls, 1); assert.equal(result.dispatch, 'ACKNOWLEDGED'); assert.equal(result.remoteState, 'UNVERIFIED'); assert.equal(result.accepted, false);
    assert.equal(result.localMirrorCleanup, false); assert.deepEqual(result.removed, f.request.expectedRemoved); assert.equal(await f.stage(), 'ACKNOWLEDGED');
    for (const [name, bytes] of originals) assert.deepEqual(await readFile(join(f.directory, name)), bytes);
    assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index); assert.ok((await lstat(f.review.mirror)).isDirectory());
    assert.equal((await f.read()).result.fingerprint, revision ? f.query.expectedRevisionResultFingerprint : f.query.expectedResultFingerprint);
    await assert.rejects(f.cleanup(undefined, { send: () => { calls++; } }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
  }));

  test(`${kind}: invalid handles, paths and disposition or cancellation refuse before any cleanup send`, () => fixture(revision, async f => {
    let calls = 0;
    const patches = [{ expectedFingerprint: '0'.repeat(64) }, { expectedResultFingerprint: '0'.repeat(64) }, { expectedHost: { ...f.request.expectedHost, id: 'foreign' } },
      { expectedRemoved: undefined }, { expectedRemoved: [...f.request.expectedRemoved].reverse() }, { expectedRemoved: [f.request.expectedRemoved[0], f.request.expectedRemoved[1], f.request.expectedRemoved[1]] },
      { expectedRemoved: f.request.expectedRemoved.map(p => p + '/..') }, { expectedRemoved: ['/unsafe', '/unsafe', '/unsafe'] },
      { expectedNonce: randomUUID() }, { disposition: 'other' }, { summary: '' }, { summary: 'x'.repeat(2001) }];
    if (revision) patches.push({ attempt: randomUUID() }, { expectedRevisionFingerprint: '0'.repeat(64) }, { expectedRevisionResultFingerprint: '0'.repeat(64) });
    for (const patch of patches) {
      await assert.rejects(f.cleanup({ ...f.request, ...patch }, { send: () => { calls++; } })); await absent(f.fencePath);
    }
    await assert.rejects(f.cleanup(undefined, { guard: () => { throw new Error('cancel'); }, send: () => { calls++; } }));
    await absent(f.fencePath); assert.equal(calls, 0);
  }));

  test(`${kind}: collection alone is not reviewed-result authority`, () => fixture(revision, async f => {
    let calls = 0; await assert.rejects(f.cleanup(undefined, { send: () => { calls++; } })); assert.equal(calls, 0); await absent(f.fencePath);
  }, { materialize: false }));

  test(`${kind}: lost remote reply is permanently uncertain, including after whole mutable bundle loss`, () => fixture(revision, async f => {
    let calls = 0;
    await assert.rejects(f.cleanup(undefined, { send: () => { calls++; throw new Error('PRIVATE_LOST_REPLY'); } }), e => e.code === 'DISPATCH_UNKNOWN' && !e.message.includes('PRIVATE_'));
    assert.equal(await f.stage(), 'SEND_RECORDED'); await absent(f.replyPath); await absent(f.completePath);
    await assert.rejects(f.cleanup(undefined, { send: () => { calls++; } }), e => e.code === 'ALREADY_CLAIMED');
    await rm(f.directory, { recursive: true }); assert.equal(await f.stage(), 'CLAIM_RECORDED');
    await assert.rejects(f.cleanup(undefined, { send: () => { calls++; } }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1); await absent(f.directory);
    if (!revision) await assert.rejects(createControllerRevisionIntent(candidateInput(f.initialQuery), f.options), e => e.code === 'ALREADY_CLAIMED');
  }));

  test(`${kind}: missing completion marker remains historical reply evidence with no marker repair or redispatch`, () => fixture(revision, async f => {
    await f.cleanup(); const reply = await readFile(f.replyPath); await rm(f.completePath);
    assert.equal(await f.stage(), 'REPLY_RECORDED'); await assert.rejects(f.cleanup(), e => e.code === 'ALREADY_CLAIMED');
    await absent(f.completePath); assert.deepEqual(await readFile(f.replyPath), reply);
  }));

  test(`${kind}: NO_PLAN, absent paths, SSH zero and mismatched replies cannot fabricate cleanup acknowledgement`, () => fixture(revision, async f => {
    await assert.rejects(f.cleanup(undefined, { send: frame => ({ requestHash: frame.requestHash, result: { task: f.input.task, cleanup: 'NO_PLAN',
      pathsPresent: { worktrees: false, repo: false, scratch: false }, historicalCompletion: false, recovery: 'INSPECT_ONLY', accepted: false } }) }), e => e.code === 'DISPATCH_UNKNOWN');
    assert.equal(await f.stage(), 'SEND_RECORDED'); await absent(f.replyPath); await absent(f.completePath);
    await assert.rejects(f.cleanup(), e => e.code === 'ALREADY_CLAIMED');
  }));

  test(`${kind}: changed local retained prefix after callback keeps actual remote outcome unknown`, () => fixture(revision, async f => {
    await assert.rejects(f.cleanup(undefined, { send: async frame => {
      const response = f.response(frame); await rm(join(f.directory, revision ? 'revision-review-complete.json' : 'review-complete.json')); return response;
    } }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(f.replyPath); await absent(f.completePath); await assert.rejects(f.cleanup(), e => e.code === 'ALREADY_CLAIMED');
  }));

  test(`${kind}: origin replacement before dispatch blocks, but unrelated local content changes are preserved`, () => fixture(revision, async f => {
    await writeFile(join(f.repo, 'source.txt'), 'new independent local work');
    await rename(f.repo, f.repo + '-original'); await mkdir(f.repo);
    await assert.rejects(f.cleanup()); await absent(f.fencePath);
    await rm(f.repo, { recursive: true }); await rename(f.repo + '-original', f.repo);
    await f.cleanup(); assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'new independent local work');
  }));

  test(`${kind}: caller mutation does not change remote request, retained roots, disposition or summary`, () => fixture(revision, async f => {
    const input = structuredClone(f.request), options = { ...f.options, send: f.response };
    options.guard = () => { input.expectedRemoved[0] = '/different'; input.summary = 'different'; input.disposition = 'used'; };
    const result = await (revision ? dispatchControllerRevisionRemoteCleanup : dispatchControllerInitialRemoteCleanup)(input, options);
    assert.deepEqual(result.removed, f.request.expectedRemoved); assert.equal(result.summary, f.request.summary); assert.equal(result.disposition, f.request.disposition);
  }));

  test(`${kind}: local mirror cleanup remains independent before AND after remote cleanup dispatch`, () => fixture(revision, async f => {
    await (revision ? cleanupControllerRevisionReview : cleanupControllerInitialReview)({ ...f.query, expectedIdentity: f.review.mirrorIdentity,
      disposition: 'discarded', summary: 'Retained local evidence first.' }, f.options);
    await absent(f.review.mirror); await f.cleanup(); assert.equal(await f.stage(), 'ACKNOWLEDGED');
    assert.equal((await f.read()).result.binding.task, f.input.task);
  }));

  test(`${kind}: remote acknowledgement does not authorize or prevent separate exact local mirror cleanup`, () => fixture(revision, async f => {
    await f.cleanup(); assert.ok((await lstat(f.review.mirror)).isDirectory());
    const result = await (revision ? cleanupControllerRevisionReview : cleanupControllerInitialReview)({ ...f.query, expectedIdentity: f.review.mirrorIdentity,
      disposition: 'discarded', summary: 'Now remove the separate local inert mirror.' }, f.options);
    assert.equal(result.remoteCleanup, false); await absent(f.review.mirror); assert.equal(await f.stage(), 'ACKNOWLEDGED');
  }));

  test(`${kind}: changed permanent fence or send record after callback refuses without retaining a reply`, () => fixture(revision, async f => {
    await assert.rejects(f.cleanup(undefined, { send: async frame => {
      const response = f.response(frame), saved = JSON.parse(await readFile(f.fencePath));
      saved.expectedRemoved[2] = '/different/state/' + f.input.task; await writeFile(f.fencePath, JSON.stringify(saved)); return response;
    } }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(f.replyPath); await assert.rejects(f.cleanup(), e => e.code === 'ALREADY_CLAIMED');
  }));

  test(`${kind}: known orphan cleanup files or incompatible frozen transport never grant send authority`, () => fixture(revision, async f => {
    await assert.rejects(f.cleanup(undefined, { transport: { ...f.options.transport, target: 'other-host' } })); await absent(f.fencePath);
    await writeFile(f.replyPath, '{}', { mode: 0o600 }); await assert.rejects(f.cleanup()); await assert.rejects(f.stage()); await absent(f.fencePath);
  }));

  test(`${kind}: concurrent remote cleanup dispatches invoke at most one callback`, () => fixture(revision, async f => {
    let calls = 0; const send = frame => { calls++; return f.response(frame); };
    const outcomes = await Promise.allSettled([f.cleanup(undefined, { send }), f.cleanup(undefined, { send })]);
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1); assert.equal(await f.stage(), 'ACKNOWLEDGED');
  }));
}

for (const mode of ['hash', 'task', 'host', 'attempt', 'removed', 'extra', 'local', 'archived', 'summary']) {
  test(`invalid cleanup reply ${mode} stays unacknowledged and cannot be retried`, () => fixture(true, async f => {
    await assert.rejects(f.cleanup(undefined, { send: frame => {
      const response = f.response(frame), r = response.result;
      if (mode === 'hash') response.requestHash = '0'.repeat(64);
      if (mode === 'task') r.task = randomUUID();
      if (mode === 'host') r.executionHost.id = 'foreign';
      if (mode === 'attempt') r.attempt = randomUUID();
      if (mode === 'removed') r.removed[2] = '/different';
      if (mode === 'extra') r.exitCode = 0;
      if (mode === 'local') r.localMirrorCleanup = true;
      if (mode === 'archived') r.archived = true;
      if (mode === 'summary') r.summary = 'different';
      return response;
    } }), e => e.code === 'DISPATCH_UNKNOWN');
    await absent(f.replyPath); assert.equal(await f.stage(), 'SEND_RECORDED'); await assert.rejects(f.cleanup(), e => e.code === 'ALREADY_CLAIMED');
  }));
}

test('INITIAL cleanup permanently blocks new candidates; FIRST candidates block the old cleanup path', async () => {
  await fixture(false, async f => {
    await f.cleanup(); await assert.rejects(createControllerRevisionIntent(candidateInput(f.initialQuery), f.options), e => e.code === 'ALREADY_CLAIMED');
  });
  await fixture(true, async f => {
    await assert.rejects(dispatchControllerInitialRemoteCleanup({ ...f.initialQuery, expectedRemoved: f.request.expectedRemoved, disposition: 'discarded', summary: 'Old initial API.' },
      { ...f.options, send: () => assert.fail('must not dispatch') }));
    await absent(join(f.controllerRoot, '.locks', `controller-remote-cleanup-${f.input.task}.json`));
  });
});

test('orphan remote cleanup records block inspection, early sends and candidate creation', async () => {
  for (const name of ['remote-cleanup-send.json', 'revision-remote-cleanup-reply.json']) await controllerFixture(async f => {
    const created = await f.create(); await writeFile(join(f.directory, name), '{}', { mode: 0o600 });
    await assert.rejects(f.send(created.fingerprint, () => assert.fail('no send'))); await absent(f.fencePath); await assert.rejects(f.inspect());
  });
  await fixture(false, async f => {
    await writeFile(join(f.directory, 'revision-remote-cleanup-send.json'), '{}', { mode: 0o600 });
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.initialQuery), f.options));
    await absent(join(f.controllerRoot, '.locks', `controller-revision-${f.input.task}.json`));
  });
});
