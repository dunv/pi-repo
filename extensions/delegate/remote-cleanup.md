# Dedicated remote workspace cleanup (internal initial-task pilot)

**Source APIs only; no SSH/model-facing operation or enabled remote runtime.**
`remote-cleanup.mjs` owns cleanup of the private repositories created by
[source preparation](source-transfer.md). It is deliberately separate from
[local inert-mirror cleanup](mirror-cleanup.md) and ordinary local delegate
`cleanupWorkspace`, which still refuses remote-prepared repositories.
No deployment, source pin, isolation/auth approval, provider action or backend
mutation is introduced. Existing read-only SSH protocol limits/operations do not
change, and remote execution remains unavailable through model tools.

## Explicit scope and preconditions

The INITIAL API supports only a fully prepared AND fully admission-recorded
initial v2 no-check task. A separate [first-revision cleanup API](remote-revision-cleanup.md)
now shares bounded deletion mechanics but requires version-2 proof/control files
and independently checks both attempts; this initial path is never its fallback. No checks/profile, revisions, legacy migration or incomplete-admission
recovery is added. [First-revision preparation claims](remote-revision.md), including
partial/corrupt claims whose mutable scratch disappeared, block this initial
cleanup path even when an older cleanup plan exists. They require the separate
explicit first-revision API with complete revision bindings, not deletion of fences
or initial receipt reuse. Incomplete revisions remain unsupported.
Incomplete preparation/admission remains inspect-only; an EXITED,
KILLED or absent backend row cannot manufacture the missing bindings.

```text
cleanupRemoteWorkspace(runtimePath,
  {task, expectedHost, expectedNonce, expectedFingerprint, disposition, summary},
  {observe, guard?, sessionFiles?})

inspectRemoteCleanup(runtimePath,
  {task, expectedHost, expectedNonce, expectedFingerprint},
  {observe})
```

`expectedFingerprint` is the exact latest remote result-envelope fingerprint, not
the core verification hash or originating source fingerprint. The caller must
have reviewed/applied or deliberately discarded that result, retained needed
source/reports/check/provider-outcome evidence outside disposable remote scratch
and established foreground/external build users idle. `disposition` is
`used|discarded`; the short summary belongs to the caller's handoff, not a stored
archive. No unrelated process/session scan or process termination is performed.
Trusted host session paths in `sessionFiles`, including realpath aliases, must not
be inside any deletion root. Controller-local paths are not interpreted remotely.

`observe` is the fixed trusted host backend adapter, not model/request data. It
must check the dedicated compatible backend and return its complete current task
inventory and namespace. Initial result collection verifies admission receipt
ID/creation time/task reference. Cleanup also rejects active/uncertain rows for
ANY nonce referencing the task, duplicate matching labels, wrong namespace,
changed backend identity or unavailable observations. No add/enqueue/group/reset,
kill, credential refresh, provider retry or SDK/bootstrap command is issued.

Actual host identity, exact immutable runtime bytes/path, permanent preparation
claim and both preparation/admission nonce fences must still match. Source/state
parents must be canonical, private, disjoint, unchanged directories. Configured
remote-preparation/admission v1, v2 environment and worker-slice prerequisites are
required; these flags do not prove isolation, model readiness or resource limits.
A changed/missing old runtime blocks; cleanup never adopts the new configuration.
Descriptive `task.owner` metadata uses the same bounded Pi session-ID validator as
preparation/controller intent, including Taskboard-named sessions. Transaction IDs
remain UUIDs. This does not change result/nonce/runtime/source/liveness gates or
grant owner metadata any deletion authority.

## Initial gates under one exclusive task lock

1. Collect a stable result through `collectRemoteResultLocked`, the shared trusted
   result primitive. Its caller retains the exclusive task lock through all later
   gates/removal. This helper is not a transport/admission entry point.
