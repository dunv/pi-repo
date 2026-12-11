// Real temporary Git/files only. No SSH, network, model, check or deployment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executable, sourceFixture } from './source-transfer-fixture.mjs';
import { exportSourceSnapshot, validateSourceSnapshot, sourcePath, sourceTrees, gitObjectId } from '../source-transfer.mjs';
import { INERT_AGENT_FILES, inertSourcePolicy } from '../inert-source-policy.mjs';
import { digest } from '../core.mjs';

const FULL_POLICY = { version: 1, inertAgentFiles: [...INERT_AGENT_FILES] };
const PARTIAL_POLICY = { version: 1, inertAgentFiles: [INERT_AGENT_FILES[0]] };
const EMPTY_POLICY = { version: 1, inertAgentFiles: [] };

async function agentFixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'delegate-agent-'));
  const repo = join(dir, 'source');
  const runtime = { git: executable('git'), home: dir, path: process.env.PATH };
  const git = (...args) => execFileSync(runtime.git, ['-C', repo, '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', ...args], { encoding: 'utf8' });
  try {
    await mkdir(repo); git('init', '-q', repo);
    await writeFile(join(repo, 'README.md'), 'readme\n');
    await mkdir(join(repo, '.agents', 'skills', 'gitea-ci'), { recursive: true });
    await mkdir(join(repo, '.agents', 'skills', 'mailhub-analysis'), { recursive: true });
    await writeFile(join(repo, '.agents', 'skills', 'gitea-ci', 'SKILL.md'), '# gitea-ci\n');
    await writeFile(join(repo, '.agents', 'skills', 'mailhub-analysis', 'SKILL.md'), '# mailhub\n');
    await writeFile(join(repo, '.agents', 'skills', 'mailhub-analysis', 'contract.json'), '{"version":1}\n');
    git('add', '.'); git('commit', '-qm', 'head');
    await fn({ dir, repo, runtime, git });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('default export and empty-policy export produce identical version1 snapshots', () => sourceFixture(async f => {
  const s1 = await exportSourceSnapshot(f.repo, f.runtime);
  const s2 = await exportSourceSnapshot(f.repo, f.runtime, {});
  const s3 = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: EMPTY_POLICY });
  assert.equal(s1.version, 1); assert.equal(s2.version, 1); assert.equal(s3.version, 1);
  assert.equal(s1.fingerprint, s2.fingerprint);
  assert.equal(s1.fingerprint, s3.fingerprint);
  assert.deepEqual(s1, s2); assert.deepEqual(s1, s3);
  // All three validate as version1
  assert.equal(validateSourceSnapshot(s1).snapshot.fingerprint, s1.fingerprint);
  assert.equal(validateSourceSnapshot(s2, {}).snapshot.fingerprint, s1.fingerprint);
  assert.equal(validateSourceSnapshot(s3, { sourcePolicy: EMPTY_POLICY }).snapshot.fingerprint, s1.fingerprint);
}));

test('nonempty policy exports version2 snapshot with correct canonical sourcePolicy field', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  assert.ok('sourcePolicy' in snap);
  const canonical = inertSourcePolicy(FULL_POLICY);
  assert.deepEqual(snap.sourcePolicy, { version: canonical.version, inertAgentFiles: [...canonical.inertAgentFiles] });
  // sourcePolicy comes before objectFormat in canonical order
  const keys = Object.keys(snap);
  assert.ok(keys.indexOf('sourcePolicy') < keys.indexOf('objectFormat'));
  assert.ok(keys.indexOf('version') < keys.indexOf('sourcePolicy'));
  // All approved files in baseline (tracked)
  for (const path of INERT_AGENT_FILES) {
    assert.ok(snap.baseline.some(e => e.path === path), `expected ${path} in baseline`);
  }
}));

test('v2 snapshot roundtrips through validateSourceSnapshot with matching independently supplied policy', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  const { snapshot } = validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY });
  assert.equal(snapshot.fingerprint, snap.fingerprint);
  assert.equal(snapshot.version, 2);
  assert.deepEqual(snapshot.sourcePolicy, snap.sourcePolicy);
  // Reordered keys still validate to same fingerprint
  const reordered = Object.fromEntries(Object.entries(snap).reverse());
  assert.equal(validateSourceSnapshot(reordered, { sourcePolicy: FULL_POLICY }).snapshot.fingerprint, snap.fingerprint);
}));

