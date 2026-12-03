# First remote revision results (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now carries these FIRST results through fixed SSH/native tools while retaining
this independent predecessor binding. The source-only boundaries below describe
the internal API slice; they do not imply deployment or arbitrary chaining.

**Source-only; NOT an available remote execution workflow.** This slice adds
`exportRemoteRevisionResult` and version-2 result receiver/local-mirror support
for the FIRST completely prepared/admitted revision. No tool/SSH operation,
installed runtime, Nix pin, auth preparation, approval or service is changed.
Complete mutation/result transport and subsequent revision chaining remain
unsupported. A separate [first-revision remote cleanup API](remote-revision-cleanup.md)
now validates both attempts' complete bindings and current scopes through explicit
sealed cleanup; the old initial cleanup path stays blocked. Separate source-only [protocol-3 admission inspection/log
APIs](admission-log.md) now carry exact first-revision evidence and receipted logs,
without an installed endpoint or wider payload limits. Do not enable a remote choice or live runtime on this evidence.

## Host export and current-state gates

```text
exportRemoteRevisionResult(runtimePath,
  {task, attempt, expectedHost, expectedNonce}, {observe, guard?})
```

`expectedNonce` is the separately admitted revision JOB nonce, not the initial
worker or candidate preparation nonce. The trusted observer supplies the complete
current host backend inventory. Inputs are copied before awaits. The collector
holds the exclusive host task lock, then validates:

- actual host and exact original task/repository/worktree identity;
- immutable runtime bytes AND the parsed runtime used by the adapter;
- complete original source preparation/admission and their permanent fences;
- exact first candidate, its permanent claim/fences/payload/brief, native route,
  frozen no-check v2 environment and current policy;
- complete revision admission, permanent claim/new nonce, intent/submission/receipt,
  derived launcher argv and backend namespace;
- exactly the one supported revision directory, no extra attempts/check artifacts;
- both original and current backend labels/receipt IDs/creation times/references,
  terminal/absent state and current stopped-scope evidence for EACH started attempt.

Unknown task-related rows, duplicate labels, foreign receipts, active or uncertain
phases, missing containment for started work, populated/replaced scopes and
unavailable observations refuse. KILLED/ABSENT are not success or automatic retry
permission. Missing artifacts do not stand in for a provider result. External
foreground/build users must still be established idle by the caller; no process
is stopped and no unrelated host processes are scanned.

`loadRemoteRevisionAdmission` is a trusted host primitive shared with collection;
its caller MUST hold the exclusive task lock. It validates complete immutable
bindings, not source freshness or descendant liveness. Source is expected to have
changed during implementation. The collector independently recaptures source,
core verification fingerprint and selected attempt artifacts, repeats current
idle gates and revalidates the entire original/candidate/admission state. It
recaptures source/artifacts again after the last asynchronous observer call, so a
late observation cannot silently turn drift into a stable result claim. These
checks cover cooperating writers and ordinary concurrent drift, not a hostile
host owner/kernel or changes after lock release.

Only CURRENT attempt `report.md`, `result.json` and `claude-result.json` are exported.
Absent current artifacts remain null: never substitute the initial attempt's report.
Full bytes, no tails/truncation, keep the existing 1 MiB/artifact and 3 MiB total
bounds. Worker logs/sessions/control files are not implicitly result content.
Binary/new/deleted/mode/link source and current HEAD use the existing bounded raw
source snapshot. Intermediate ancestry is not a history-preserving merge.
All existing source/control-path refusals and 101 MiB result-envelope limit remain.

The initial exporter is unchanged in authority: it still refuses ANY revision
claim, even after a successful revision export or mutable scratch loss. No old
initial launch, collection or remote cleanup path is bypassed.

## Version 2 and independently retained predecessor

Initial result envelopes remain byte-compatible version 1. Version 2 uses the same
strict envelope fields, but a UUID attempt and extended binding:

```text
{task, attempt, nonce, host, sourceFingerprint, sourceHead, sourceTree, base,
 revision: {preparationNonce, previousNonce, previousFingerprint}}
```

Source provenance is STILL the original controller transport/baseline identity;
it is not relabelled as the prior worker's result or a local inode. The revision
metadata binds the original initial worker nonce, candidate preparation nonce and
exact INITIAL result-envelope fingerprint selected before revision preparation.
The current independent job nonce differs from both previous/preparation nonces.
Status binds the current attempt/job and includes an exit code only for observed
EXITED. accepted=false and reviewRequired=true remain mandatory.