2. Compare the entire result-envelope fingerprint to the independently retained
   expected value. Check the original registered private repository/worktree,
   exact two branch refs (`source` and this delegate), exactly two unlocked/non-
   prunable worktree registrations and no extra worktree-root siblings.
3. Verify the private main checkout still has its original HEAD, original file
   tree and index tree, using raw double-read `verifyCleanSourceHead`. That
   one-tree check does not serialize HEAD twice or reject otherwise valid large
   original imports; public source/result-transfer bounds stay unchanged.
4. Capture bounded inventories of all three exact roots:
   `<remoteSourceRoot>/<task>.worktrees`, `<remoteSourceRoot>/<task>`, and
   `<state>/<task>`. No other source, backend, service, mirror, session or cache
   directory becomes owned by this operation.
5. Recollect/revalidate the result, registrations, main source, inventories,
   runtime, host, backend and current scope liveness. Changed data refuses before
   any closing plan. No marker/receipt is repaired.

Current containment checks cover descendants, current boot and exact scope
identity. When original containment exists it is retained as provenance, but
`assertStoppedEvidence` ALWAYS queries current boot/cgroup liveness; a copied
`stopped: true`, historical terminal backend state or last SSH exit is not proof.
A started worker without containment cannot enter cleanup. A genuinely never-
started task may have no containment, as in the existing idle contract. Arbitrary
foreground users remain the caller's independent responsibility.

## Inventories and deletion mechanics

`cleanup-tree.mjs` validates UTF-8 relative paths, strict entry types/ownership,
device/inode identities, ordinary permission bits, file/link sizes and SHA256
content. It hashes regular files in fixed-size chunks through held no-follow
descriptors; links are hashed as target bytes and are unlinked, never traversed.
Hardlinks, special files, foreign entries, payload mounts (including same-device
bind mounts), replaced roots/entries or unsupported names refuse.

Across roots, at most 100,000 inventoried entries and 256 MiB expanded regular/
link bytes are supported. The transient plan is at most 64 MiB. Three reserved
scratch control files (`task.json`, `remote-cleanup.json`,
`remote-cleanup-closing.json`) are separately validated,
not ordinary deletion-list entries. These are conservative initial no-check limits;
large logs/build output can therefore block. Never loosen bounds or omit unknown
paths to force success. Nothing is archived or copied off-host by cleanup.

The runtime, source parents and original main/common-Git identity remain bound.
The private repository is removed directly, not via a Git command that could
prune/rewrite other repositories. Literal deletion runs only inside held validated
descriptors. User-owned read-only child directories can receive owner access on
that same held inode; files, symlinks and shared targets are never chmodded. Roots
remain 0700. Parent directory removals are synced. Metadata indexes must match the
captured bytes/inodes, not merely have an equivalent source tree.

## Closing and interruption contract

After initial gates, exclusively create/fsync `remote-cleanup.json` INSIDE the
private task directory and sync that directory. It binds the original task,
result fingerprint, runtime seal, parent/root inventories and validated copies of
complete preparation/admission and original containment evidence. The plan has a
canonical SHA256 seal for corruption detection, not a signature or protection
against a compromised host owner. It contains no source/report/brief/credential
bytes, disposition journal or unrestricted caller-supplied path inventory.

Then atomically mark the real task `closing: true` and sync it. With all original
roots/files still intact, exclusively create/fsync `remote-cleanup-closing.json`
binding task, nonce and plan hash. This post-closing seal is required before ANY
removal. A missing task manifest alone never proves that closing happened. If the
flag is durable but the seal is not, an explicit repeat must establish full
original inventory integrity before creating that seal; partial data cannot do so.
Workers and normal revision/source tools cannot run a closing workspace. Removal
order is worktrees, private main repository, scratch contents, then the remaining
task manifest, closing seal, plan and empty scratch directory. The plan stays with
the scratch until last; permanent
preparation claims, nonce fences, task locks and Pueue-owned history survive.
No permanent disposal claim, global sweeper or automatic retention process is added.

