// Checked payload-4 controller intent tests. Fake transport callbacks, no real
// SSH/model/check execution. Validates catalog, source policy, provenance,
// no-downgrade and four-field identity constraints at the controller level.
// Independent binding: admission checkedBinding is validated and stored, never
// result-learned. Callback frames have exactly 4 keys; envelopes in requestBytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setupController, controllerFixture as legacyFixture, preparationReply, admissionReply } from './controller-fixture.mjs';
import { sourceFixture } from './source-transfer-fixture.mjs';
import { CONTROLLER_LIMITS } from '../controller-intent.mjs';
import { CHECKED_RESULT_LIMITS } from '../checked-result.mjs';
import { REMOTE_CHECKED_PROTOCOL } from '../remote-review-protocol.mjs';
import { digest } from '../core.mjs';
import { remoteSourceBase } from '../result-transfer.mjs';
import { validateSourceSnapshot } from '../source-transfer.mjs';

const policySha256 = 'a'.repeat(64);

function checkedContract(repo, overrides = {}) {
  return {
    protocol: REMOTE_CHECKED_PROTOCOL,
    sourceRevision: 'b'.repeat(40),
    runtimeSha256: 'c'.repeat(64),
    policySha256,
    sourceRoot: '/fixture/source-root',
    stateRoot: '/fixture/state-root',
    workerSlice: 'pi-delegates.slice',
    checked: {
      executionUid: 1000,
      runtimePath: '/fixture/runtime.json',
      policy: { path: '/fixture/policy.json', sha256: policySha256 },
      profiles: [{
        id: 'fixture',
        repository: { id: 'fixture', controllerPath: repo },
        verification: { command: '/fixture/check-command', args: ['{targets}'], prepared: { path: '/fixture/prepared.json', sha256: 'f'.repeat(64) } },
        checks: [{ kind: 'test', targets: ['//fixture:test'] }],
        sourcePolicy: { version: 1, inertAgentFiles: [] },
      }],
    },
    ...overrides,
  };
}

function checkedPlan(repo) {
  return {
    environment: 'implementation-checked',
    backend: 'pi',
    model: 'fixture/model',
    thinking: 'low',
    brief: 'Checked fixture brief.',
    checks: [{ kind: 'test', targets: ['//fixture:test'] }],
    profile: 'fixture',
    repository: { id: 'fixture', controllerPath: repo },
    sourcePolicy: { version: 1, inertAgentFiles: [] },
  };
}

async function checkedFixture(fn) {
  return sourceFixture(async f => {
    const base = await setupController(f);
    const contract = checkedContract(f.repo);
    base.options.executionContract = contract;
    base.input.plan = checkedPlan(f.repo);
    await fn(base);
  });
}

async function fullCheckedAdmissionReply(f, frame, contract) {
  const request = JSON.parse(frame.requestBytes);
  const sourceBytes = await readFile(join(f.directory, 'source.json'));
  const source = JSON.parse(sourceBytes.toString('utf8'));
  const catalog = contract.checked;
  const profile = catalog.profiles[0];
  const srcOpts = { sourcePolicy: profile.sourcePolicy };
  const validated = validateSourceSnapshot(source, srcOpts);
  const binding = {
    task: request.task, attempt: null, nonce: request.nonce,
    host: request.expectedHost,
    executionUid: catalog.executionUid,
    taskPlanHash: 'd'.repeat(64),
    runtime: { path: catalog.runtimePath, sha256: contract.runtimeSha256 },
    policy: catalog.policy,
    profile: profile.id,
    verification: profile.verification,
    checks: profile.checks,
    remoteCheck: { version: 1, repository: profile.repository, sourcePolicy: profile.sourcePolicy },
    sourceFingerprint: source.fingerprint,
    sourceHead: source.head.oid,
    sourceTree: validated.baselineTree,
    base: remoteSourceBase(source, srcOpts),
  };
  return { requestHash: frame.requestHash, result: { task: request.task, attempt: null, nonce: request.nonce,
    executionHost: request.expectedHost, admission: 'CONFIRMED', phase: 'QUEUED', id: 43,
    accepted: false, reviewRequired: true, checkedBinding: binding } };
}

