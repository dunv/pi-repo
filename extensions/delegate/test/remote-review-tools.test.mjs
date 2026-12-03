// Real Pi loader/tool entry points, fake SSH/queue and real temporary host APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { loadExtensions, createExtensionRuntime } from '../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js';
import { SessionManager } from '../../../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js';
import { reviewFixture } from './remote-review-fixture.mjs';

async function host(f) {
  const sessionManager = SessionManager.create(f.repo, join(f.dir, 'main-sessions'), { id: f.owner.session });
  sessionManager.appendMessage({ role: 'user', content: 'Model-free remote tool fixture.', timestamp: Date.now() });
  sessionManager.appendSessionInfo(f.owner.name);
  const api = createExtensionRuntime(), entries = [];
  api.appendEntry = (type, data) => { entries.push({ type, data }); sessionManager.appendCustomEntry(type, data); };
  const loaded = await loadExtensions([new URL('../index.ts', import.meta.url).pathname], f.repo, undefined, api); assert.deepEqual(loaded.errors, []);
  const tools = new Map([...loaded.extensions[0].tools.values()].map(t => [t.definition.name, t.definition]));
  const runtimePath = join(f.dir, 'local-runtime.json'); await writeFile(runtimePath, JSON.stringify({ ...f.runtime, ...f.local.options.runtime }));
  const env = { PI_DELEGATE_RUNTIME: runtimePath, PI_DELEGATE_REMOTE_REVIEW: f.configPath, PI_PUEUE_NAMESPACE: '' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  const ctx = { hasUI: false, modelRegistry: { find: () => assert.fail('remote must not select from local registry'), getAll: () => [] },
    sessionManager,
    executeTool: () => assert.fail('remote path must not use local Pueue or Git diff panel') };
  return { entries, tools, sessionManager, invoke: async (name, input) => JSON.parse((await tools.get(name).execute('fixture', input, undefined, undefined, ctx)).content[0].text),
    close: () => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

test('real delegate tools complete a Taskboard-named main session remote lifecycle without a local proxy', () => reviewFixture(async f => {
  f.owner.session = 'tb-815105884b414450a18ab39444cbdc98-explain';
  const h = await host(f);
  try {
    const executionHost = f.input.executionHost;
    const models = await h.invoke('delegate_models', { executionHost }); assert.equal(models.entries[0].model, 'fixture/model');
    assert.equal(models.entries[0].capabilities.plannedChecks, false); assert.equal(models.workerReadinessVerified, false);
    const environments = await h.invoke('delegate_environments', { executionHost }); assert.deepEqual(environments.environments.map(e => e.id), ['source-review']);
    assert.equal(environments.environments[0].capabilities.source, 'read-only'); assert.equal(environments.readinessVerified, false);
    const task = await h.invoke('delegate_task', f.input); assert.match(task.task, /^remote-review:/); assert.equal(task.status.phase, 'QUEUED');
    const manifest = JSON.parse(await readFile(join(f.runtime.state, task.task.slice('remote-review:'.length), 'task.json')));
    assert.equal(manifest.owner.session, f.owner.session); assert.equal(manifest.owner.file, undefined);
    assert.ok(h.entries.some(e => e.type === 'pi.delegate.remote-review.v1' && e.data.task === task.task));
    const queued = await h.invoke('delegate_review', { task: task.task, statusOnly: true }); assert.equal(queued.status.phase, 'QUEUED');
    await assert.rejects(h.invoke('delegate_revise', { task: task.task, brief: 'Do not migrate to local.' }), /no local fallback/);
    await assert.rejects(h.invoke('delegate_review', { task: task.task, openDiff: true }), /inert files/);
    assert.equal((await f.frames()).filter(f => f.operation === 'collect').length, 0);
    await f.finish(task.task);
    const log = await h.invoke('delegate_review', { task: task.task, logs: true, limit: 16 }); assert.equal(log.status.phase, 'EXITED'); assert.ok(log.log.text);
    const review = await h.invoke('delegate_review', { task: task.task }); assert.equal(review.collected, true); assert.equal(review.accepted, false);
    assert.ok((await lstat(review.current)).isDirectory()); assert.equal(review.statusIsHistorical, true);
    const inspected = await h.invoke('delegate_cleanup', { task: task.task }); assert.equal(inspected.recovery, 'INSPECT_ONLY');
    const cleanup = await h.invoke('delegate_cleanup', { task: task.task, disposition: 'discarded', summary: 'Read fixture report; retained main-session verdict.' });
    assert.equal(cleanup.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(cleanup.localCleanup, 'ACKNOWLEDGED');
    assert.ok(h.entries.some(e => e.type === 'pi.delegate.remote-review-cleaned.v1'));
    assert.ok((await lstat(review.resultFile)).isFile()); assert.ok(!JSON.stringify(review).includes('UNTRUSTED fixture report'));
    assert.equal(h.sessionManager.getSessionId(), f.owner.session);
    assert.ok((await lstat(h.sessionManager.getSessionFile())).isFile());
    assert.equal((await f.frames()).filter(f => f.operation === 'remote-cleanup').length, 1);
  } finally { h.close(); }
}));

test('native tools discover and complete explicitly approved protocol 2 writable INITIAL execution', () => reviewFixture(async f => {
  f.owner.session = 'tb-writable-smoke-explain';
  const h = await host(f);
  try {
    const executionHost = f.input.executionHost;
    const discovery = await h.invoke('delegate_environments', { executionHost });
    assert.deepEqual(discovery.environments.map(e => e.id), ['source-review', 'implementation']);
    assert.equal(discovery.environments[1].capabilities.source, 'writable-worktree');
    assert.equal(discovery.checks, false); assert.equal(discovery.revisions, false);
    const task = await h.invoke('delegate_task', { ...f.input, environment: 'implementation' });
    assert.equal(task.environment, 'implementation');
    const manifest = JSON.parse(await readFile(join(f.runtime.state, task.task.slice('remote-review:'.length), 'task.json')));
    await writeFile(join(manifest.worktree, 'new.bin'), Buffer.from([255, 0, 42]));
    await f.finish(task.task);
    const review = await h.invoke('delegate_review', { task: task.task });
    assert.deepEqual(await readFile(join(review.current, 'new.bin')), Buffer.from([255, 0, 42]));
    await assert.rejects(h.invoke('delegate_revise', { task: task.task, brief: 'Still unsupported.' }), /no local fallback/);
    const cleanup = await h.invoke('delegate_cleanup', { task: task.task, disposition: 'discarded', summary: 'Reviewed synthetic writable result.' });
    assert.equal(cleanup.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(cleanup.localCleanup, 'ACKNOWLEDGED');
  } finally { h.close(); }
}, { protocol: 2 }));

test('native FIRST-revision tools keep a named main session and complete both independently guarded mirrors', () => reviewFixture(async f => {
  f.owner.session = 'tb-first-revision-explain';
  const h = await host(f);
  try {
    const discovery = await h.invoke('delegate_environments', { executionHost: f.input.executionHost });
    assert.equal(discovery.revisions, true); assert.equal(discovery.revisionLimit, 1); assert.equal(discovery.checks, false);
    const initial = await h.invoke('delegate_task', { ...f.input, environment: 'implementation' });
    await f.finish(initial.task);
    const first = await h.invoke('delegate_review', { task: initial.task });
    const next = await h.invoke('delegate_revise', { task: initial.task, expectedNonce: initial.nonce, expectedFingerprint: first.resultFingerprint,
      brief: 'Explicit native FIRST follow-up', model: f.input.model, thinking: f.input.thinking });
    assert.equal(next.task, initial.task); assert.ok(next.attempt); assert.notEqual(next.nonce, initial.nonce);
    assert.ok(h.entries.some(e => e.type === 'pi.delegate.remote-revision.v1' && e.data.attempt === next.attempt));
    await f.finish(next.task, 'EXITED', next.attempt);
    const review = await h.invoke('delegate_review', { task: next.task });
    assert.equal(review.attempt, next.attempt); assert.equal(review.changesRelativeTo, 'previous-result');
    const cleanup = await h.invoke('delegate_cleanup', { task: next.task, disposition: 'discarded', summary: 'Reviewed both native fixture attempts.' });
    assert.equal(cleanup.remoteCleanupDispatch, 'ACKNOWLEDGED'); assert.equal(cleanup.localRemoved.length, 2);
    assert.equal(h.sessionManager.getSessionId(), f.owner.session);
  } finally { h.close(); }
}, { protocol: 3 }));

test('remote tool selection without approval/configuration refuses before source export and never falls back to local jobs', () => reviewFixture(async f => {
  const h = await host(f);
  try {
    delete process.env.PI_DELEGATE_REMOTE_REVIEW;
    for (const tool of ['delegate_models', 'delegate_environments']) await assert.rejects(h.invoke(tool, { executionHost: f.input.executionHost }), /no local fallback/);
    await assert.rejects(h.invoke('delegate_task', f.input), /no local fallback/);
    assert.deepEqual(await f.frames(), []); assert.deepEqual(JSON.parse(await readFile(f.rowsPath)), []);
    assert.equal(h.entries.length, 0);
  } finally { h.close(); }
}));
