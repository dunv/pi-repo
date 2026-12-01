// Real temporary LOCAL journals/mirrors/Git/locks only. No live task cleanup,
// remote send, model, daemon, worker, systemd or check execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, lstat, readdir, symlink, link, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { controllerFixture } from './controller-fixture.mjs';
import { retained, candidateInput, dispatchInput, revisionReply, revisionAdmissionReply } from './controller-revision-fixture.mjs';
import { createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission, dispatchControllerRevisionCollection,
  readControllerInitialResult, readControllerRevisionResult, materializeControllerInitialReview, materializeControllerRevisionReview,
  cleanupControllerInitialReview, cleanupControllerRevisionReview } from '../controller-intent.mjs';
import { sealRemoteResult, importRemoteResult } from '../result-transfer.mjs';
import { exportSourceSnapshot } from '../source-transfer.mjs';
import { withTaskLock } from '../lock.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
async function setup(f, revision) {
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
  const materialize = revision ? materializeControllerRevisionReview : materializeControllerInitialReview;
  const review = await materialize(query, f.options), operation = revision ? 'revision-review-cleanup' : 'review-cleanup';
  const request = { ...query, expectedIdentity: review.mirrorIdentity, disposition: 'discarded', summary: 'Retained exact envelopes; local inert mirror only.' };
  return { ...f, query, initialQuery, review, request, operation,
    intentPath: join(f.directory, `${operation}-intent.json`), replyPath: join(f.directory, `${operation}-reply.json`), completePath: join(f.directory, `${operation}-complete.json`),
    cleanup: (input = request, options = {}) => (revision ? cleanupControllerRevisionReview : cleanupControllerInitialReview)(input, { ...f.options, ...options }),
    read: () => (revision ? readControllerRevisionResult : readControllerInitialResult)(query, f.options),
    stage: async () => { const seen = await f.inspect(); return revision ? seen.firstRevision.reviewCleanup : seen.reviewCleanup; } };
}
const fixture = (revision, fn) => controllerFixture(async f => fn(await setup(f, revision)));
async function oldRecords(f) {
  const names = await readdir(f.directory);
  return new Map(await Promise.all(names.map(async name => [name, await readFile(join(f.directory, name))])));
}

