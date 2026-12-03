// Purpose narrowing and model-free Python operator fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { environments, selectEnvironment, workerTools } from '../environments.mjs';
import { resultFixture } from './result-transfer-fixture.mjs';

test('v2 source-review purpose narrowing needs no fake checked approval and cannot widen capabilities', () => resultFixture(async f => {
  const runtime = structuredClone(f.runtime);
  runtime.environmentPurposes = ['source-review']; runtime.environments = { 'source-review': runtime.environments['source-review'] }; runtime.profiles = {};
  const entries = environments(runtime); assert.equal(entries.length, 1); assert.equal(entries[0].capabilities.checks, false); assert.deepEqual(entries[0].verificationProfiles, []);
  assert.deepEqual(workerTools({ execution: entries[0] }), ['read', 'grep', 'find', 'ls']);
  for (const environment of ['implementation', 'implementation-checked']) assert.throws(() => selectEnvironment({ environment, checks: [] }, runtime));
  for (const purposes of [[], ['implementation'], ['implementation', 'source-review'], ['source-review', 'source-review'], true, 'source-review']) {
    assert.throws(() => environments({ ...runtime, environmentPurposes: purposes }));
  }
  assert.throws(() => environments({ ...runtime, environmentProtocol: 1 }));
  assert.throws(() => environments({ ...runtime, environments: f.runtime.environments }));
  const noOptIn = { ...runtime }; delete noOptIn.environmentPurposes; assert.throws(() => environments(noOptIn));
  assert.equal(environments(f.runtime).length, 3); // Existing v1/v2 contract unchanged.
}));

test('dedicated remote review sandbox has no-auth, raw private Git and strict context controls', () => {
  const path = fileURLToPath(new URL('./test_remote_review_operator.py', import.meta.url));
  const result = execFileSync('python3', ['-B', path, 'OperatorTests', 'FirstRevisionOperatorTests'], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, maxBuffer: 1024 * 1024 });
  assert.ok(!result.includes('FAILED'));
});

test('real source-review filesystem namespace with immutable public fake-Pi fixtures (no model)',
  { skip: process.env.PI_TEST_REMOTE_REVIEW_NAMESPACE !== '1' && 'Set PI_TEST_REMOTE_REVIEW_NAMESPACE=1 for local model-free namespace probe' }, () => {
    const path = fileURLToPath(new URL('./test_remote_review_operator.py', import.meta.url));
    execFileSync('python3', ['-B', path, 'NamespaceTests', 'NamespaceWritableTests'], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, maxBuffer: 1024 * 1024 });
  });
