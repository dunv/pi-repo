// Data-only syntax for an independently approved checked source policy.
// Explicit source-v2 consumers may opt in; default source-v1 stays strict.
// This grammar is never policy approval or a native capability advertisement.
import { keys } from './host-protocol.mjs';

export const INERT_AGENT_FILES = Object.freeze([
  '.agents/skills/gitea-ci/SKILL.md',
  '.agents/skills/mailhub-analysis/SKILL.md',
  '.agents/skills/mailhub-analysis/contract.json',
]);

export function inertSourcePolicy(value) {
  if (!keys(value, ['version', 'inertAgentFiles']) || value.version !== 1
    || !Array.isArray(value.inertAgentFiles) || value.inertAgentFiles.length > INERT_AGENT_FILES.length
    || value.inertAgentFiles.some((path, i) => !INERT_AGENT_FILES.includes(path)
      || i > 0 && value.inertAgentFiles[i - 1] >= path)) {
    throw new Error('Invalid inert-source policy; only sorted exact approved regular files are supported');
  }
  return { version: 1, inertAgentFiles: [...value.inertAgentFiles] };
}

// A narrow exception predicate, NOT a general path validator. Callers must still
// enforce the ordinary source bounds/traversal/type/symlink rules. Never apply
// this predicate to directory entries or symlink targets. Both executable and
// non-executable regular Git blobs are inert data; symlink mode is not permitted.
export function allowsInertAgentFile(path, mode, policy) {
  const approved = inertSourcePolicy(policy);
  return ['100644', '100755'].includes(mode) && approved.inertAgentFiles.includes(path);
}
