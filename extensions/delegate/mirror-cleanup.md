# Explicit local review-mirror cleanup (internal API)

`mirror-cleanup.mjs` handles only the inert local mirrors created by
[result-transfer](result-transfer.md). It neither queries nor deletes remote
workers, source repositories, task state, Pueue records or permanent fences.
There is no model-facing tool, SSH operation, runtime enablement or background
retention process. Ordinary local delegate cleanup is unchanged.

## Independent local identity and permission

Import now returns `mirrorIdentity: {device, inode, materialization}`. The UUID
`materialization` is independently generated locally and stored in `review.json`.
Retain this exact handle with the controller's original result/origin/binding.
A later import of the same result gets a different UUID, even if its pathname or
filesystem inode is reused. Old cleanup requests cannot silently select that new
materialization. Missing/older pilot materialization metadata refuses rather than
being upgraded or assigned a guessed identity. Do not reconstruct a trusted identity
from a remote response.

```text
cleanupReviewMirror(envelope,
  {binding, origin, originIdentity, mirrorRoot, runtime, sessionFiles?},
  {expectedIdentity, disposition: "used"|"discarded", summary},
  {guard?})
```

The caller must have reviewed/applied or deliberately discarded this result,
retained required source/reports/evidence outside the disposable mirror and
established foreground users idle. The short summary documents that handoff, not
an automatic approval or provider outcome. `sessionFiles` comes from trusted
local session context; current/originating session paths and their realpath aliases
inside the target block removal. No unrelated process/session scan is performed.
Cleanup is an explicit action, never triggered by worker exit, import success,
failed checks, a missing backend row or a network disconnect.

`runtime` is trusted local controller configuration, including an absolute `flock`
executable. Import and cleanup share an exclusive per-task kernel lock in
`<mirrorRoot>/.locks/<task>`. The pre-existing mirror root must be canonical/private,
outside source/worktree/state roots, without inherited Git discovery or payload
mounts. All snapshots of one remote task serialize locally, independently from
that task's remote lock/backend. These minimal lock files stay outside deleted
mirrors; they are not disposal claims or archives.

## Exact validation before removal

The API validates/copies the entire retained envelope, independent binding and
original transport snapshot before asynchronous work. It checks the exact local
root identity/materialization, original local mapping in review metadata, expected
change manifest and explicit source-drift state. Cleanup does not reread or modify
the original checkout: integration may already have changed it. Source drift is
not permission to broaden cleanup into that checkout.

Expected file/directory names, sizes and SHA256 hashes are derived from the
validated envelope/origin, not an unrestricted deletion list. All content is
compared, including full supported artifacts and canonical metadata. Files must
be private, user-owned single-link regular files (0600); directories are 0700 on
the same device. Actual symlinks, hardlinks, executables, special files, unknown
entries or modified bytes refuse. Mirror symlinks are inert regular target-byte
files, so no deletion follows a source symlink into shared targets.

Review/closing metadata is bounded to 64 MiB (the change projection can repeat
long paths from two independently bounded source snapshots); source/envelope limits
are unchanged. The directory walk bounds visited entries from the validated manifests, decodes
names as strict UTF-8, and hashes file content in fixed-size chunks with stable
held-descriptor stat checks. No shell, Git, model, check command, recursive rm,
chmod, source evaluation or imported executable runs. Only the configured `flock`
helper is invoked. Parent/root identity and mount/Git-discovery guards are rechecked
before destruction; entries are validated again while removing them.

## Interruption and explicit completion

After a full initial inspection, cleanup exclusively creates and fsyncs a private
`mirror-cleanup.json` **inside that mirror**, then syncs the directory. It binds the
result/origin fingerprints, local identity/materialization and exact review
metadata. Only then can expected files disappear. The marker contains no remote
authority, credentials, retry grant or unrestricted path inventory.

An explicitly requested repeat must supply the same independently retained result,
origin, binding and local identity. Current guards still apply. It may finish a
SUBSET of the original expected content: already removed paths are tolerated, but
new/modified/unsafe content still blocks. Review metadata is retained until last;
if it was removed during an interruption, its exact bound copy in the closing
marker remains available. Present null/false/array/malformed/contradictory markers
are corruption, never absence. No automatic repeat or record repair occurs.

The closing marker is deleted last, followed by the empty mirror directory and a
parent-directory sync. A last-unlink/rmdir crash or lost response can leave the
outcome unknown. An absent mirror or missing marker is **not fabricated historical
completion**, and repeated removal does not return success on absence. Inspect
and preserve unexplained state instead of manufacturing metadata. A partial import
without valid `review.json` is not a reviewed mirror and cannot enter this cleanup
API; it remains a separate explicit inspection/manual-cleanup boundary.

Successful cleanup returns the exact removed mirror, disposition/summary,
`remoteCleanup: false` and `archived: false`. There is no permanent disposal claim,
archive, retained source copy, global sweep or automatic deletion of sibling
mirrors/locks. Required data must already have been kept by the caller.

## Independent remote boundary

This module does not implement remote cleanup or make the workflow available.
The separate [internal remote cleanup pilot](remote-cleanup.md) owns initial
fully admitted no-check tasks' private main repositories, worktrees and scratch.
It independently checks current backend/scope/host/runtime/result affinity,
foreign refs/worktrees and permanent preparation/nonce fences, retaining bindings
while repositories/records are removed. Neither API is an SSH/model-facing endpoint.
Ordinary local `cleanupWorkspace` still refuses remote-prepared tasks. Do not bypass
it or use local mirror deletion as evidence of remote completion.

## Verification

`test/mirror-cleanup.test.mjs` uses temporary Git/preparation fixtures with a fake
backend, then exercises only local mirrors. Cases include exact deletion with
remote/source/sibling preservation, identity/materialization fencing, malformed
requests/metadata, symlink/hardlink/special/private-mode refusals, shared locks,
changed bytes at the destructive gate, protected session aliases and explicit
completion of interrupted closing subsets. No live backend/model/service,
production data, SDK setup or deployment is involved.
