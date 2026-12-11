// Model-free source-only foundation: no broker, worker, remote, build or setup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, chmod, truncate, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { remotePreparedTemplateShape, validateRemotePreparedTemplate } from '../remote-check-prepared.mjs';
import { INERT_AGENT_FILES, inertSourcePolicy, allowsInertAgentFile } from '../inert-source-policy.mjs';
import { preparedShape } from '../prepared.mjs';
import { sourcePath } from '../source-transfer.mjs';
import { contract } from '../remote-review-protocol.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const host = { version: 1, id: 'gmkEvoX2', machineIdSha256: 'a'.repeat(64) };
const repository = { id: 'privatMonorepo', controllerPath: '/controller/privatMonorepo' };
const checks = [{ kind: 'test', targets: ['//tools/devshell:bazel_action_env_test'] }];
const sourcePolicy = { version: 1, inertAgentFiles: [...INERT_AGENT_FILES] };
const value = () => ({ version: 2, kind: 'remote-prepared-check-template', repository: { ...repository }, executionHost: { ...host },
  policySha256: 'b'.repeat(64), sourceInputs: [{ path: 'MODULE.bazel', sha256: hash('dependency input\n') }],
  checks: structuredClone(checks), sourcePolicy: structuredClone(sourcePolicy), operator: {
    type: 'bazel-vendor-v1', environment: { path: '/remote/prepared/environment.json', sha256: 'c'.repeat(64) },
    vendor: { path: '/remote/prepared/vendor', sha256: 'd'.repeat(64) },
    executable: { path: '/remote/prepared/bazel', sha256: 'e'.repeat(64) },
  } });

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'remote-check-template-'));
  try {
    const source = join(root, 'task-private-source'); await mkdir(source, { mode: 0o700 });
    await writeFile(join(source, 'MODULE.bazel'), 'dependency input\n', { mode: 0o600 });
    const manifest = value(), path = join(root, 'approved.json');
    const bytes = JSON.stringify(manifest); await writeFile(path, bytes, { mode: 0o600 });
    const seal = { path, sha256: hash(bytes) };
    const expected = { executionHost: { ...host }, policySha256: manifest.policySha256,
      repository: { ...repository }, checks: structuredClone(checks), sourcePolicy: structuredClone(sourcePolicy), source };
    await fn({ root, source, manifest, seal, expected, validate: (descriptor = seal, request = expected) => validateRemotePreparedTemplate(descriptor, request) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('remote preparation binds independent host/policy/provenance, not task-private pathname', async () => {
  await fixture(async f => {
    const result = await f.validate();
    assert.deepEqual(result, f.manifest);
    assert.notEqual(result.repository.controllerPath, f.source);
    assert.equal(result.repository.controllerPath, '/controller/privatMonorepo');
    assert.equal(await readFile(join(f.source, 'MODULE.bazel'), 'utf8'), 'dependency input\n');
  });
});

test('remote template cannot be substituted for a local version-1 approval or vice versa', async () => {
  const remote = value(); assert.throws(() => preparedShape(remote));
  const local = { version: 1, repository: repository.controllerPath, policySha256: remote.policySha256,
    sourceInputs: remote.sourceInputs, checks: remote.checks, operator: remote.operator };
  assert.doesNotThrow(() => preparedShape(local));
  assert.throws(() => remotePreparedTemplateShape(local));
  await fixture(async f => {
    const bytes = JSON.stringify(local); await writeFile(f.seal.path, bytes);
    await assert.rejects(f.validate({ path: f.seal.path, sha256: hash(bytes) }));
  });
});

test('manifest shape is exact, bounded and defensively copied', () => {
  const manifest = value(), result = remotePreparedTemplateShape(manifest);
  manifest.repository.id = 'changed'; manifest.checks[0].targets.push('//evil:target'); manifest.sourcePolicy.inertAgentFiles.length = 0;
  assert.equal(result.repository.id, repository.id);
  assert.deepEqual(result.checks, checks); assert.deepEqual(result.sourcePolicy, sourcePolicy);
  for (const change of [m => { m.version = 1; }, m => { m.kind = 'other'; }, m => { m.extra = true; },
    m => { m.executionHost.machineIdSha256 = 'not-a-hash'; }, m => { m.repository.extra = true; },
    m => { m.repository.controllerPath = '/controller/../other'; }, m => { m.repository.controllerPath = '/'; },
    m => { m.repository.controllerPath += '\x7f'; }, m => { m.repository.controllerPath += '/'; },
    m => { m.repository.id = '../escape'; },
    m => { m.policySha256 = 'b'.repeat(63); }, m => { m.sourceInputs = []; },
    m => { m.sourceInputs.push(m.sourceInputs[0]); }, m => { m.sourceInputs = Array(513).fill(m.sourceInputs[0]); },
    m => { m.operator.type = 'shell'; }, m => { m.operator.command = 'setup'; },
    m => { m.operator.environment.token = 'not-allowed'; }, m => { m.operator.vendor.path = m.operator.executable.path; },
    m => { m.operator.environment.path = '/remote/../environment'; }]) {
    const m = value(); change(m); assert.throws(() => remotePreparedTemplateShape(m));
  }
});

test('protected inputs never traverse agent/git controls, symlinks or normalized aliases', () => {
  for (const path of ['../MODULE.bazel', 'a/../MODULE.bazel', '/MODULE.bazel', '.git/config', 'a/.GIT/config',
    '.agents/skills/gitea-ci/SKILL.md', '.pi/models.json', '.claude/settings.json', '.gitmodules',
    'a\\b', 'a\x7fb', 'a\ud800b', './MODULE.bazel', 'a//b']) {
    const m = value(); m.sourceInputs[0].path = path;
    assert.throws(() => remotePreparedTemplateShape(m), path);
  }
});

test('check plans reject empty, duplicate, flagged, malformed and oversized targets', () => {
  for (const plan of [[], [checks[0], checks[0]], [checks[0], { targets: [...checks[0].targets], kind: 'test' }],
    [{ kind: 'shell', targets: ['x'] }],
    [{ kind: 'test', targets: [] }], [{ kind: 'test', targets: ['x', 'x'] }],
    [{ kind: 'test', targets: ['--config=unsafe'] }], [{ kind: 'test', targets: ['//src:t;curl'] }],
    [{ kind: 'test', targets: ['//src:t'], extra: true }], Array(9).fill(checks[0])]) {
    assert.throws(() => remotePreparedTemplateShape({ ...value(), checks: plan }));
  }
});

test('independently expected binding mismatches refuse before accepting source', async () => {
  await fixture(async f => {
    for (const change of [e => { e.executionHost.id = 'another-host'; }, e => { e.executionHost.machineIdSha256 = 'f'.repeat(64); },
      e => { e.policySha256 = '0'.repeat(64); }, e => { e.repository.id = 'other'; },
      e => { e.repository.controllerPath = '/another/controller'; }, e => { e.repository.controllerPath = f.source; },
      e => { e.checks[0].targets = ['//another:target']; }, e => { e.checks[0].kind = 'build'; },
      e => { e.checks[0].targets.push('//extra:target'); }, e => { e.checks = []; },
      e => { e.sourcePolicy.inertAgentFiles = []; }, e => { e.extra = true; }]) {
      const expected = structuredClone(f.expected); change(expected);
      await assert.rejects(f.validate(f.seal, expected));
    }
  });
});

test('explicit approved check subset allowed, not an arbitrary target union', async () => {
  await fixture(async f => {
    const manifest = value(); manifest.checks.push({ kind: 'build', targets: ['//tools:small'] });
    const bytes = JSON.stringify(manifest); await writeFile(f.seal.path, bytes);
    const seal = { path: f.seal.path, sha256: hash(bytes) };
    await assert.doesNotReject(f.validate(seal));
    const expected = structuredClone(f.expected); expected.checks[0].targets.push('//tools:small');
    await assert.rejects(f.validate(seal, expected));
  });
});

test('changed template hash, alias, permission and missing template refuse, never repair', async () => {
  await fixture(async f => {
    await writeFile(f.seal.path, '{}'); await assert.rejects(f.validate());
    assert.equal(await readFile(f.seal.path, 'utf8'), '{}');
  });
  await fixture(async f => {
    const alias = join(f.root, 'alias'); await symlink(f.seal.path, alias);
    await assert.rejects(f.validate({ ...f.seal, path: alias }));
    await chmod(f.seal.path, 0o666); await assert.rejects(f.validate());
  });
  await fixture(async f => {
    await assert.rejects(f.validate({ ...f.seal, path: join(f.root, 'missing') }));
  });
});

test('protected source edits require fresh explicit preparation, ordinary edits do not', async () => {
  await fixture(async f => {
    await writeFile(join(f.source, 'ordinary-code.txt'), 'worker edit\n', { mode: 0o600 });
    await assert.doesNotReject(f.validate());
    await writeFile(join(f.source, 'MODULE.bazel'), 'dependency change\n');
    await assert.rejects(f.validate());
    assert.equal(await readFile(join(f.source, 'MODULE.bazel'), 'utf8'), 'dependency change\n');
  });
});

test('source regular-file type, link count, ownership mode and size are independently guarded', async () => {
  await fixture(async f => {
    const input = join(f.source, 'MODULE.bazel'), original = join(f.root, 'original');
    await writeFile(original, 'dependency input\n', { mode: 0o600 });
    await rm(input); await symlink(original, input); await assert.rejects(f.validate());
    await rm(input); await link(original, input); await assert.rejects(f.validate());
    await rm(input); await writeFile(input, 'dependency input\n', { mode: 0o600 });
    await chmod(input, 0o666); await assert.rejects(f.validate());
    await chmod(input, 0o600); await truncate(input, 64 * 1024 * 1024 + 1); await assert.rejects(f.validate());
    await rm(input); await mkdir(input); await assert.rejects(f.validate());
  });
});

test('source parent symlinks and aliased/unsafe root paths refuse', async () => {
  await fixture(async f => {
    const alias = join(f.root, 'source-alias'); await symlink(f.source, alias);
    await assert.rejects(f.validate(f.seal, { ...f.expected, source: alias }));
    await chmod(f.source, 0o777); await assert.rejects(f.validate());
    await chmod(f.source, 0o700);
    const dir = join(f.source, 'config'); await mkdir(dir, { mode: 0o700 });
    await symlink(join(f.source, 'MODULE.bazel'), join(dir, 'input'));
    const manifest = value(); manifest.sourceInputs[0].path = 'config/input';
    const bytes = JSON.stringify(manifest); await writeFile(f.seal.path, bytes);
    await assert.rejects(f.validate({ path: f.seal.path, sha256: hash(bytes) }));
  });
});

test('inert source policy is exact, sorted, copied, default-empty and regular-files only', () => {
  assert.deepEqual(inertSourcePolicy({ version: 1, inertAgentFiles: [] }), { version: 1, inertAgentFiles: [] });
  assert.throws(() => inertSourcePolicy(undefined));
  assert.throws(() => inertSourcePolicy(null));
  const source = structuredClone(sourcePolicy), parsed = inertSourcePolicy(source); source.inertAgentFiles.length = 0;
  assert.deepEqual(parsed, sourcePolicy);
  for (const path of INERT_AGENT_FILES) {
    assert.equal(allowsInertAgentFile(path, '100644', parsed), true);
    assert.equal(allowsInertAgentFile(path, '100755', parsed), true);
    for (const mode of ['120000', '040000', '160000', undefined]) assert.equal(allowsInertAgentFile(path, mode, parsed), false);
    assert.equal(allowsInertAgentFile(path, '100644', { version: 1, inertAgentFiles: [] }), false);
    // Existing exporter remains conservative; these foundations grant no transfer.
    assert.throws(() => sourcePath(path));
  }
  for (const files of [[...INERT_AGENT_FILES].reverse(), [INERT_AGENT_FILES[0], INERT_AGENT_FILES[0]],
    ['.agents/skills/extra/SKILL.md'], ['nested/.agents/skills/gitea-ci/SKILL.md'], ['.git/config'],
    ['.pi/models.json'], ['.claude/settings'], ['.gitmodules'], ['.agents/../safe'], ['/.agents/skills/gitea-ci/SKILL.md']]) {
    assert.throws(() => inertSourcePolicy({ version: 1, inertAgentFiles: files }));
  }
  assert.throws(() => inertSourcePolicy({ ...sourcePolicy, extra: true }));
  assert.equal(allowsInertAgentFile('.git/config', '100644', parsed), false);
  assert.equal(allowsInertAgentFile('src/main.js', '100644', parsed), false);
});

test('no protocol-4 advertisement or old source boundary relaxation is introduced', () => {
  assert.throws(() => contract({ protocol: 4, sourceRevision: 'a'.repeat(40), runtimeSha256: 'a'.repeat(64),
    policySha256: 'b'.repeat(64), sourceRoot: '/remote/sources', stateRoot: '/remote/tasks', workerSlice: 'pi-delegates.slice' }));
  for (const path of ['.git/config', '.pi/models.json', '.claude/settings', '.gitmodules']) assert.throws(() => sourcePath(path));
});