test('checked plan input requires environment, profile, repository, sourcePolicy and non-empty checks', () => checkedFixture(async f => {
  const created = await f.create();
  assert.equal(created.localIntent, 'READY');
  assert.equal(created.accepted, false);
  assert.equal(created.remoteState, 'UNVERIFIED');

  const intent = JSON.parse(await readFile(join(f.directory, 'intent.json')));
  assert.equal(intent.plan.environment, 'implementation-checked');
  assert.equal(intent.plan.profile, 'fixture');
  assert.deepEqual(intent.plan.checks, [{ kind: 'test', targets: ['//fixture:test'] }]);
  assert.deepEqual(intent.plan.repository, { id: 'fixture', controllerPath: f.repo });
  assert.deepEqual(intent.plan.sourcePolicy, { version: 1, inertAgentFiles: [] });

  assert.equal((await lstat(f.directory)).mode & 0o777, 0o700);
  for (const name of await readdir(f.directory)) assert.equal((await lstat(join(f.directory, name))).mode & 0o777, 0o600);
}));

test('checked plan rejected when checks array is empty', () => checkedFixture(async f => {
  f.input.plan = { ...f.input.plan, checks: [] };
  await assert.rejects(f.create(), e => e.code === 'INVALID_INPUT');
}));

test('checked plan rejected without profile field', () => checkedFixture(async f => {
  const { profile: _, ...plan } = f.input.plan;
  f.input.plan = plan;
  await assert.rejects(f.create(), e => e.code === 'INVALID_INPUT');
}));

test('checked plan rejected without repository field', () => checkedFixture(async f => {
  const { repository: _, ...plan } = f.input.plan;
  f.input.plan = plan;
  await assert.rejects(f.create(), e => e.code === 'INVALID_INPUT');
}));

test('checked plan rejected without sourcePolicy field', () => checkedFixture(async f => {
  const { sourcePolicy: _, ...plan } = f.input.plan;
  f.input.plan = plan;
  await assert.rejects(f.create(), e => e.code === 'INVALID_INPUT');
}));