test('dirty HEAD/baseline agent files: HEAD commit has original, working tree has modified; both present in v2', () => agentFixture(async f => {
  // Modify agent file in working tree without staging
  await writeFile(join(f.repo, '.agents', 'skills', 'gitea-ci', 'SKILL.md'), '# modified\n');
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  const baselineEntry = snap.baseline.find(e => e.path === '.agents/skills/gitea-ci/SKILL.md');
  const headEntry = snap.head.files.find(e => e.path === '.agents/skills/gitea-ci/SKILL.md');
  assert.ok(baselineEntry, 'modified agent file in baseline');
  assert.ok(headEntry, 'original agent file in HEAD');
  const baselineBlob = snap.blobs.find(b => b.oid === baselineEntry.blob);
  const headBlob = snap.blobs.find(b => b.oid === headEntry.blob);
  assert.equal(Buffer.from(baselineBlob.data, 'base64').toString(), '# modified\n');
  assert.equal(Buffer.from(headBlob.data, 'base64').toString(), '# gitea-ci\n');
  // Validates correctly
  assert.equal(validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY }).snapshot.fingerprint, snap.fingerprint);
}));

test('executable regular agent file (100755) roundtrips correctly in v2', () => agentFixture(async f => {
  await chmod(join(f.repo, '.agents', 'skills', 'gitea-ci', 'SKILL.md'), 0o755);
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  const entry = snap.baseline.find(e => e.path === '.agents/skills/gitea-ci/SKILL.md');
  assert.ok(entry); assert.equal(entry.mode, '100755');
  assert.equal(validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY }).snapshot.fingerprint, snap.fingerprint);
}));

test('agent files absent from working tree (deleted after HEAD commit) are not in baseline but present in HEAD', () => agentFixture(async f => {
  await rm(join(f.repo, '.agents'), { recursive: true });
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  for (const path of INERT_AGENT_FILES) {
    assert.equal(snap.baseline.find(e => e.path === path), undefined, `${path} should not be in baseline`);
    assert.ok(snap.head.files.find(e => e.path === path), `${path} should be in HEAD`);
  }
  assert.equal(validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY }).snapshot.fingerprint, snap.fingerprint);
}));

test('agent files new in working tree (not in HEAD) appear in baseline but not HEAD', () => agentFixture(async f => {
  // Start with no tracked agent files; commit just README, then add agents without committing
  const dir = await mkdtemp(join(tmpdir(), 'delegate-newagent-')), repo = join(dir, 'source');
  const runtime = { git: executable('git'), home: dir, path: process.env.PATH };
  const git = (...args) => execFileSync(runtime.git, ['-C', repo, '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', ...args], { encoding: 'utf8' });
  try {
    await mkdir(repo); git('init', '-q', repo);
    await writeFile(join(repo, 'README.md'), 'readme\n');
    git('add', '.'); git('commit', '-qm', 'initial');
    await mkdir(join(repo, '.agents', 'skills', 'gitea-ci'), { recursive: true });
    await writeFile(join(repo, '.agents', 'skills', 'gitea-ci', 'SKILL.md'), '# new\n');
    // Not staged or committed - purely new untracked file
    const snap = await exportSourceSnapshot(repo, runtime, { sourcePolicy: PARTIAL_POLICY });
    assert.equal(snap.version, 2);
    const path = '.agents/skills/gitea-ci/SKILL.md';
    assert.ok(snap.baseline.find(e => e.path === path), 'new agent file in baseline');
    assert.equal(snap.head.files.find(e => e.path === path), undefined, 'new agent file not in HEAD');
    assert.equal(validateSourceSnapshot(snap, { sourcePolicy: PARTIAL_POLICY }).snapshot.fingerprint, snap.fingerprint);
  } finally { await rm(dir, { recursive: true, force: true }); }
}));

