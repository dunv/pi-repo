// Entirely temporary Git/files/journals, fake queue and synthetic absent scopes.
// Calls real internal host APIs, never SSH/models/live services or retained tasks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resultFixture } from './result-transfer-fixture.mjs';
import { setupController } from './controller-fixture.mjs';
import { candidateInput, dispatchInput } from './controller-revision-fixture.mjs';
import { dispatchControllerCollection, createControllerRevisionIntent, dispatchControllerRevisionPreparation, dispatchControllerRevisionAdmission,
  dispatchControllerRevisionCollection, materializeControllerInitialReview, materializeControllerRevisionReview,
  dispatchControllerInitialRemoteCleanup, dispatchControllerRevisionRemoteCleanup, readControllerInitialResult, readControllerRevisionResult } from '../controller-intent.mjs';
import { prepareRemoteSource } from '../remote-preparation.mjs';
import { admitPreparedTask } from '../admission.mjs';
import { prepareRemoteRevision } from '../remote-revision.mjs';
import { admitRemoteRevision } from '../remote-revision-admission.mjs';
import { exportRemoteResult } from '../result-transfer.mjs';
import { exportRemoteRevisionResult } from '../remote-revision-result.mjs';
import { cleanupRemoteWorkspace, cleanupRemoteRevisionWorkspace, inspectRemoteCleanup, inspectRemoteRevisionCleanup } from '../remote-cleanup.mjs';
import { loadWorkspace } from '../workspace.mjs';