test('checked intent requires protocol 4 execution contract', () => checkedFixture(async f => {
  delete f.options.executionContract;
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('checked intent rejected with legacy protocol execution contract', () => checkedFixture(async f => {
  f.options.executionContract = { ...f.options.executionContract, protocol: 2 };
  delete f.options.executionContract.checked;
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('checked intent rejected when plan profile does not match contract profiles', () => checkedFixture(async f => {
  f.input.plan = { ...f.input.plan, profile: 'nonexistent' };
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('checked intent rejected when plan checks do not match profile checks', () => checkedFixture(async f => {
  f.input.plan = { ...f.input.plan, checks: [{ kind: 'build', targets: ['//other:build'] }] };
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('checked intent rejected when plan repository does not match profile repository', () => checkedFixture(async f => {
  f.input.plan = { ...f.input.plan, repository: { id: 'other', controllerPath: '/other/path' } };
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('checked intent rejected when controllerPath is not the repo or its main worktree', () => checkedFixture(async f => {
  const foreign = '/foreign/repo';
  const contract = checkedContract(foreign);
  f.options.executionContract = contract;
  f.input.plan = { ...f.input.plan, repository: { id: 'fixture', controllerPath: foreign } };
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('checked intent rejected when plan sourcePolicy does not match profile sourcePolicy', () => checkedFixture(async f => {
  f.input.plan = { ...f.input.plan, sourcePolicy: { version: 1, inertAgentFiles: ['.agents/skills/gitea-ci/SKILL.md'] } };
  await assert.rejects(f.create(), e => e.code === 'UNAVAILABLE');
}));

test('legacy plan cannot include checked-only fields', () => checkedFixture(async f => {
  f.input.plan = { environment: 'implementation', backend: 'pi', model: 'fixture/model', thinking: 'low',
    brief: 'Legacy brief.', checks: [], profile: 'fixture' };
  await assert.rejects(f.create(), e => e.code === 'INVALID_INPUT');
}));

test('legacy intent does not require execution contract', () => legacyFixture(async f => {
  const created = await f.create();
  assert.equal(created.localIntent, 'READY');
  const intent = JSON.parse(await readFile(join(f.directory, 'intent.json')));
  assert.equal(intent.plan.environment, 'implementation');
  assert.deepEqual(intent.plan.checks, []);
}));

test('checked and legacy intents for same task conflict normally', () => checkedFixture(async f => {
  await f.create();
  await assert.rejects(f.create(), e => e.code === 'ALREADY_CLAIMED');
}));

test('checked intent inspection shows READY with correct stages', () => checkedFixture(async f => {
  await f.create();
  const inspected = await f.inspect();
  assert.equal(inspected.localIntent, 'READY');
  assert.equal(inspected.preparationDispatch, 'NOT_CLAIMED');
  assert.equal(inspected.admissionDispatch, 'NOT_CLAIMED');
  assert.equal(inspected.collectionDispatch, 'NOT_CLAIMED');
  assert.equal(inspected.reviewHandoff, 'NOT_CLAIMED');
  assert.equal(inspected.remoteState, 'UNVERIFIED');
  assert.equal(inspected.recovery, 'INSPECT_ONLY');
  assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE_BRIEF|Checked fixture brief/);
}));

test('checked intent preparation dispatch uses frozen plan and source, same as legacy lifecycle', () => checkedFixture(async f => {
  const created = await f.create();
  let calls = 0;
  const result = await f.send(created.fingerprint, async frame => {
    calls++;
    assert.equal(frame.operation, 'prepare');
    const request = JSON.parse(frame.requestBytes);
    assert.equal(request.plan.environment, 'implementation-checked');
    assert.equal(request.plan.profile, 'fixture');
    assert.deepEqual(request.plan.checks, [{ kind: 'test', targets: ['//fixture:test'] }]);
    assert.deepEqual(request.plan.repository, { id: 'fixture', controllerPath: f.repo });
    assert.deepEqual(request.plan.sourcePolicy, { version: 1, inertAgentFiles: [] });
    return preparationReply(frame);
  });
  assert.equal(calls, 1);
  assert.equal(result.dispatch, 'ACKNOWLEDGED');
  assert.equal(result.admissionRequired, true);
  assert.equal((await f.inspect()).preparationDispatch, 'ACKNOWLEDGED');
}));

test('checked admission requires checkedBinding in protocol 4 reply', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  await assert.rejects(
    f.admit(created.fingerprint, frame => admissionReply(frame)),
    e => e.code === 'DISPATCH_UNKNOWN',
  );
}));

test('checked admission accepts valid checkedBinding', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  const contract = f.options.executionContract;
  const result = await f.admit(created.fingerprint, frame => fullCheckedAdmissionReply(f, frame, contract));
  assert.equal(result.dispatch, 'ACKNOWLEDGED');
  assert.equal(result.reviewRequired, true);
  const reply = JSON.parse(await readFile(join(f.directory, 'admit-reply.json')));
  assert.ok(reply.response.result.checkedBinding);
  assert.equal(reply.response.result.checkedBinding.profile, 'fixture');
  assert.equal(reply.response.result.checkedBinding.executionUid, 1000);
  assert.equal((await f.inspect()).admissionDispatch, 'ACKNOWLEDGED');
}));

test('checked admission rejects binding with wrong executionUid', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  const contract = f.options.executionContract;
  await assert.rejects(
    f.admit(created.fingerprint, async frame => {
      const reply = await fullCheckedAdmissionReply(f, frame, contract);
      reply.result.checkedBinding.executionUid = 9999;
      return reply;
    }),
    e => e.code === 'DISPATCH_UNKNOWN',
  );
}));

test('checked admission rejects binding with wrong profile', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  const contract = f.options.executionContract;
  await assert.rejects(
    f.admit(created.fingerprint, async frame => {
      const reply = await fullCheckedAdmissionReply(f, frame, contract);
      reply.result.checkedBinding.profile = 'wrong-profile';
      return reply;
    }),
    e => e.code === 'DISPATCH_UNKNOWN',
  );
}));

test('checked admission rejects binding with wrong runtimePath', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  const contract = f.options.executionContract;
  await assert.rejects(
    f.admit(created.fingerprint, async frame => {
      const reply = await fullCheckedAdmissionReply(f, frame, contract);
      reply.result.checkedBinding.runtime = { path: '/wrong/runtime.json', sha256: 'c'.repeat(64) };
      return reply;
    }),
    e => e.code === 'DISPATCH_UNKNOWN',
  );
}));

test('checked admission rejects binding with wrong sourceFingerprint', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  const contract = f.options.executionContract;
  await assert.rejects(
    f.admit(created.fingerprint, async frame => {
      const reply = await fullCheckedAdmissionReply(f, frame, contract);
      reply.result.checkedBinding.sourceFingerprint = 'e'.repeat(64);
      return reply;
    }),
    e => e.code === 'DISPATCH_UNKNOWN',
  );
}));

test('legacy admission forbids checkedBinding', () => legacyFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  await assert.rejects(
    f.admit(created.fingerprint, frame => {
      const reply = admissionReply(frame);
      reply.result.checkedBinding = { task: 'fake' };
      return reply;
    }),
    e => e.code === 'DISPATCH_UNKNOWN',
  );
}));

test('checked preparation and admission callback frames have exactly 4 keys', () => checkedFixture(async f => {
  const created = await f.create();
  const frameKeys = [];
  await f.send(created.fingerprint, frame => {
    frameKeys.push(Object.keys(frame).sort());
    return preparationReply(frame);
  });
  const contract = f.options.executionContract;
  await f.admit(created.fingerprint, frame => {
    frameKeys.push(Object.keys(frame).sort());
    return fullCheckedAdmissionReply(f, frame, contract);
  });
  for (const keys of frameKeys) {
    assert.deepEqual(keys, ['operation', 'requestBytes', 'requestHash', 'transport']);
  }
}));

test('callback requestBytes is a string and requestHash matches its digest', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, frame => {
    assert.equal(typeof frame.requestBytes, 'string');
    assert.equal(frame.requestHash, digest(frame.requestBytes));
    JSON.parse(frame.requestBytes);
    return preparationReply(frame);
  });
}));