test('nonempty policy with no .agents files present in repo still produces version2', () => sourceFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  assert.deepEqual(snap.sourcePolicy, { version: 1, inertAgentFiles: [...INERT_AGENT_FILES] });
  for (const path of INERT_AGENT_FILES) {
    assert.equal(snap.baseline.find(e => e.path === path), undefined);
    assert.equal(snap.head.files.find(e => e.path === path), undefined);
  }
  assert.equal(validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY }).snapshot.fingerprint, snap.fingerprint);
}));

test('v2 snapshot refuses with no policy, empty policy, or wrong policy', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  assert.throws(() => validateSourceSnapshot(snap));
  assert.throws(() => validateSourceSnapshot(snap, {}));
  assert.throws(() => validateSourceSnapshot(snap, { sourcePolicy: EMPTY_POLICY }));
  assert.throws(() => validateSourceSnapshot(snap, { sourcePolicy: PARTIAL_POLICY }));
  // Wrong policy (superset order mismatch or different paths)
  const wrongPolicy = { version: 1, inertAgentFiles: [INERT_AGENT_FILES[1], INERT_AGENT_FILES[0]] };
  assert.throws(() => validateSourceSnapshot(snap, { sourcePolicy: wrongPolicy }));
}));

test('v1 snapshot refuses when nonempty policy supplied', () => sourceFixture(async f => {
  assert.equal(f.source.version, 1);
  assert.throws(() => validateSourceSnapshot(f.source, { sourcePolicy: FULL_POLICY }));
  assert.throws(() => validateSourceSnapshot(f.source, { sourcePolicy: PARTIAL_POLICY }));
  // But empty policy still accepts v1
  assert.doesNotThrow(() => validateSourceSnapshot(f.source, { sourcePolicy: EMPTY_POLICY }));
}));

test('v2 payload with tampered or mismatched sourcePolicy refuses', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  // Tamper: change version in payload sourcePolicy
  for (const mutate of [
    s => { s.sourcePolicy.version = 2; },
    s => { s.sourcePolicy.inertAgentFiles = []; },
    s => { s.sourcePolicy.inertAgentFiles = [...INERT_AGENT_FILES, 'extra']; },
    s => { s.sourcePolicy.inertAgentFiles = [INERT_AGENT_FILES[0]]; },
    s => { s.sourcePolicy = null; },
    s => { s.sourcePolicy = { version: 1, inertAgentFiles: INERT_AGENT_FILES, extra: true }; },
    s => { delete s.sourcePolicy; },
  ]) {
    const clone = JSON.parse(JSON.stringify(snap)); mutate(clone);
    assert.throws(() => validateSourceSnapshot(clone, { sourcePolicy: FULL_POLICY }));
  }
}));

test('unapproved .agents files in repo refuse export with policy', () => agentFixture(async f => {
  // Add an unapproved .agents file (not in .gitignore, not tracked but non-ignored)
  await writeFile(join(f.repo, '.agents', 'skills', 'gitea-ci', 'EXTRA.md'), 'extra\n');
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY }));
}));

test('unapproved .agents directory in repo refuses export with policy', () => agentFixture(async f => {
  await mkdir(join(f.repo, '.agents', 'skills', 'unknown-skill'), { recursive: true });
  await writeFile(join(f.repo, '.agents', 'skills', 'unknown-skill', 'SKILL.md'), 'x\n');
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY }));
}));

test('.agents parent is a symlink refuses export', () => agentFixture(async f => {
  // Remove tracked .agents and replace with a symlink
  await rm(join(f.repo, '.agents'), { recursive: true });
  const target = join(f.dir, 'fake-agents');
  await mkdir(target); await writeFile(join(target, 'file'), 'x');
  await symlink(target, join(f.repo, '.agents'));
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY }));
}));

test('symlink at agent file path refuses export', () => agentFixture(async f => {
  // Replace the SKILL.md with a symlink
  await rm(join(f.repo, '.agents', 'skills', 'gitea-ci', 'SKILL.md'));
  await symlink('../../../README.md', join(f.repo, '.agents', 'skills', 'gitea-ci', 'SKILL.md'));
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY }));
}));

