// Focused tests for lifecycle.mjs: listWorkspaces and collectWorkspace.
// No real Pueue, model calls or cgroup mutations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { listWorkspaces, collectWorkspace } from '../lifecycle.mjs';
import { save, privateDir } from '../core.mjs';

const executable = name => execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
const git = executable('git'), flock = executable('flock');

function baseRuntime(dir) {
  return { git, flock, node: process.execPath, pi: '/fixture/pi', ssh: '/fixture/ssh',
    home: dir, state: join(dir, 'state'), launcher: '/fixture/launcher',
    path: process.env.PATH, disposableProtocol: 1, containmentProtocol: 1,
    revisionProtocol: 1, systemdRun: '/fixture/systemd-run', profiles: {} };
}

test('listWorkspaces returns empty array when state directory does not exist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lifecycle-list-'));
  try {
    const runtime = baseRuntime(dir);
    // state dir not created
    const result = await listWorkspaces(runtime);
    assert.deepEqual(result, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('listWorkspaces skips non-UUID entries and entries with missing or corrupt task.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lifecycle-list-'));
  try {
    const runtime = baseRuntime(dir);
    await privateDir(runtime.state);
    // Non-UUID directory name
    await mkdir(join(runtime.state, 'not-a-uuid'), { recursive: true });
    // UUID-shaped directory but no task.json
    const id1 = randomUUID();
    await privateDir(join(runtime.state, id1));
    // Private UUID-shaped directory with corrupt JSON content.
    const id2 = randomUUID();
    await privateDir(join(runtime.state, id2));
    await writeFile(join(runtime.state, id2, 'task.json'), 'not-json', { mode: 0o600 });
    const result = await listWorkspaces(runtime);
    assert.deepEqual(result, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('listWorkspaces skips v1 task.json entries and includes v2 entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lifecycle-list-'));
  try {
    const runtime = baseRuntime(dir);
    await privateDir(runtime.state);
    // v1 task (should be skipped)
    const v1id = randomUUID();
    await privateDir(join(runtime.state, v1id));
    await save(join(runtime.state, v1id, 'task.json'), { version: 1, id: v1id });
    // v2 task (should be included)
    const v2id = randomUUID();
    await privateDir(join(runtime.state, v2id));
    const v2task = { version: 2, id: v2id, model: 'fixture/model', thinking: 'low',
      execution: null, attempt: undefined, nonce: 'test-nonce',
      executionHost: null, worktree: '/fixture/worktree', directory: join(runtime.state, v2id) };
    await save(join(runtime.state, v2id, 'task.json'), v2task);
    const result = await listWorkspaces(runtime);
    assert.equal(result.length, 1);
    assert.equal(result[0].task, v2id);
    assert.equal(result[0].model, 'fixture/model');
    assert.equal(result[0].thinking, 'low');
    assert.equal(result[0].nonce, 'test-nonce');
    assert.equal(result[0].environment, null);
    assert.equal(result[0].executionHost, null);
    assert.equal(result[0].worktree, '/fixture/worktree');
    assert.equal(result[0].artifacts, join(runtime.state, v2id));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('collectWorkspace rejects malformed task UUID before acquiring lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lifecycle-collect-'));
  try {
    const runtime = baseRuntime(dir);
    await privateDir(runtime.state);
    await assert.rejects(
      collectWorkspace(runtime, 'not-a-uuid', { observe: async () => ({ namespace: randomUUID(), tasks: [] }) }),
      /UUID/,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('collectWorkspace propagates loadWorkspace error for missing task', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lifecycle-collect-'));
  try {
    const runtime = baseRuntime(dir);
    await privateDir(runtime.state);
    const id = randomUUID();
    await assert.rejects(
      collectWorkspace(runtime, id, { observe: async () => ({ namespace: randomUUID(), tasks: [] }) }),
      /ENOENT|manifest|disposable/,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('lifecycle.mjs exports exactly listWorkspaces and collectWorkspace', async () => {
  const mod = await import('../lifecycle.mjs');
  assert.equal(typeof mod.listWorkspaces, 'function');
  assert.equal(typeof mod.collectWorkspace, 'function');
  // No extra named exports beyond the two settled interfaces
  const exported = Object.keys(mod).filter(k => k !== 'default');
  assert.deepEqual(exported.sort(), ['collectWorkspace', 'listWorkspaces']);
});
