# One-shot controller initial admission (internal)

**Source-only; NOT an installed SSH submission or remote execution feature.**
`dispatchControllerAdmission` extends the durable [controller intent](controller-intent.md)
with a separate INITIAL admission handoff. No transport adapter, endpoint, model
tool, pin, runtime approval, lease or service is installed. Actual host preparation/
admission APIs are exercised only with temporary roots and a fake queue in tests;
no live worker, daemon or provider is invoked.

## Explicit second operation, immutable original intent

```text
dispatchControllerAdmission({task, expectedHost, expectedFingerprint},
  {...controllerOptions, send})
```

expectedFingerprint is the independently retained LOCAL controller intent hash
returned by creation, not the source transport hash, core verification hash or
later result-envelope fingerprint. It is REQUIRED and must be a SHA256 string,
not an undefined own property or guessed latest value. The same stricter check
applies to preparation dispatch. No caller-supplied admission nonce, model, route,
brief, profile, source pathname, executable or override fingerprint is accepted.

Original intent.json, source.json, intent-complete.json, task claim and all
preparation records remain unchanged. The admission JOB nonce was preallocated
and reserved during creation, independently from source PREPARATION nonce; this
reservation alone was never admission authority. Selected host, controller host,
endpoint, root identity, local origin mapping, native plan and configuration stay
frozen. Normal local content edits do not replace the original source snapshot;
origin identity replacement blocks before dispatch.

Before admission can be claimed, the controller requires the complete validated
local source/intent/fences AND complete preparation send/reply/acknowledgement.
A lost preparation reply, valid reply without completion marker, missing source,
corrupt prefix or wrong context refuses. Read-only remote inspection cannot
fabricate the missing LOCAL prerequisite. There is no recovery mutation, implicit
step chaining, record repair, new nonce or endpoint/provider fallback.

## Clean initial fingerprint, authoritative host verification

The fixed canonical request is:

```text
{task, attempt: null, nonce: ORIGINAL_PREALLOCATED_ADMISSION_NONCE,
 expectedHost: FROZEN_EXECUTION_HOST, expectedFingerprint: CLEAN_CORE_HASH}
```

Only the known freshly imported CLEAN initial SHA-1 worktree is supported. Its
core snapshot hashes base, `rev-parse HEAD` (same base plus LF), empty diff and
zero untracked paths, so CLEAN_CORE_HASH = SHA256(base + base + LF). The base is
the independently derived, frozen deterministic prepared base and must match the
recorded preparation reply. This formula is NOT a generic verification hash for
arbitrary dirty/revised trees or proof of CURRENT source/idle/model readiness.

The execution host remains authoritative: `admitPreparedTask` must verify actual
worktree registration, immutable runtime/plan/brief, scope/backend idle state and
actual current snapshot before its own one-shot queue action. Source changed
since preparation refuses; the controller cannot overwrite source or learn a new
fingerprint from an error and retry.

Git diff/status alone can hide changed bytes behind skip-worktree or
assume-unchanged flags. Initial REMOTE-prepared admission now also uses existing
bounded `verifyCleanSourceHead` before claiming and again before enqueue. Initial
remote launch authorization repeats it before model execution. This verifies raw
file/index/HEAD trees and rejects hidden index flags, using the existing one-tree
source bounds rather than re-exporting HEAD+baseline twice. Bounds are not widened;
large/unsupported state still refuses. Ordinary non-remote local task behavior is
unchanged, and revision launch already uses bounded raw-source checks.

## Durable ordering, no duplicated add/enqueue

Use local global-admission lock THEN exclusive controller task lock. Only explicit
API wrappers choose prepare/admit, never a request-selected verb. After validating
complete preparation, source/origin/root/configuration and cancellation guard:

1. Derive the exact immutable admission bytes/hash/size from the frozen claim.
2. Exclusively fsync permanent
   `<controllerRoot>/.locks/controller-admit-<task>.json`. It binds job nonce,
   original intent/config/request hashes and preparationHash: SHA256 of the entire
   validated preparation fence/send/reply/complete prefix.
3. Exclusively fsync admit-send.json binding the fence and exact body hash/size.
   Release global lock; retain exclusive task lock across the single callback.
4. Invoke trusted `send` ONCE with `{operation: "admit", requestBytes, requestHash,
   transport}`. No actual SSH is called or configured by this module. The future
   approved authenticated fixed-command adapter must enforce protocol/host/request
   binding, bounds and exactly this operation, not prepare/revise/cleanup or a
   free-form shell. The read-only protocol 3 cannot execute it.