test('symlink targeting .agents path in snapshot baseline refuses validateSourceSnapshot', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  assert.equal(snap.version, 2);
  // Inject a symlink entry whose target resolves to an .agents path
  const target = Buffer.from('.agents/skills/gitea-ci/SKILL.md');
  const oid = gitObjectId('blob', target);
  const fakeLink = { oid, size: target.length, sha256: digest(target), data: target.toString('base64') };
  const clone = JSON.parse(JSON.stringify(snap));
  // Replace an existing blob with a symlink blob pointing to .agents
  clone.blobs.push(fakeLink); clone.blobs.sort((a, b) => a.oid.localeCompare(b.oid));
  clone.baseline.push({ path: 'link', mode: '120000', blob: oid });
  clone.baseline.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  // Recompute the seal so refusal exercises the target guard, not a bad hash.
  const { fingerprint: _f, ...body } = clone; clone.fingerprint = digest(JSON.stringify(body));
  assert.throws(() => validateSourceSnapshot(clone, { sourcePolicy: FULL_POLICY }));
}));

test('case-variant .agents path refuses export and sourcePath', () => agentFixture(async f => {
  // Test sourcePath directly for case variants
  assert.throws(() => sourcePath('.Agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('.AGENTS/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('.Agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, directory: false }));
}));

test('nested .agents path in non-root position refuses', () => {
  assert.throws(() => sourcePath('src/.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('src/.agents', { sourcePolicy: FULL_POLICY, directory: true }));
});

test('sourcePath directory prefix validation allows structural prefixes only', () => {
  // Valid structural prefixes
  assert.equal(sourcePath('.agents', { sourcePolicy: FULL_POLICY, directory: true }), '.agents');
  assert.equal(sourcePath('.agents/skills', { sourcePolicy: FULL_POLICY, directory: true }), '.agents/skills');
  assert.equal(sourcePath('.agents/skills/gitea-ci', { sourcePolicy: FULL_POLICY, directory: true }), '.agents/skills/gitea-ci');
  // Exact file paths as directories refuse (not a prefix of anything)
  assert.throws(() => sourcePath('.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, directory: true }));
  // Non-structural prefix refuses
  assert.throws(() => sourcePath('.agents/other', { sourcePolicy: FULL_POLICY, directory: true }));
  // With partial policy: only valid prefixes for included files
  assert.equal(sourcePath('.agents', { sourcePolicy: PARTIAL_POLICY, directory: true }), '.agents');
  assert.throws(() => sourcePath('.agents/skills/mailhub-analysis', { sourcePolicy: PARTIAL_POLICY, directory: true }));
});

test('sourcePath without policy refuses all .agents paths', () => {
  assert.throws(() => sourcePath('.agents/skills/gitea-ci/SKILL.md'));
  assert.throws(() => sourcePath('.agents/skills/gitea-ci/SKILL.md', {}));
  assert.throws(() => sourcePath('.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: undefined, mode: '100644' }));
  assert.throws(() => sourcePath('.agents', { directory: true }));
});

test('sourcePath with empty policy refuses .agents paths', () => {
  assert.throws(() => sourcePath('.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: EMPTY_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('.agents', { sourcePolicy: EMPTY_POLICY, directory: true }));
});

test('sourcePath still refuses .git, .pi, .claude, .gitmodules regardless of policy', () => {
  assert.throws(() => sourcePath('.git/config', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('.pi/settings', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('.claude/config', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('.gitmodules', { sourcePolicy: FULL_POLICY, mode: '100644' }));
  assert.throws(() => sourcePath('src/.Git/file', { sourcePolicy: FULL_POLICY, mode: '100644' }));
});

test('sourcePath refuses symlink mode for agent files', () => {
  assert.throws(() => sourcePath('.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, mode: '120000' }));
  assert.throws(() => sourcePath('.agents/skills/mailhub-analysis/contract.json', { sourcePolicy: FULL_POLICY, mode: '120000' }));
});

test('sourcePath allows regular modes for approved agent files, never a mode-less permission grant', () => {
  assert.throws(() => sourcePath(INERT_AGENT_FILES[0], { sourcePolicy: FULL_POLICY }));
  assert.throws(() => sourcePath('.agents', { sourcePolicy: FULL_POLICY, directory: 'yes' }));
  assert.throws(() => sourcePath('.agents', { sourcePolicy: FULL_POLICY, directory: true, mode: '100644' }));
  assert.equal(sourcePath('.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, mode: '100644' }), '.agents/skills/gitea-ci/SKILL.md');
  assert.equal(sourcePath('.agents/skills/gitea-ci/SKILL.md', { sourcePolicy: FULL_POLICY, mode: '100755' }), '.agents/skills/gitea-ci/SKILL.md');
  assert.equal(sourcePath('.agents/skills/mailhub-analysis/contract.json', { sourcePolicy: FULL_POLICY, mode: '100644' }), '.agents/skills/mailhub-analysis/contract.json');
});

test('sourceTrees with policy accepts agent entries; without policy refuses them', () => {
  const agentEntry = { path: '.agents/skills/gitea-ci/SKILL.md', mode: '100644', blob: '0'.repeat(40) };
  assert.ok(sourceTrees([agentEntry], { sourcePolicy: FULL_POLICY }));
  assert.ok(sourceTrees([agentEntry], { sourcePolicy: PARTIAL_POLICY })); // gitea-ci IS in PARTIAL_POLICY
  assert.throws(() => sourceTrees([agentEntry]));
  assert.throws(() => sourceTrees([agentEntry], {}));
  assert.throws(() => sourceTrees([agentEntry], { sourcePolicy: EMPTY_POLICY }));
  // Mailhub entry not in partial policy (PARTIAL_POLICY only has gitea-ci/SKILL.md)
  const mailhubEntry = { path: '.agents/skills/mailhub-analysis/SKILL.md', mode: '100644', blob: '0'.repeat(40) };
  assert.throws(() => sourceTrees([mailhubEntry], { sourcePolicy: PARTIAL_POLICY }));
  assert.ok(sourceTrees([mailhubEntry], { sourcePolicy: FULL_POLICY }));
});

test('v2 validateSourceSnapshot refuses extra keys and standard v1 mutation attacks', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  for (const mutate of [
    s => { s.extra = true; },
    s => { s.fingerprint = '0'.repeat(64); },
    s => { s.head.oid = '0'.repeat(40); },
    s => { s.head.tree = '0'.repeat(40); },
    s => { s.blobs[0].data = 'AAAA'; },
    s => { s.baseline[0].blob = '0'.repeat(40); },
    s => { s.version = 1; },
    s => { s.objectFormat = 'sha256'; },
  ]) {
    const clone = JSON.parse(JSON.stringify(snap)); mutate(clone);
    assert.throws(() => validateSourceSnapshot(clone, { sourcePolicy: FULL_POLICY }));
  }
}));

test('.agents in validateSourceSnapshot v2 baseline with symlink mode refuses', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  const clone = JSON.parse(JSON.stringify(snap));
  const idx = clone.baseline.findIndex(e => e.path === '.agents/skills/gitea-ci/SKILL.md');
  if (idx >= 0) { clone.baseline[idx].mode = '120000'; }
  else {
    // agent file not in baseline (was deleted); inject one
    const data = Buffer.from('link-target');
    const oid = gitObjectId('blob', data);
    clone.blobs.push({ oid, size: data.length, sha256: digest(data), data: data.toString('base64') });
    clone.blobs.sort((a, b) => a.oid.localeCompare(b.oid));
    clone.baseline.push({ path: '.agents/skills/gitea-ci/SKILL.md', mode: '120000', blob: oid });
    clone.baseline.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  }
  const { fingerprint: _f, ...body } = clone; clone.fingerprint = digest(JSON.stringify(body));
  assert.throws(() => validateSourceSnapshot(clone, { sourcePolicy: FULL_POLICY }));
}));

test('v2 export with partial policy only allows files in that policy subset', () => agentFixture(async f => {
  // PARTIAL_POLICY only contains INERT_AGENT_FILES[0] = .agents/skills/gitea-ci/SKILL.md
  // Other .agents files exist in the repo → should fail (unapproved control source)
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: PARTIAL_POLICY }));
}));

test('v2 export with partial policy succeeds when only approved files are present', () => agentFixture(async f => {
  // Remove the mailhub files from both working tree and git history so HEAD only has gitea-ci
  f.git('rm', '-r', '.agents/skills/mailhub-analysis');
  f.git('commit', '-qm', 'remove mailhub');
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: PARTIAL_POLICY });
  assert.equal(snap.version, 2);
  assert.deepEqual(snap.sourcePolicy.inertAgentFiles, [INERT_AGENT_FILES[0]]);
  assert.ok(snap.baseline.some(e => e.path === INERT_AGENT_FILES[0]));
  assert.equal(validateSourceSnapshot(snap, { sourcePolicy: PARTIAL_POLICY }).snapshot.fingerprint, snap.fingerprint);
  // Full policy refuses this v2 (sourcePolicy mismatch)
  assert.throws(() => validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY }));
}));

test('link through .agents path in symlink resolution refuses validateSourceSnapshot', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  // Inject symlink with target containing .agents component
  const escTarget = Buffer.from('.agents/skills/gitea-ci/../../../etc');
  const escOid = gitObjectId('blob', escTarget);
  const clone = JSON.parse(JSON.stringify(snap));
  clone.blobs.push({ oid: escOid, size: escTarget.length, sha256: digest(escTarget), data: escTarget.toString('base64') });
  clone.blobs.sort((a, b) => a.oid.localeCompare(b.oid));
  clone.baseline.push({ path: 'escape', mode: '120000', blob: escOid });
  clone.baseline.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const { fingerprint: _f, ...body } = clone; clone.fingerprint = digest(JSON.stringify(body));
  assert.throws(() => validateSourceSnapshot(clone, { sourcePolicy: FULL_POLICY }));
}));

test('v2 file/directory collision for .agents paths refuses', () => {
  // If snapshot baseline has both .agents/skills/gitea-ci/SKILL.md and .agents/skills/gitea-ci/SKILL.md/child
  // that's a file/dir collision caught by sourceTrees
  const fakeOid = '0'.repeat(40);
  const entries = [
    { path: '.agents/skills/gitea-ci/SKILL.md', mode: '100644', blob: fakeOid },
    { path: '.agents/skills/gitea-ci/SKILL.md/child', mode: '100644', blob: fakeOid },
  ];
  assert.throws(() => sourceTrees(entries, { sourcePolicy: FULL_POLICY }));
});

test('v2 snapshot canonical serialization order: version, sourcePolicy, objectFormat, head, baseline, blobs, indexSha256, fingerprint', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  const { snapshot } = validateSourceSnapshot(snap, { sourcePolicy: FULL_POLICY });
  const keys = Object.keys(snapshot);
  assert.deepEqual(keys, ['version', 'sourcePolicy', 'objectFormat', 'head', 'baseline', 'blobs', 'indexSha256', 'fingerprint']);
}));

test('v2 fingerprint is SHA256 of canonical JSON body without fingerprint field', () => agentFixture(async f => {
  const snap = await exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY });
  const { fingerprint, ...body } = snap;
  assert.equal(fingerprint, digest(JSON.stringify(body)));
}));

test('v1 fingerprint unchanged: byte-identical to old version1 format', () => sourceFixture(async f => {
  const { fingerprint, ...body } = f.source;
  assert.equal(fingerprint, digest(JSON.stringify(body)));
  // v1 body must NOT contain sourcePolicy key
  assert.ok(!Object.keys(body).includes('sourcePolicy'));
}));

test('export captures independent policy before awaits and refuses unknown option selectors', () => sourceFixture(async f => {
  const options = { sourcePolicy: structuredClone(FULL_POLICY) };
  const pending = exportSourceSnapshot(f.repo, f.runtime, options);
  options.sourcePolicy.inertAgentFiles.length = 0;
  options.sourcePolicy = EMPTY_POLICY;
  const value = await pending;
  assert.equal(value.version, 2); assert.deepEqual(value.sourcePolicy, FULL_POLICY);
  assert.equal(validateSourceSnapshot(value, { sourcePolicy: FULL_POLICY }).snapshot.fingerprint, value.fingerprint);
  await assert.rejects(exportSourceSnapshot(f.repo, f.runtime, { sourcePolicy: FULL_POLICY, autoApprove: true }));
  assert.throws(() => validateSourceSnapshot(value, { sourcePolicy: FULL_POLICY, fromPayload: true }));
}));
