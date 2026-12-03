# First remote revision cleanup (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now exposes FIRST inspection/one-shot cleanup and independently guarded cleanup
of both local mirrors. The older read-only host protocol 3 remains unchanged.
Internal subset continuation is still not exposed by controller transport.

**Source-only; NOT an installed remote execution workflow.** The dedicated
`cleanupRemoteRevisionWorkspace` / `inspectRemoteRevisionCleanup` APIs now handle
one fully prepared/admitted INITIAL task plus its fully prepared/admitted FIRST
revision. No SSH/model tool, endpoint, source pin, runtime approval, authentication,
service, backend mutation or deployment is introduced. Protocol 3 remains six
read-only operations with unchanged payload limits; cleanup is not exposed there.

## Explicit ownership and identity

```text
cleanupRemoteRevisionWorkspace(runtimePath,
  {task, attempt, expectedHost, expectedNonce, expectedFingerprint,
   disposition, summary}, {observe, guard?, sessionFiles?})

inspectRemoteRevisionCleanup(runtimePath,
  {task, attempt, expectedHost, expectedNonce, expectedFingerprint}, {observe})
```

The attempt is the exact first candidate UUID, expectedNonce its independent JOB
nonce and expectedFingerprint the exact latest VERSION-2 result-envelope hash.
Neither the initial/preparation nonce, initial result hash, source/core fingerprint
nor a guessed newest directory can substitute. Caller must have reviewed/applied
or deliberately discarded that exact result, retained all needed current/previous/
origin/report/provider-outcome evidence outside disposable scratch and established
foreground/build users idle. No process or service is stopped to satisfy a gate.
Local mirror deletion is separate and never authorizes remote deletion.

Ownership remains ONLY three per-task roots:

- `<remoteSourceRoot>/<task>.worktrees`;
- `<remoteSourceRoot>/<task>`;
- `<state>/<task>`.

The runtime, source/state parents and original main/common-Git identities remain
frozen, canonical, private, disjoint and unchanged. Both attempts reuse ONE original
worktree/branch and build-output location; cleanup does not invent a task manifest
with a new nonce/model. The real initial manifest changes ONLY to closing=true
when fully gated. Initial source/admission and candidate/admission records remain
unchanged until actual removal. Existing original runtime protocols plus explicit
first-revision preparation/admission and revisionProtocol=1 are required; flags
are not remote isolation/auth/resource approval.

## Shared mechanics, separate authority

`remote-cleanup.mjs` shares the existing bounded no-follow inventory/removal engine
between the old initial API and new first-revision API. Authority never comes from
an automatic plan-version guess or fallback:

| API | Plan | Closing seal | Version |
|---|---|---|---|
| Initial | remote-cleanup.json | remote-cleanup-closing.json | 1 |
| FIRST revision | remote-revision-cleanup.json | remote-revision-cleanup-closing.json | 2 |

Old initial cleanup still refuses ANY revision claim, including an old already-
closing initial plan. A revision plan in an initial filename cannot be adopted;
an initial plan prevents normal revision preparation/admission/result loading.
Missing, corrupt or incompatible controls refuse without rename, repair or re-plan.

A PLANNED first-revision transaction can re-run its explicit result collector before
closing, just as the old initial transaction does. Public result collection is
still possible while the task is not closing; a plan is NOT source acceptance or
integration authority. Worker launch specifically refuses either new cleanup
control file, including before closing=true, so planning cannot silently authorize
a late attempt launch. Normal initial launch remains blocked by the candidate.

## Full initial gates under one exclusive task lock

1. Collect a stable current first-revision result through
   `collectRemoteRevisionResultLocked`, retaining the exclusive task lock for the
   entire transaction. This is a trusted internal primitive, not a model/transport
   API or admission shortcut. Compare the entire expected result envelope.
2. Revalidate complete original source preparation/admission, complete candidate
   preparation and complete separate revision admission, exact runtime/host,
   frozen no-check environment/native route/policy, both backend receipts and all
   actual current stopped-scope checks. Incomplete/ambiguous transactions remain
   inspect-only even with EXITED/KILLED/ABSENT rows.
3. Verify exactly TWO unlocked/non-prunable registered worktrees and TWO refs:
   original `source` at original HEAD, delegate branch at the current result HEAD.
   Verify the private main checkout's original raw HEAD/file/index trees. Extra
   worktree siblings, refs, changed main source or a same-content clone refuse.
4. Capture bounded exact inventories of all three owned roots; recollect current
   result and recheck registration/source/immutable records/inventories/liveness.
   Unknown attempts, task-related rows, profiles/checks or new candidate claims
   refuse rather than being silently omitted.

The inventory/deletion bounds are UNCHANGED: 100,000 combined entries, 256 MiB
expanded file/link bytes, 64 MiB transient plan, existing depth/path/ownership/
mode/inode/device rules. Only task.json and this mode's two control files are
separately handled. No bound increases, archive, broad cache cleanup or skipped
unknown data are added. Hardlinks, special files, foreign entries, payload mounts
and changed/replaced data refuse. Symlink entries are unlinked, never followed;
owner access can be restored only on held original readonly child directories,
never a shared dependency target. Protected host session paths/realpath aliases
inside any owned root block before and during removal.