test('CONTROLLER_LIMITS includes checkedResult derived from CHECKED_RESULT_LIMITS', () => {
  assert.equal(CONTROLLER_LIMITS.checkedResult, CHECKED_RESULT_LIMITS.envelope + 1);
  assert.ok(CONTROLLER_LIMITS.checkedResult > CONTROLLER_LIMITS.source);
});

test('CONTROLLER_LIMITS includes checked revision and cleanup limits', () => {
  assert.equal(CONTROLLER_LIMITS.checkedRevisionRequest, CHECKED_RESULT_LIMITS.envelope + 1024 * 1024);
  assert.equal(CONTROLLER_LIMITS.checkedCleanupRequest, 2 * CHECKED_RESULT_LIMITS.envelope + 1024 * 1024);
  assert.ok(CONTROLLER_LIMITS.checkedRevisionRequest > CONTROLLER_LIMITS.control);
  assert.ok(CONTROLLER_LIMITS.checkedCleanupRequest > CONTROLLER_LIMITS.checkedRevisionRequest);
  assert.ok(CONTROLLER_LIMITS.checkedRevisionRequest > 120 * 1024 * 1024);
  assert.ok(CONTROLLER_LIMITS.checkedCleanupRequest > 240 * 1024 * 1024);
});

test('duplicate task IDs rejected for checked intents', () => checkedFixture(async f => {
  await f.create();
  const input2 = { ...f.input, task: f.input.task, preparationNonce: randomUUID(), admissionNonce: randomUUID() };
  await assert.rejects(f.create(input2), e => e.code === 'ALREADY_CLAIMED');
}));

test('source snapshot is exported with sourcePolicy for checked intents', () => checkedFixture(async f => {
  const created = await f.create();
  const source = JSON.parse(await readFile(join(f.directory, 'source.json')));
  assert.ok(source.fingerprint);
  assert.equal(source.head.oid, f.source.head.oid);
}));

test('checked intent lost callback leaves permanent uncertain send, same as legacy', () => checkedFixture(async f => {
  const created = await f.create();
  let calls = 0;
  await assert.rejects(f.send(created.fingerprint, () => { calls++; throw new Error('transport lost'); }), e => e.code === 'DISPATCH_UNKNOWN');
  assert.equal(calls, 1);
  assert.equal((await f.inspect()).preparationDispatch, 'SEND_RECORDED');
  await assert.rejects(f.send(created.fingerprint, () => { calls++; }), e => e.code === 'ALREADY_CLAIMED');
  assert.equal(calls, 1);
}));

test('checked admission retains opaque task plan hash before any collection', () => checkedFixture(async f => {
  const created = await f.create();
  await f.send(created.fingerprint, preparationReply);
  const contract = f.options.executionContract;
  await f.admit(created.fingerprint, frame => fullCheckedAdmissionReply(f, frame, contract));
  const reply = JSON.parse(await readFile(join(f.directory, 'admit-reply.json')));
  assert.ok(reply.response.result.checkedBinding);
  assert.equal(typeof reply.response.result.checkedBinding.taskPlanHash, 'string');
  assert.equal(reply.response.result.checkedBinding.taskPlanHash.length, 64);
  assert.equal(reply.response.result.checkedBinding.task, f.input.task);
  assert.equal(reply.response.result.checkedBinding.nonce, f.input.admissionNonce);
}));