for (const revision of [false, true]) {
  const kind = revision ? 'FIRST' : 'INITIAL';
  test(`${kind}: exact local mirror cleanup preserves all durable evidence/source/locks and never invokes remote transport`, () => fixture(revision, async f => {
    const before = await oldRecords(f), locks = (await readdir(join(f.controllerRoot, '.locks'))).sort(), index = await readFile(join(f.repo, '.git', 'index'));
    const result = await f.cleanup(undefined, { send: () => assert.fail('local cleanup must not invoke transport') });
    assert.equal(result.cleanup, 'ACKNOWLEDGED'); assert.equal(result.remoteCleanup, false); assert.equal(result.archived, false); assert.equal(result.accepted, false);
    assert.equal(result.remoteState, 'UNVERIFIED'); assert.equal(result.removed, f.review.mirror); await absent(f.review.mirror);
    assert.equal(await f.stage(), 'ACKNOWLEDGED');
    for (const [name, bytes] of before) assert.deepEqual(await readFile(join(f.directory, name)), bytes);
    assert.deepEqual((await readdir(join(f.controllerRoot, '.locks'))).sort(), locks); // no permanent local disposal claim
    assert.deepEqual(await readFile(join(f.repo, '.git', 'index')), index); assert.equal((await exportSourceSnapshot(f.repo, f.options.runtime)).fingerprint, f.source.fingerprint);
    const saved = await f.read(); assert.equal(saved.result.version, revision ? 2 : 1); assert.equal(saved.accepted, false);
    assert.equal((await readControllerInitialResult(f.initialQuery, f.options)).result.version, 1);
    await assert.rejects(f.cleanup(), e => e.code === 'ALREADY_ACKNOWLEDGED');
    await assert.rejects((revision ? materializeControllerRevisionReview : materializeControllerInitialReview)(f.query, f.options), e => e.code === 'ALREADY_CLAIMED');
  }));

  test(`${kind}: invalid identities/hashes/disposition/summary and cancellation refuse before recording a cleanup intent`, () => fixture(revision, async f => {
    for (const patch of [{ expectedIdentity: undefined }, { expectedIdentity: { ...f.request.expectedIdentity, materialization: randomUUID() } },
      { expectedIdentity: { ...f.request.expectedIdentity, inode: f.request.expectedIdentity.inode + 1 } }, { expectedFingerprint: undefined },
      { expectedResultFingerprint: '0'.repeat(64) }, { disposition: 'unknown' }, { summary: '' }, { summary: 'x'.repeat(2001) }, { mirror: f.review.mirror }]) {
      await assert.rejects(f.cleanup({ ...f.request, ...patch })); await absent(f.intentPath);
    }
    if (revision) for (const patch of [{ expectedRevisionResultFingerprint: undefined }, { expectedRevisionFingerprint: '0'.repeat(64) }]) {
      await assert.rejects(f.cleanup({ ...f.request, ...patch })); await absent(f.intentPath);
    }
    await assert.rejects(f.cleanup(undefined, { guard: () => { throw new Error('cancel'); } })); await absent(f.intentPath); assert.ok((await lstat(f.review.mirror)).isDirectory());
  }));

  test(`${kind}: interrupted closing remains passive; an explicit identical request can finish only the exact validated subset`, () => fixture(revision, async f => {
    let guards = 0;
    await assert.rejects(f.cleanup(undefined, { guard: () => { if (++guards === 3) throw new Error('pause after mirror closing'); } }), e => e.code === 'CLEANUP_UNKNOWN');
    assert.equal(await f.stage(), 'REQUEST_RECORDED'); assert.ok((await lstat(join(f.review.mirror, 'mirror-cleanup.json'))).isFile());
    const intent = await readFile(f.intentPath); await rm(join(f.review.mirror, 'current', 'source.txt'));
    assert.equal(await f.stage(), 'REQUEST_RECORDED'); assert.ok((await lstat(f.review.mirror)).isDirectory()); // inspection never resumes deletion
    await assert.rejects(f.cleanup({ ...f.request, summary: 'different transaction' }));
    const result = await f.cleanup(); assert.equal(result.cleanup, 'ACKNOWLEDGED'); await absent(f.review.mirror); assert.deepEqual(await readFile(f.intentPath), intent);
    assert.equal(await f.stage(), 'ACKNOWLEDGED'); assert.equal((await f.read()).result.fingerprint, f.review.fingerprint);
  }));

  test(`${kind}: missing target is unknown, never historical cleanup proof or permission to recreate a mirror`, () => fixture(revision, async f => {
    await rm(f.review.mirror, { recursive: true }); await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    assert.equal(await f.stage(), 'REQUEST_RECORDED'); await absent(f.replyPath); await absent(f.completePath);
    await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN'); assert.equal(await f.stage(), 'REQUEST_RECORDED');
  }));

  test(`${kind}: a valid recorded cleanup reply with missing completion marker remains inspect-only`, () => fixture(revision, async f => {
    await f.cleanup(); await rm(f.completePath); const reply = await readFile(f.replyPath);
    assert.equal(await f.stage(), 'REPLY_RECORDED'); await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    await absent(f.completePath); await absent(f.review.mirror); assert.deepEqual(await readFile(f.replyPath), reply);
  }));

  test(`${kind}: active mirror locks and protected sessions block removal, with fresh current guards on explicit continuation`, () => fixture(revision, async f => {
    await withTaskLock({ ...f.options.runtime, state: f.mirrorRoot }, f.input.task, true, async () => {
      await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    });
    assert.ok((await lstat(f.review.mirror)).isDirectory()); assert.equal(await f.stage(), 'REQUEST_RECORDED');
    await assert.rejects(f.cleanup(undefined, { sessionFiles: [join(f.review.mirror, 'current', 'source.txt')] }), e => e.code === 'CLEANUP_UNKNOWN');
    assert.ok((await lstat(f.review.mirror)).isDirectory());
    await f.cleanup(); await absent(f.review.mirror);
  }));

  test(`${kind}: recreated same-result mirror is never adopted under the historical materialization identity`, () => fixture(revision, async f => {
    const saved = await f.read(); await rm(f.review.mirror, { recursive: true });
    const replacement = await importRemoteResult(saved.result, { binding: saved.binding, origin: saved.origin, ...(revision ? { previous: saved.previous } : {}),
      repo: f.repo, originIdentity: saved.originIdentity, runtime: f.options.runtime, mirrorRoot: f.mirrorRoot });
    assert.notEqual(replacement.materialization, f.review.materialization);
    await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    await assert.rejects(f.cleanup({ ...f.request, expectedIdentity: replacement.mirrorIdentity }));
    assert.ok((await lstat(replacement.mirror)).isDirectory()); await absent(f.replyPath);
  }));

  test(`${kind}: unexpected journal/data, changed bytes and external links are preserved rather than extending cleanup scope`, () => fixture(revision, async f => {
    const extra = join(f.review.mirror, 'operational-journal'), external = join(f.dir, 'shared-target'), target = join(f.review.mirror, 'current', 'source.txt');
    await writeFile(extra, 'unknown data must survive'); await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    assert.equal(await readFile(extra, 'utf8'), 'unknown data must survive'); await rm(extra);
    const original = await readFile(target); await writeFile(target, 'changed bytes'); await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    assert.equal(await readFile(target, 'utf8'), 'changed bytes'); await rm(target); await writeFile(external, 'shared target must survive', { mode: 0o600 });
    await symlink(external, target); await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN'); await rm(target);
    await link(external, target); await assert.rejects(f.cleanup(), e => e.code === 'CLEANUP_UNKNOWN');
    assert.equal(await readFile(external, 'utf8'), 'shared target must survive'); await rm(target); await writeFile(target, original, { mode: 0o600 });
    await f.cleanup(); assert.equal(await readFile(external, 'utf8'), 'shared target must survive'); await absent(f.review.mirror);
  }));

  test(`${kind}: current original repository identity must remain independent; content drift is allowed but identity replacement blocks`, () => fixture(revision, async f => {
    await writeFile(join(f.repo, 'source.txt'), 'new independent local work');
    await rename(f.repo, f.repo + '-original'); await mkdir(f.repo);
    await assert.rejects(f.cleanup()); await absent(f.intentPath); assert.ok((await lstat(f.review.mirror)).isDirectory());
  }));

  test(`${kind}: unrelated origin content edits are preserved while the exact old inert mirror is removable`, () => fixture(revision, async f => {
    await writeFile(join(f.repo, 'source.txt'), 'new independent local work');
    await f.cleanup(); await absent(f.review.mirror);
    assert.equal(await readFile(join(f.repo, 'source.txt'), 'utf8'), 'new independent local work');
    assert.equal((await f.read()).result.fingerprint, f.review.fingerprint);
  }));

  test(`${kind}: forged/out-of-order cleanup metadata never becomes an absent transaction or deletion manifest`, () => fixture(revision, async f => {
    await writeFile(f.replyPath, '{}', { mode: 0o600 }); await assert.rejects(f.stage()); await assert.rejects(f.cleanup());
    assert.ok((await lstat(f.review.mirror)).isDirectory()); await rm(f.replyPath);
    await writeFile(f.intentPath, 'null', { mode: 0o600 }); await assert.rejects(f.stage()); await assert.rejects(f.cleanup());
    assert.ok((await lstat(f.review.mirror)).isDirectory());
  }));

  test(`${kind}: caller mutation cannot change the chosen identity, disposition or summary during cleanup`, () => fixture(revision, async f => {
    const input = structuredClone(f.request), options = { ...f.options };
    options.guard = () => { input.expectedIdentity.materialization = randomUUID(); input.disposition = 'used'; input.summary = 'not the frozen request'; };
    const result = await (revision ? cleanupControllerRevisionReview : cleanupControllerInitialReview)(input, options);
    assert.equal(result.disposition, f.request.disposition); assert.equal(result.summary, f.request.summary); await absent(f.review.mirror);
  }));

  test(`${kind}: concurrent cleanup removes only once; inspection never confuses local removal with remote completion`, () => fixture(revision, async f => {
    const results = await Promise.allSettled([f.cleanup(), f.cleanup()]); assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const seen = await f.inspect(); assert.equal(seen.remoteState, 'UNVERIFIED'); assert.equal(seen.remoteCleanup, undefined); assert.equal(await f.stage(), 'ACKNOWLEDGED');
    assert.equal((await f.read()).accepted, false);
  }));
}