## Version-2 plan and current continuation gates

The plan retains the ORIGINAL task, result fingerprint, runtime seal, parent/root
inventories and original preparation/admission/started/containment evidence. Its
additional `revision` proof contains:

- permanent candidate claim;
- validated preparation intent/complete/attempt-plan and brief HASH, not brief bytes;
- permanent admission claim plus intent/submission/receipt/complete records;
- this revision's started boolean and exact containment evidence when present.

Pure shared validators now validate these retained copies after task/repository
metadata disappears. All original/candidate/current hashes, route, host, nonces,
namespace and exact launcher argv must remain coherent and bound. A self-hash is
corruption detection, NOT authentication against a compromised host owner.
The plan contains no raw source/report/brief/credential bytes or disposition journal.

Every continuation/removal gate STILL reads actual current host/runtime/parent
identities, original preparation claim, exact permanent candidate and exact
permanent revision admission claim. It validates FOUR nonce fences (source
preparation, initial job, revision preparation, revision job) and the global
revision-attempt fence. Scratch loss cannot make a missing/changed fence or extra
candidate acceptable; no code recreates any claim/nonce/attempt marker.

Both original/current backend labels must match their retained receipt IDs,
creation times and task references, with no duplicates, unknown task-related
rows or active/uncertain phases. Both copied containment records independently
invoke actual current host boot/cgroup liveness queries, even after source/task
metadata is gone. A copied stopped flag, the other attempt's empty scope,
historical terminal state or SSH exit proves nothing. Started-without-containment
refuses. Backend unavailability and new/unknown work block without signalling,
add/enqueue, provider retry, refresh or backend maintenance.

## Durable closing and explicit interruption handling

Ordering is unchanged in substance, with separately bound revision controls:

1. Exclusively write/fsync the version-2 plan and parent directory.
2. After repeating full pre-closing gates, atomically persist/sync the ORIGINAL
   task with closing=true; keep its original nonce/model/plan bindings.
3. While ALL original roots/files still exist, exclusively fsync the closing seal
   binding task, FIRST attempt, current JOB nonce and exact plan hash.
4. Only then remove worktrees -> private main repo -> scratch contents -> task
   manifest -> closing seal -> plan -> empty scratch directory, syncing removals.

A planned transaction cannot accept changed source, a new result expectation or
semantically equivalent changed Git metadata by replacing its inventories. A
closing flag WITHOUT the durable seal requires every original byte/root intact;
missing manifest or partial roots do not authorize sealing. With a valid seal,
an EXPLICIT repeated call validates remaining data as subsets of the immutable
inventories, plus all original/revision copied bindings and current claims/fences/
backend/boot/scope gates. It never recreates task, Git, source, receipt or seal from
absence. New/replaced/changed files block rather than being erased as cleanup noise.

Inspection returns PLANNED/CLOSING only after those validations, with closingSealed,
accepted=false, historicalCompletion=false and recovery=EXPLICIT_CLEANUP_ONLY.
Without a plan it reports only NO_PLAN/current path presence/INSPECT_ONLY, using
retained claims to identify the requested task/attempt/job. Absence, last-unlink
ambiguity or lost reply is not historical completion or a licence to retry work.
No automatic continuation, abandon/reset, permanent disposal receipt, archive or
sweeper exists. Keep the successful response outside scratch if needed.

Permanent source/candidate/admission claims, attempt/nonce/task locks, backend
history/full logs, local source/mirrors and unrelated chat/Ollama/CI/auth/cache
state survive. A successful response names exact removed roots and attempt and
says localMirrorCleanup=false and archived=false; it establishes neither provider
success, accepted implementation, publication nor reclaimed physical disk space.

## Verification and remaining boundary

`test/remote-revision-cleanup.test.mjs` uses real temporary Git/files/fsync/locks,
a fake queue and synthetic absent-scope evidence, not live service deletion. It
covers exact root/claim/history/local mirror preservation, separate plan versions,
pre-closing repeat/launch refusal, incomplete records and wrong handles, immutable
planned inventories, sealed subsets after Git/task/attempt metadata loss, missing
seal/manifest/roots, every permanent fence, changed/extra claims, both receipt and
scope identities, unknown/active backend rows, corrupt re-sealed proof, runtime/
source/refs drift, sessions, unsafe links, readonly output and unchanged bounds.
All original initial cleanup/tree and first-revision regression suites must pass.
Fixtures are not power-cut, live sandbox/auth/resource or production certification.

The separate [local controller preparation-intent pilot](controller-intent.md)
now retains initial source/origin/host/nonces before separately fenced preparation
and initial admission callbacks. Separate [controller remote cleanup](controller-remote-cleanup.md)
now records one INITIAL/FIRST send/reply against complete retained result/review
proof, with no resend or controller subset-continuation API. Still required:
subsequent same-host revisions/chaining and bounded authenticated mutation/source/
result/cleanup transport and tools. Dedicated remote v2 evidence views/auth/check profiles, compatible source
publication/pins, activation/deployment and bounded live tests remain separately
approved gates. Internal cleanup does not make the end-to-end remote workflow ready.
