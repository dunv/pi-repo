# First remote follow-up admission (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now supplies FIRST tool/transport/operator integration around this unchanged
internal admission contract. No source API alone installs/approves a runtime;
second revisions/chaining and checks remain unsupported.

**Source-only; NOT an available remote execution workflow.** This slice adds
one-shot admission and worker authorization for the FIRST candidate prepared by
[remote revision preparation](remote-revision.md). No tool/SSH operation, installed
runtime, Nix pin, authentication preparation or approval is changed. Initial result export still refuses revision-bearing tasks; a separate
[first-revision result API](remote-revision-result.md) now supports complete
first-attempt results and predecessor-aware local mirrors. Source-only
[protocol-3 inspection/log APIs](admission-log.md) now preserve revision admission
uncertainty and receipt-bound logs. The separate [first-revision cleanup API](remote-revision-cleanup.md)
now guards exact original/current claims, scopes and sealed subset removal.
Subsequent revisions and complete mutation/source/result/cleanup transport remain
unsupported. Do not opt in a live runtime until that full lifecycle and
its dedicated remote v2 operator evidence views are implemented and approved.

## Separate identity, no rewritten task

`remote-revision-admission.mjs` exports internal trusted-host APIs:

```text
admitRemoteRevision(runtimePath,
  {task, attempt, nonce, expectedHost, expectedPreparationNonce, expectedFingerprint},
  {backend, guard?})

inspectRemoteRevisionAdmission(runtimePath,
  {task, attempt, expectedHost, nonce?}, {backend})
```

The controller must persist this request BEFORE any future transport mutation.
`expectedPreparationNonce` is the candidate's preparation nonce;
`expectedFingerprint` is the exact result-envelope fingerprint it was prepared
against. The NEW `nonce` identifies one queue admission, not preparation or the
initial worker. Reusing the initial/preparation nonce refuses. All identifiers
are full UUIDs; host affinity remains independent of backend/model.

The initial `task.json`, brief, preparation/admission hashes and receipt remain
unchanged. Candidate `attempt.json` and brief remain unchanged too. There is no
mutable current-task pointer or synthetic replacement task manifest. For this
first-candidate-only contract, current worker authority is derived from exactly
one permanent candidate claim plus its separate admission claim/intent/receipt.
Supporting a chain later requires an explicit new contract, not selecting the
newest directory or rewriting the initial sealed task.

Runtime must have `remoteRevisionAdmissionProtocol: 1` from INITIAL source
preparation/admission, plus revision preparation, original remote preparation and
admission protocols, revisionProtocol=1, v2 containment/disposable protocols and
workerSlice. Adding the opt-in to a retained runtime changes its immutable seal
and cannot upgrade an old task. No installed runtime enables this flag.

Only initial fully prepared/admitted no-check source-review/implementation tasks
are supported. The original host/repository/worktree/output/environment/policy
stay frozen. The separately prepared native backend/model/effort and brief are
validated, never inferred from the initial task or replaced by a fallback route.

## Durable ordering and failure semantics

1. Take global admission lock THEN exclusive task lock. Validate actual host,
   original manifest and complete initial records, candidate/fences/payload,
   registered worktree, runtime bytes, policy/route and fresh exact source.
   Query current complete backend inventory and original scope liveness. Active,
   uncertain, inconsistent or unavailable evidence refuses.
2. Verify/create the existing shared two-slot group without reconfiguring it;
   recheck source/runtime/original liveness. Cancellation applies only before claim.
3. Exclusively fsync permanent
   `<state>/.locks/revision-admission-<attempt>.json`, binding task/attempt/new
   nonce/preparation-claim hash. THEN reserve the new nonce. A collision or failure
   burns this candidate's admission even before mutable intent exists. Never delete
   fences or use another nonce to try again.
4. Fsync separate `admission-intent.json` and `submission.json` in the candidate
   directory. Intent binds permanent claim, preparation completion, namespace,
   runtime, group and exact `[launcher, runtimePath, task, attempt]` argv. Release
   global lock; retain exclusive task lock across external queue operations.