const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });
for (const revision of [false, true]) for (const mode of ['confirmed', 'lost-reply', 'sealed-interruption', 'active']) {
  test(`${revision ? 'FIRST' : 'INITIAL'} controller cleanup uses actual host guards: ${mode}`, () => resultFixture(async remote => {
    const f = await setupController({ ...remote, repo: remote.repo, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } });
    f.input.expectedHost = remote.task.executionHost; f.options.transport.expectedHost = remote.task.executionHost;
    const created = await f.create(), initial = { task: f.input.task, expectedHost: f.input.expectedHost, expectedFingerprint: created.fingerprint };
    const call = api => async frame => ({ requestHash: frame.requestHash, result: await api(JSON.parse(frame.requestBytes)) });
    await f.send(created.fingerprint, call(req => prepareRemoteSource(remote.runtimePath, req, { namespace: remote.task.namespace })));
    let task = await loadWorkspace(remote.runtime, f.input.task), adds = 0, enqueues = 0;
    const rows = [], backend = { config: { namespace: task.namespace, home: remote.runtime.home }, check: async () => {}, delegateGroup: async () => {}, tasks: async () => rows,
      add: async (_argv, _cwd, label) => { const id = 90 + ++adds; rows.push({ id, created: new Date().toISOString(), phase: 'STASHED', references: [task.id], label }); return id; },
      enqueue: async id => { enqueues++; rows.find(row => row.id === id).phase = 'QUEUED'; } };
    await f.admit(created.fingerprint, call(req => admitPreparedTask(remote.runtimePath, req, { backend })));
    task = await loadWorkspace(remote.runtime, task.id); rows[0].phase = 'EXITED'; rows[0].exitCode = 0;
    await writeFile(join(task.worktree, 'source.txt'), 'INITIAL result');
    const observe = async () => ({ namespace: task.namespace, tasks: rows });
    const ack = await dispatchControllerCollection(initial, { ...f.options, send: call(req => exportRemoteResult(remote.runtimePath, req, { observe })) });
    const initialQuery = { ...initial, expectedResultFingerprint: ack.resultFingerprint }; let query = initialQuery;
    if (revision) {
      const input = candidateInput(initialQuery), candidate = await createControllerRevisionIntent(input, f.options), req = dispatchInput(input, candidate);
      await dispatchControllerRevisionPreparation(req, { ...f.options, send: call(req => prepareRemoteRevision(remote.runtimePath, req, { observe })) });
      await dispatchControllerRevisionAdmission(req, { ...f.options, send: call(req => admitRemoteRevision(remote.runtimePath, req, { backend })) });
      rows[1].phase = 'EXITED'; rows[1].exitCode = 0; await writeFile(join(task.worktree, 'source.txt'), 'FIRST result');
      const current = await dispatchControllerRevisionCollection(req, { ...f.options, send: call(req => exportRemoteRevisionResult(remote.runtimePath, req, { observe })) });
      query = { ...req, expectedRevisionResultFingerprint: current.resultFingerprint };
    }
    const review = await (revision ? materializeControllerRevisionReview : materializeControllerInitialReview)(query, f.options);
    const localSource = await readFile(join(f.repo, 'source.txt')), retained = await readFile(join(f.directory, revision ? 'revision-collect-result.json' : 'collect-result.json'));
    const expectedRemoved = [task.repo + '.worktrees', task.repo, task.directory];
    const request = { ...query, expectedRemoved, disposition: 'discarded', summary: 'Retained exact temporary result locally.' };
    const cleanup = revision ? dispatchControllerRevisionRemoteCleanup : dispatchControllerInitialRemoteCleanup;
    const api = revision ? cleanupRemoteRevisionWorkspace : cleanupRemoteWorkspace, inspect = revision ? inspectRemoteRevisionCleanup : inspectRemoteCleanup;
    const seal = join(task.directory, revision ? 'remote-revision-cleanup-closing.json' : 'remote-cleanup-closing.json');
    let calls = 0, actualRequest;
    const send = async frame => {
      calls++; actualRequest = JSON.parse(frame.requestBytes);
      if (mode === 'active') rows.at(-1).phase = 'RUNNING';
      const result = await api(remote.runtimePath, actualRequest, { observe, guard: () => {
        if (mode === 'sealed-interruption' && existsSync(seal)) throw new Error('simulated interruption after seal');
      } });
      if (mode === 'lost-reply') throw new Error('cleanup succeeded but reply lost');
      return { requestHash: frame.requestHash, result };
    };
    if (mode === 'confirmed') {
      const result = await cleanup(request, { ...f.options, send }); assert.deepEqual(result.removed, expectedRemoved); assert.equal(result.dispatch, 'ACKNOWLEDGED');
    } else await assert.rejects(cleanup(request, { ...f.options, send }), e => e.code === 'DISPATCH_UNKNOWN');
    const seen = await f.inspect(), stage = revision ? seen.firstRevision.remoteCleanupDispatch : seen.remoteCleanupDispatch;
    assert.equal(stage, mode === 'confirmed' ? 'ACKNOWLEDGED' : 'SEND_RECORDED'); assert.equal(seen.remoteState, 'UNVERIFIED');
    const { disposition: _disposition, summary: _summary, ...inspectRequest } = actualRequest;
    const current = await inspect(remote.runtimePath, inspectRequest, { observe });
    if (mode === 'sealed-interruption') {
      assert.equal(current.cleanup, 'CLOSING'); assert.equal(current.closingSealed, true); assert.ok((await lstat(seal)).isFile());
    } else if (mode === 'active') {
      assert.equal(current.cleanup, 'NO_PLAN'); assert.ok((await lstat(task.worktree)).isDirectory());
    } else {
      for (const path of expectedRemoved) await absent(path);
      assert.equal(current.cleanup, 'NO_PLAN'); assert.equal(current.historicalCompletion, false);
    }
    await assert.rejects(cleanup(request, { ...f.options, send }), e => e.code === 'ALREADY_CLAIMED'); assert.equal(calls, 1);
    assert.equal(adds, revision ? 2 : 1); assert.equal(enqueues, adds);
    assert.ok((await lstat(review.mirror)).isDirectory()); assert.deepEqual(await readFile(join(f.repo, 'source.txt')), localSource);
    assert.deepEqual(await readFile(join(f.directory, revision ? 'revision-collect-result.json' : 'collect-result.json')), retained);
    const saved = await (revision ? readControllerRevisionResult : readControllerInitialResult)(query, f.options);
    assert.equal(saved.result.binding.task, f.input.task); assert.equal(saved.accepted, false);
    // The fixture's original unrelated remote task and all permanent claims survive.
    assert.ok((await lstat(remote.task.worktree)).isDirectory());
    assert.ok((await lstat(join(remote.runtime.state, '.locks'))).isDirectory());
  }, { revisionPreparation: true, revisionAdmission: true }));
}