test('orphan cleanup records cannot be ignored to create a revision candidate or send early preparation', async () => {
  for (const name of ['review-cleanup-reply.json', 'revision-review-cleanup-intent.json']) await controllerFixture(async f => {
    const created = await f.create(); await writeFile(join(f.directory, name), '{}', { mode: 0o600 }); let calls = 0;
    await assert.rejects(f.send(created.fingerprint, () => { calls++; })); assert.equal(calls, 0); await absent(f.fencePath);
    await assert.rejects(f.inspect());
  });
  await fixture(false, async f => {
    await writeFile(join(f.directory, 'revision-review-cleanup-intent.json'), '{}', { mode: 0o600 });
    await assert.rejects(createControllerRevisionIntent(candidateInput(f.initialQuery), f.options));
    await absent(join(f.controllerRoot, '.locks', `controller-revision-${f.input.task}.json`));
  });
});

test('removing an INITIAL mirror does not close remote execution or erase its independently retained predecessor', () => fixture(false, async f => {
  await f.cleanup(); const input = candidateInput(f.initialQuery), created = await createControllerRevisionIntent(input, f.options);
  assert.equal(created.localIntent, 'READY'); assert.equal(created.previousFingerprint, f.initialQuery.expectedResultFingerprint);
  assert.equal(await f.stage(), 'ACKNOWLEDGED');
}));

test('INITIAL and FIRST local cleanup transactions remain separate and may both complete without touching each other', () => controllerFixture(async f => {
  const current = await setup(f, true), initialReview = await materializeControllerInitialReview(current.initialQuery, f.options);
  await current.cleanup(); assert.ok((await lstat(initialReview.mirror)).isDirectory());
  await cleanupControllerInitialReview({ ...current.initialQuery, expectedIdentity: initialReview.mirrorIdentity, disposition: 'discarded', summary: 'Retained initial evidence too.' }, f.options);
  const seen = await f.inspect(); assert.equal(seen.reviewCleanup, 'ACKNOWLEDGED'); assert.equal(seen.firstRevision.reviewCleanup, 'ACKNOWLEDGED');
  assert.equal(seen.remoteState, 'UNVERIFIED'); assert.equal((await current.read()).previous.fingerprint, current.initialQuery.expectedResultFingerprint);
}));