The controller must retain, BEFORE any mutating preparation/admission transport:

1. exact original source snapshot and original local repository identity;
2. exact complete initial result envelope reviewed for this follow-up;
3. preallocated task/attempt/preparation identities, expected predecessor
   fingerprint/nonce and subsequent separate admission request/job nonce.

`validateRemoteResult`, `importRemoteResult` and `cleanupReviewMirror` now require
`options.previous` for version 2, alongside the independently retained extended
binding and original origin mapping. The previous envelope is NOT fetched from or
trusted merely because it appears in the current response. Recursive validation
is bounded to ONE initial predecessor: it must be version 1 with null attempt,
same original provenance/task/host, exact previous nonce and envelope fingerprint.
Another revision envelope, missing/malformed predecessor, changed original source,
foreign binding or resealed linkage mutation refuses. No chain recursion or
"newest" result selection exists. A version-1 envelope cannot be relabelled as a
revision, and version 1 refuses an unexpected predecessor option.

The new result envelope does not duplicate the previous envelope on the wire;
all source/artifact bounds apply independently to the retained predecessor and
current envelope. Integrity hashes are not authentication, readiness, acceptance,
provider-success or integration authority.

## Local mirror and separate cleanup

Original mapping/drift checks, private non-Git storage, no-follow/exclusive writes,
local materialization UUID and per-task mirror locks remain unchanged. Version-2
mirrors contain:

- `result.json`: complete current version-2 envelope;
- `origin.json`: original controller source snapshot (including inherited dirty
  baseline), preserving explicit later integration provenance;
- `previous.json`: canonical independently retained INITIAL result envelope;
- `baseline/`: previous result's final bytes, NOT the original pre-first-worker tree;
- `current/`: current revision final bytes; current `artifact-*` files when present;
- `review.json`: current attempt/job, previous fingerprint, origin drift and exact
  changes relative to the previous result, written LAST.

This prevents already reviewed initial-worker changes from masquerading as new
revision changes. `changesRelativeTo=previous-result` is explicit. Cumulative
integration against the original checkout remains a separate freshly reconciled
main-agent decision using origin/current data; it is never auto-applied. The
original checkout/index/objects/branch are not changed. Symlinks remain inert
regular target-byte files and executable modes metadata, not executable files.

The extra local storage is one independently bounded previous envelope; the two
materialized trees are previous/current, not three expanded trees. Change metadata
still projects two bounded trees. Original source bytes remain in origin.json.
An interrupted import keeps partial data without review.json; no overwrite/replay.

Local cleanup validates all current/origin/previous envelope bytes, exact
previous/current tree bytes, independently retained identities and review metadata.
Missing/changed caller predecessor or modified previous.json refuses. Explicit
closing-subset completion may tolerate already removed EXPECTED files, but still
requires the exact independently retained predecessor/current/origin bindings and
current remaining content. No repair, archive or automatic retry follows.

Local deletion always says remoteCleanup=false. The old initial remote cleanup
path remains protected by the candidate refusal, regardless of local mirror success
or deletion. The separate explicit first-revision cleanup API independently validates
current bindings/liveness and retained results; local import/deletion does not
authorize it or taskboard completion.

## Verification and next boundary

`test/remote-revision-result.test.mjs` uses real temporary Git/files/locks, a fake
queue and synthetic absent-scope records, never live workers or services. It covers
exact committed/dirty/binary/new/deleted/mode/link results, inherited changes,
current versus initial reports, missing artifacts, incomplete transactions,
wrong host/attempt/nonce/runtime/policy, all previous/current queue and containment
gates, late source/artifact/status drift, strict predecessor validation, local
origin drift, independently guarded mirror cleanup and interrupted closing subsets.
Existing initial result/local cleanup regressions must remain green.

The separate protocol-3 inspection/log slice now preserves first-revision
admission uncertainty and receipted logs; separate first-revision remote cleanup
now accounts for original/current attempts/claims/scopes. Still required: subsequent
same-host revisions, durable controller intent persistence and bounded authenticated
mutation/source/result/cleanup transfer/tools. Dedicated remote v2
operator evidence views/auth/check profiles, compatible publication/pins, activation
and bounded live tests remain separately approved steps. This internal source API
is not an SSH payload protocol or rollout approval.
