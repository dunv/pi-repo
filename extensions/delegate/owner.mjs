// Descriptive initiator metadata, not a task/nonce identity or custody grant.
// Match Pi's documented session-ID alphabet, with a bounded wire representation.
import { keys } from './host-protocol.mjs';
export const MAX_OWNER_SESSION_ID = 256;
export const isOwnerSessionId = value => typeof value === 'string' && value.length <= MAX_OWNER_SESSION_ID
  && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value);
export const validRemoteOwner = owner => keys(owner, ['session', 'name'], ['session']) && isOwnerSessionId(owner.session)
  && (owner.name === undefined || typeof owner.name === 'string' && owner.name.length <= 80 && !/[\x00-\x1f\x7f]/.test(owner.name));