An explicitly requested repeat uses the same host/task/nonce/result expectation:

| Current evidence | Supported behavior |
|---|---|
| Plan durable, task not yet closing | Repeat ALL original result/source/registration/inventory gates before closing |
| Closing plan AND durable closing seal with some roots/files removed | Validate remaining data as a SUBSET of the original inventories; query current backend/scope/runtime/claim/fences again |
| Git metadata, admission records or task manifest already removed, with closing seal intact | Use the plan's validated original bindings; never recreate source/receipts/task markers, and still query actual current scope/backend state |
| Missing manifest without a closing seal, or partial roots with only a closing flag | Refuse; do not infer closing or fabricate its seal from absence |
| New/replaced/changed files, foreign refs before closing, corrupt plan or changed runtime/fences | Refuse and retain remaining evidence; no silent re-plan, overwrite, fallback or repair |
| No plan or last-unlink/rmdir/lost-reply ambiguity | Report current path presence only; never fabricate historical completion or repeat workload submission |

A PLANNED transaction is not permission to accept changed source merely because a
later source fingerprint happens to match again. Git cache/index bytes or inodes
may also have changed during foreground inspection. Exact inventories remain
immutable; even semantically equivalent changed metadata can block. Such state
needs explicit investigation/separately reviewed reconciliation, not marker edits,
re-admission or automatic inventory replacement.

Copied binding validators do not use the ordinary local `closing` shortcut to
accept an incomplete transaction. Full original preparation and admission records
must validate on every continuation, including runtime/plan hashes, receipts and
permanent nonce reservations. Missing current scratch records are tolerated only
inside that already authorized, still-bound closing plan.

`inspectRemoteCleanup` takes the task lock and returns `PLANNED` or `CLOSING` only
after validating current bindings/liveness and remaining inventories. `closingSealed`
distinguishes the durable post-closing seal; without it all original data must
remain intact. It reports
`accepted: false`, `historicalCompletion: false` and
`recovery: "EXPLICIT_CLEANUP_ONLY"`, not authorization to run automatically. With
no plan it returns `NO_PLAN`, current root-presence booleans and `INSPECT_ONLY`;
this is not a historical completion receipt or stopped-worker assertion. Corrupt
or unavailable evidence returns an error, never a guessed success.

A successful cleanup call returns the exact removed roots, handoff disposition/
summary, `localMirrorCleanup: false` and `archived: false`. A repeated call after
absence does not return success. There is intentionally no durable completion
archive outside scratch: the caller must retain the successful response/evidence
it needs before subsequent session loss. Disk allocation reclamation and actual
provider/publication outcomes are not established by deleting scratch.

## Verification and remaining gates

`test/{remote-cleanup,cleanup-tree}.test.mjs` exercise temporary real Git/files,
fsync/locks and a fake backend. They cover exact root/claim preservation, unrelated
service-state fixtures, local source/mirror preservation, foreign refs/worktrees,
wrong host/nonce/result/runtime, corrupt and incomplete records, scope liveness
against injected fixtures, missing roots/gate records in a closing subset,
pre-closing interruptions, post-closing changes, protected sessions, unsafe links/
hardlinks/names and conservative bounds. A 5,002-file original HEAD regression
verifies raw unchanged-main checks without doubling public transfer limits.
These are not power-cut certification or live service/sandbox/resource tests.

The separate first-revision cleanup API now accounts for exact original/current
claims, fences, receipts and scopes through sealed subset completion. Still required:
subsequent same-host revisions, check-bearing lifecycle/results and authenticated
bounded SSH/tool integration. Separate [controller remote cleanup](controller-remote-cleanup.md)
now persists one INITIAL/FIRST send/reply against independently retained results;
controller-side explicit subset continuation is not exposed. Still required:
separately approved remote v2 isolation/auth/check profiles, compatible source
publication/pins and bounded live verification. Neither cleanup API enables the
remote workflow or grants deployment, provider retries, merging or publication.
