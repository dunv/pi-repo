# Controller FIRST-revision admission handoff (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now supplies authenticated FIRST dispatch around this unchanged one-shot handoff.
No acknowledgement repair, second candidate, provider fallback or deployment is
introduced by that adapter.

**Source-only; no installed transport, tool or remote worker execution feature.**
`dispatchControllerRevisionAdmission` extends the [FIRST-revision local intent and
preparation handoff](controller-revision.md) with ONE separately fenced admission
request. The existing [host revision admission API](remote-revision-admission.md)
remains authoritative for actual source/runtime/route/scope/queue checks and its
own permanent add/enqueue transaction. No SSH, model, daemon, profile/policy
approval, endpoint, source pin or service is installed by this controller slice.

## Explicit operation and independently frozen identities

```text
dispatchControllerRevisionAdmission(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint}, {...controllerOptions, send})
```

All three fingerprints are REQUIRED and distinct in meaning: ORIGINAL local
controller intent hash, retained INITIAL result-envelope hash and LOCAL revision
intent hash. Attempt must match the one permanent first candidate. The JOB nonce
comes ONLY from that candidate's previously reserved admissionNonce, independently
from PREPARATION nonce and original JOB nonce. No caller-supplied nonce, plan,
backend/model/effort, expected remote verification hash, host/runtime/source path,
check profile, command or fingerprint override is accepted. No new IDs are allocated.

Original task/source/intent/initial admission/result and candidate/revision-
preparation records are never rewritten. Main session/review/integration remain
local; execution-host affinity is frozen separately from explicit model route.
No silent fallback, migration, provider selection, credentials/SDK setup or retry.

## Complete preparation is a prerequisite, not a cached remote state

Require the unchanged complete original controller intent/source, initial
prepare/admit/collect prefix, independently validated exact retained initial
result, candidate intent and reservations, and COMPLETE local revision preparation
send/reply/acknowledgement records. A lost preparation reply or valid reply without
its completion marker refuses BEFORE claiming admission. Read-only host inspection
cannot manufacture a missing LOCAL acknowledgement. Reservation is not admission.

Original controller root/host/configuration, execution host and independent LOCAL
repository identity must still match. Normal origin content edits do not replace
the frozen predecessor; origin identity replacement blocks. No new source export
or guessed latest result/workspace is performed. Host preparation may have become
stale since acknowledgement: actual host admission MUST independently verify it.

## Durable ordering, one callback, no replay

Hold global-admission lock THEN exclusive controller task lock. Honor guard BEFORE
claiming the operation. Derive canonical immutable request bytes:

```text
{task, attempt, nonce: PREALLOCATED_REVISION_JOB_NONCE,
 expectedHost: ORIGINAL_EXECUTION_HOST,
 expectedPreparationNonce: REVISION_PREPARATION_NONCE,
 expectedFingerprint: RETAINED_INITIAL_RESULT_ENVELOPE_HASH}
```

1. Exclusively fsync permanent `.locks/controller-revision-admit-<task>.json`,
   binding original intent/configuration and SHA256 of the entire validated
   candidate/intent/preparation fence/send/reply/complete prefix.
2. Fsync revision-admit-send.json binding the admission fence and exact admission
   request hash/size. Release global lock, keeping the task lock across callback
   and acknowledgement bookkeeping.
3. Invoke the captured trusted callback ONCE with operation=revision-admit,
   immutable requestBytes/requestHash and frozen fixed transport metadata.
4. Require `{requestHash, result}` with exact task/attempt/JOB nonce/host,
   admission=CONFIRMED, numeric nonnegative safe ID and QUEUED/RUNNING/PAUSED/EXITED.
   Optional exit code is allowed ONLY for EXITED; accepted=false and
   reviewRequired=true are required. STASHED/UNKNOWN/KILLED/LOCKED/UNCERTAIN,
   wrong role nonce/attempt/host/hash or extra fields cannot acknowledge admission.
5. Revalidate unchanged original context/result/root/origin and entire candidate/
   preparation prefix plus new admission fence/send records. Fsync
   revision-admit-reply.json and revision-admit-complete.json LAST.

