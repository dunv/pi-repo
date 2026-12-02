import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assertValidSessionId } from '../../../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js';
import { isOwnerSessionId, validRemoteOwner, MAX_OWNER_SESSION_ID } from '../owner.mjs';
import { isUUID } from '../host-protocol.mjs';

const taskboard = 'tb-815105884b414450a18ab39444cbdc98-explain';
test('descriptive owner IDs accept bounded Pi identifiers, including real Taskboard IDs, without changing UUID validation', () => {
  for (const id of [randomUUID(), randomUUID().toUpperCase(), taskboard, 'A', 'named_session.v2-3', 'a'.repeat(MAX_OWNER_SESSION_ID)]) {
    assert.doesNotThrow(() => assertValidSessionId(id));
    assert.equal(isOwnerSessionId(id), true);
    assert.equal(validRemoteOwner({ session: id }), true);
    assert.equal(validRemoteOwner({ session: id, name: 'Named session' }), true);
  }
  assert.equal(isUUID(taskboard), false);
  assert.equal(isUUID('named_session.v2-3'), false);
  assert.equal(isUUID(randomUUID()), true);
});

test('owner metadata rejects unsafe, malformed, oversized and extra wire fields', () => {
  for (const id of ['', null, undefined, 7, {}, [], '.', '..', '-name', 'name-', '_name', 'name.', 'name_',
    'name/path', '../name', 'name name', 'name\nname', 'name\0name', 'é', 'a'.repeat(MAX_OWNER_SESSION_ID + 1)]) {
    assert.equal(isOwnerSessionId(id), false);
    assert.equal(validRemoteOwner({ session: id }), false);
  }
  for (const owner of [null, [], {}, { session: taskboard, file: '/never-transferred/session.jsonl' },
    { session: taskboard, name: 7 }, { session: taskboard, name: 'a'.repeat(81) },
    { session: taskboard, name: 'line\nbreak' }, { session: taskboard, name: '\x1bterminal' }]) {
    assert.equal(validRemoteOwner(owner), false);
  }
  assert.equal(validRemoteOwner({ session: taskboard, name: 'a'.repeat(80) }), true);
});