5. Issue ONE stashed add. Verify nonce label/task reference/numeric ID/created time
   and STASHED phase. Fsync receipt before any enqueue.
6. Recheck original bindings, candidate, runtime/policy/worktree and source, plus
   original backend/scope liveness, excluding only the exact just-added stashed
   receipt row. Issue ONE enqueue. Confirm bound identity and supported phase,
   then fsync admission completion.

Once permanently claimed, any failure is ADMISSION_UNKNOWN. Reconnect using the
inspector, never by repeating add/enqueue. Duplicate/concurrent admission, new
nonces and scratch loss do not authorize a second workload. Backend replacement,
ABSENT/UNKNOWN/KILLED/LOCKED and lost replies never prove success, stopped
processes or retry authority. A completion marker describes admission only.
Filesystem fsync is exercised in fixtures, not power-loss certification.

## Worker authorization and conservative refusal

Both direct worker and scope entry points now pass the explicit attempt to the
shared admission guard. Remote revisions require a complete prepared candidate,
its permanent admission claim, independent nonce fence, matching intent/submission
and durable receipt, exact runtime/argv, unchanged original bindings, approved
candidate route/brief and fresh registered source. An enqueue can succeed before
controller death, so a completion marker is NOT required to start that exact
receipted worker. Existing per-attempt `started.json` remains the one-shot model
execution claim; containment and source-review integrity checks still run.

Initial and foreign-attempt entry points refuse even after admission. The explicit
first-revision worker guard also refuses either dedicated revision cleanup control
file, including a PLANNED transaction before closing=true. The original
nonce/model are never interpreted as the new worker. Ordinary collection/cleanup
still refuse ANY candidate claim, including corrupt/incomplete claims and
already-closing initial cleanup plans. No initial helper bypass is added.

The v2 operator must independently understand this authority and expose exact-task
original preparation + candidate/admission claim/fence/attempt evidence read-only.
The existing local operator/current-task representation is NOT compatible merely
because source tests pass. No broad lock/backend state view or local seal reuse
is authorized. Remote check-bearing tasks remain unsupported.

## Read-only inspection

The inspector can recover the admission nonce from the permanent claim even when
mutable task scratch is lost. Claim-only evidence reports CLAIM_RECORDED,
UNCERTAIN, ADMISSION_UNKNOWN and runtimeMatches=null; it does not invent an intent
or query a guessed job. Once an intent exists, validated initial/candidate records
and current backend identity are required. Stages are INTENT_RECORDED,
RECEIPT_RECORDED or ADMISSION_RECORDED. Admission confirmation is separate from
current phase; absence has no inferred exit. Missing/corrupt/contradictory records
refuse instead of authorizing repair. Receipt matching requires a currently present
backend row. runtimeMatches compares current runtime bytes/path, not readiness.
All responses say accepted=false and recovery=INSPECT_ONLY.

The older preparation inspector still describes historical preparation. Once an
admission claim or mutable admission/worker evidence exists, it returns
workerAdmitted=null rather than falsely saying no worker was admitted. Use the admission inspector for queue evidence. This does
not widen the read-only SSH payload limits or add result transport. The separate
protocol-3 inspection/log slice carries this exact inspector projection and
explicit receipted logs without installing an endpoint.

## Verification

`test/remote-revision-admission.test.mjs` uses real temporary Git/files/fsync/locks
and a fake backend. It covers independent identities/exact argv, unchanged initial
records, native candidate route, opt-in/seal checks, duplicate/concurrent calls,
cancellation, nonce collision, lost add/enqueue replies, source drift, altered
bindings, scratch loss, malformed/removed evidence, stale initial/foreign launch,
receipt replacement, late duplicate/non-stashed/foreign-reference rows and
ABSENT/UNKNOWN/KILLED evidence. A fake scope recorder verifies exact attempt/slice
argv, and direct execution without containment refuses. No real SSH, systemd,
model, check or production service is invoked. Full live workflow remains unfinished.