All control records remain private bounded 0600/single-link/no-follow files in the
same 0700 durable controller bundle. Existing 1 MiB control limit, root disjointness,
reservation, stable-read and fixed-host rules remain; payload limits are not widened.
No journal deletion/archive/retention API is introduced.

The callback is NOT authenticated transport. A separately implemented fixed-command
adapter must authenticate host/request/reply and dispatch exactly these literal
bytes/operation. Hash echo is not authentication. Read-only protocol 3 still cannot
perform this mutation. No source/result upload or tool integration is added here.

Any post-fence error is DISPATCH_UNKNOWN, including apparently pre-add host errors,
lost add/enqueue replies, local disk failure, wrong acknowledgements and changed
local metadata. The permanent fence blocks EVERY subsequent callback, even after
bundle/marker loss. Preparation also refuses while an admission fence exists,
even if its own preparation fence was lost; no reprepare shortcut repairs a
transaction. Missing/corrupt prerequisites are never recreated, and no new candidate,
nonce, backend reset, provider fallback or paid retry is authorized.

The host independently retains its own candidate/admission claim, intent, stashed
add receipt, enqueue and completion evidence. Controller claims/acknowledgements
do not replace or advance host records. A lost local acknowledgement after a
successful host action remains uncertain. Query the SAME pinned host read-only;
do not submit again or turn absence/UNKNOWN/KILLED into replay permission.

## Historical local inspection, not worker authority

inspectControllerIntent now includes firstRevision.admissionDispatch:
NOT_CLAIMED, CLAIM_RECORDED, SEND_RECORDED, REPLY_RECORDED or ACKNOWLEDGED. Retained
send/reply/complete records require the entire matching preparation prefix.
Contradictory/unsafe/corrupt records refuse rather than become absence. With whole
bundle loss, candidate and permanent preparation/admission fences can still yield
CLAIM_RECORDED without recreating source, intent, receipt or marker.

Successful return identifies exact attempt/JOB nonce and says dispatch=ACKNOWLEDGED,
remoteState=UNVERIFIED, accepted=false and reviewRequired=true. Neither it nor
inspection returns a cached queue phase/exit/current-worker boolean as CURRENT
remote state. A historical EXITED/zero reply is not model/provider success, passed
checks, local review acceptance, integration, publication or cleanup authority.
No remote/local cleanup is invoked or authorized by these records.

## Verification and next boundary

`test/controller-revision-admission.test.mjs` and shared controller revision fixtures
cover unchanged initial/candidate/preparation bytes, distinct job/request identities,
pre-fence ordering, incomplete/lost prerequisites, concurrency/cancellation, wrong
independent fingerprints, response schemas/phases/role nonces, captured inputs,
post-send metadata drift, lost replies/markers/bundles and no reprepare/re-admit.

Actual MODEL-FREE host prepare/admit/collect/revision-prepare/revision-admit chains
exercise original immutable task/workspace reuse, successful admission, lost add
(one extra STASHED add, NO extra enqueue), lost enqueue (one add/one enqueue),
changed source, skip-worktree masking before add and masking after add (receipt
retained, NO enqueue). No live queue daemon, worker, SSH endpoint, auth/provider,
systemd scope or check process runs; this is source regression evidence, not
current host readiness or power-loss/rollback certification.

Separate [controller revision result/predecessor-aware review](controller-revision-result.md)
now retains current evidence and materializes inert mirrors through separate fences.
Separate [LOCAL mirror cleanup transactions](controller-mirror-cleanup.md) now
reuse current exact content/inode/materialization guards without remote authority.
Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md) now
records independently bound INITIAL/FIRST one-shot send/reply evidence, without
exposing remote subset continuation. Next: supported subsequent same-host revisions,
authenticated bounded payload/cleanup transport/tool dispatch and dedicated remote v2
policy/evidence/auth/check preparation. Compatible source publication/pins/policy
approvals, activation/deployment and bounded live tests retain separate gates.
This does not make the end-to-end remote workflow ready.