5. Require a request-bound initial admission response: exact task/null attempt/JOB
   nonce/host, admission=CONFIRMED, safe numeric ID, supported QUEUED/RUNNING/PAUSED/
   EXITED phase, optional exit code only for EXITED, accepted=false and
   reviewRequired=true. STASHED/UNKNOWN/KILLED/LOCKED/error/mismatched acceptance or
   identity cannot become an acknowledgement. Hash echo alone is not authentication.
6. Revalidate complete source/intent/claims/root/origin and the entire unchanged
   preparation prefix after callback. Re-read the new admission fence/send records
   and require no existing later-stage records. Fsync admit-reply.json then
   admit-complete.json.

Any post-claim failure is DISPATCH_UNKNOWN, even if a remote error seems to have
preceded add. Callback/SSH failure, invalid reply, local disk failure and post-send
metadata drift all retain the permanent admission claim. A subsequent call refuses
ALREADY_CLAIMED BEFORE attempting another callback. Missing job/records, UNKNOWN,
restored KILLED and lost replies never authorize repeating add/enqueue, changing
nonce/model/host, resetting a backend or paid retries. Preparation itself also
cannot be replayed after an admission claim exists.

The host independently retains its own original one-shot admission claim/intent/
receipt/completion. Tests cover a lost add reply (one stashed add, no enqueue) and
lost enqueue reply (one add, one enqueue, uncertain receipt state) through both
controller and actual model-free host APIs. Neither side repairs/replays the other.
A lost local acknowledgement after successful remote admission remains uncertain;
query the pinned host read-only, not by resubmitting this operation.

## Local reconnect projection, not worker authority

Controller inspection now includes separate preparationDispatch AND
admissionDispatch milestones, each NOT_CLAIMED, CLAIM_RECORDED, SEND_RECORDED,
REPLY_RECORDED or ACKNOWLEDGED. Admission send/reply/complete requires the exact
preparation prefix hash. Lost/corrupt prerequisite metadata is an error, never a
fabricated completion. With the entire bundle lost, both permanent claims can
still be inspected as CLAIM_RECORDED; no raw source, intent or receipt is recreated.

The successful return says operation=admit, dispatch=ACKNOWLEDGED,
remoteState=UNVERIFIED, reviewRequired=true and accepted=false. Inspection does not
return cached backend phase, numeric ID or exit as CURRENT worker state. QUEUED or
EXITED/zero in a historical acknowledgement proves neither present liveness,
provider outcome, passed checks, readiness, integration, publication nor cleanup
permission. No worker-admitted/completed boolean is invented.

Control records remain private bounded single-link data in the durable controller
root, outside all disposable roots. Three additional fixed files are owned by the
admission transaction; no retention/delete/archive API or arbitrary journal entry
is added. Existing unsafe-entry/alias/mount/bounds/ownership rules remain. Global
nonce/task/operation claims survive bundle loss. Fsync fixtures are not power-cut
or filesystem-rollback certification.

## Verification and next boundary

`test/controller-admission.test.mjs` plus shared controller fixtures cover unchanged
original source/intent/preparation bytes, send ordering, distinct nonces/body hashes,
prerequisite refusal, missing fingerprints, concurrent calls, cancellation, lost
replies/markers/bundles, corrupt/out-of-order state, wrong response phases/identity,
caller mutation and post-send drift. Actual model-free host preparation/admission
runs cover clean and inherited-dirty imports, actual core hash agreement, changed
source, skip-worktree/assume-unchanged masking before add/after add/before launch,
and duplicate/lost add/enqueue cases. No SSH, model, live backend or service runs.

Separate [INITIAL result retention/local review](controller-result.md) now records
one-shot collection, retained predecessor and inert review handoff without transport.
Separate [FIRST-revision controller intent/preparation](controller-revision.md)
now freezes one candidate against that independently retained initial result.
Separate [revision admission](controller-revision-admission.md) now sends only the
reserved revision JOB nonce after complete unchanged recorded preparation.
Separate [revision result/review](controller-revision-result.md) now retains the
independent predecessor/current envelope and explicitly materializes inert mirrors.
Separate [LOCAL mirror cleanup transactions](controller-mirror-cleanup.md) now
preserve retained data and current exact mirror guards. Separate [controller
REMOTE cleanup dispatch](controller-remote-cleanup.md) now records one INITIAL/FIRST
send/reply; lost replies remain inspect-only and subset continuation is not exposed.
Still required: separately versioned authenticated bounded mutation/source/result/
cleanup transport, subsequent same-host revisions/tool integration, dedicated
remote v2 evidence views/auth/check profiles, compatible source publication/pins,
activation/deployment and bounded live tests. These retain separate approvals;
controller acknowledgements do not make the end-to-end remote workflow ready.
