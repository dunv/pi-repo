# Controller FIRST-revision intent and preparation handoff (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now connects these existing callbacks to authenticated fixed SSH and native
FIRST tools. It preserves their one-candidate/no-replay contract, not arbitrary
chaining. The internal APIs alone still install/approve no runtime.

**Source-only; no installed transport, delegate tool, revision worker or endpoint.**
`controller-intent.mjs` now persists ONE first-revision candidate and a separately
fenced preparation handoff to the existing [host preparation API](remote-revision.md).
It requires the independent [retained INITIAL result](controller-result.md), not a
remote reply's suggested identity or a newly sampled local checkout. Original
source/intent/preparation/admission/result records remain unchanged.

## Explicit controller APIs

```text
createControllerRevisionIntent(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, preparationNonce, admissionNonce,
   plan: {backend, model, thinking, brief}}, controllerOptions)

dispatchControllerRevisionPreparation(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint}, {...controllerOptions, send})
```

The three hashes have distinct roles:

- expectedFingerprint: ORIGINAL local controller intent hash;
- expectedResultFingerprint: retained INITIAL remote result-envelope hash;
- expectedRevisionFingerprint: new LOCAL revision intent hash returned by creation.

None may be missing, guessed from a callback, substituted for the host's core
verification fingerprint, or automatically learned from an error and retried.
Caller preallocates an attempt UUID, PREPARATION nonce and independent future JOB
nonce. They must be distinct from each other AND original task/preparation/JOB
IDs. No IDs are generated/replaced by these APIs. Only a native no-check INITIAL
source-review/implementation task with complete original preparation/admission and
complete retained initial collection can enter. Creating a local mirror is not
required; the caller can read/review the full retained envelope independently.

The exact explicit revision plan is validated and frozen. It cannot change the
original environment/check profile, execution host, workspace, source, controller
configuration or remote immutable runtime. An explicitly supplied supported
backend/model/effort can differ from the original; no implicit selection/provider
fallback or model invocation is performed. Remote runtime route/policy/readiness
remain the host's authority. Invalid/widened plans refuse, not omit fields.

## Controller contention before claiming

FIRST creation, preparation dispatch and admission dispatch use a dedicated
controller-only waiting lock helper. They acquire the existing global admission
gate THEN the exclusive controller task lock, waiting for competing controller
stages/readers instead of burning the one candidate on ordinary contention. Both
held lock pathname/FD identities are revalidated after waiting, including the
admission gate while waiting for the task lock. Complete context, predecessor,
origin/root identity and the pre-claim guard are then checked afresh. Cancellation
is honored before claiming after acquisition; it does not interrupt a kernel wait
or an already fenced send.

Each stage acquires its own locks; this is not a new whole-workflow transaction.
The admission gate is released at the existing durable point before transport,
while the task lock remains held through that stage's acknowledgement. A contender
waiting on the task can temporarily hold the admission gate, so unrelated
controller admissions may be delayed or refuse under their existing policies.
Trusted callbacks must not re-enter controller mutations for the same task or
acquire the local admission gate while retaining that task lock. Waiting has no
fairness/deadline guarantee; it is not remote recovery, replay, or readiness proof.

Executor/check/cleanup and other controller lock policies are unchanged. Existing
candidates and operation fences are re-read after acquisition: a concurrent loser
still refuses ALREADY_CLAIMED without replacing IDs or sending again. Historical
incomplete or lost-reply candidates remain inspect-only; this does not repair them.

## Durable candidate ordering

Use the existing private durable controllerRoot OUTSIDE Git/disposable/mirror
roots, original controller host/root/configuration/execution-host bindings, and
global-admission THEN exclusive task lock. Validate the entire original intent,
source, preparation/admission and collection prefix, the expected result hash and
unchanged original LOCAL repository identity. Normal local content edits do not
replace the frozen original or retained predecessor. Origin identity replacement,
missing/corrupt result data or missing completion markers block.

After pre-claim guard:

1. Derive canonical revision preparation bytes from the frozen predecessor and
   explicit new plan. Compute a revision intent fingerprint. Request <=1 MiB;
   all controller control records keep the existing 1 MiB private-data bound.
2. Exclusively fsync permanent `.locks/controller-revision-<task>.json`, binding
   candidate role IDs, original intent/configuration, exact collection commitment,
   previous JOB nonce/result fingerprint, revision fingerprint and request hash/size.
   This ONE candidate remains consumed even if subsequent fences/writes fail.
3. Permanently reserve revision-attempt-<attempt>, then both nonce fences. Their
   existence is not worker/admission authority; any collision burns this candidate.
4. Exclusively fsync revision-intent.json in the existing task bundle. It freezes
   execution host, exact plan and expected predecessor, not remote paths or a
   new source snapshot. Release global lock, keeping the task lock.
5. Revalidate unchanged original context/root/origin and exact candidate/intent,
   all three reservations, then fsync revision-intent-complete.json LAST.

The collection commitment includes exact validated retained result fingerprint
and reply byte hash/size. Full envelope bytes are revalidated on reads; hashes
are not a replacement for reading the result. No second large predecessor copy
is stored inside revision-intent.json. The original controller snapshot/result
remain the independent provenance. Local mirrors are disposable and never the
only location of predecessor evidence.

Success returns localIntent=READY, revisionFingerprint, both preparation/JOB IDs,
attempt and previousFingerprint, but always remoteState=UNVERIFIED/accepted=false.
READY describes LOCAL persistence only. Failures after permanent candidate claim
are LOCAL_REVISION_UNKNOWN, never permission to recreate the candidate, replace
its IDs/plan, delete claims or reconstruct missing markers. At most ONE first
candidate (including failed/incomplete candidates) is supported; no chain/latest
selection, abandon/reset, migration, automatic revision or second candidate.

## One-shot preparation dispatch

Require complete candidate and unchanged initial predecessor/context, matching
attempt and all expected fingerprints. Current local content drift is allowed
because the retained remote predecessor, not current local files, is the revision
baseline. Identity replacement refuses. Honor guard BEFORE the send fence.

1. Exclusively fsync permanent `.locks/controller-revision-prepare-<task>.json`,
   binding original intent/configuration and the entire candidate/intent/complete
   prefix. Candidate creation itself was not remote preparation or send authority.
2. Fsync revision-prepare-send.json with fence/request hash/size; release global
   lock but retain the exclusive task lock across the callback and bookkeeping.
3. Invoke the captured trusted callback ONCE:
   `{operation: "revision-prepare", requestBytes, requestHash, transport}`.
   The canonical request is exactly:
   `{task, attempt, nonce: PREPARATION_NONCE, expectedHost: ORIGINAL_HOST,
     expectedNonce: ORIGINAL_JOB_NONCE, expectedFingerprint: INITIAL_RESULT_HASH,
     plan: FROZEN_REVISION_PLAN}`.
   No new source, remote path, environment/runtime override, executable, new JOB
   nonce, queue mutation or free-form shell is sent.
4. Require `{requestHash, result}` with matching task/attempt/PREPARATION nonce/
   previous JOB nonce/host, revisionPreparation=PREPARED, accepted=false,
   admissionRequired=true, workerAdmitted=false. Wrong/extra fields refuse.
5. Revalidate the unchanged original intent/source/result/context/root/origin,
   candidate, reservations and send prefix after callback. Fsync
   revision-prepare-reply.json and revision-prepare-complete.json LAST.

The trusted callback is NOT authenticated transport. A separately implemented
fixed-command adapter must authenticate host/request/reply, preserve these literal
bytes/bounds, and dispatch exactly this operation. Hash echo is not authentication.
Read-only protocol 3 still cannot execute preparation or carry source/results.
No adapter/operator root/approval, provider/auth call, service, pin or endpoint is
installed by this slice.

Any post-fence failure is DISPATCH_UNKNOWN, including a host rejection that seems
to have happened before preparation, a lost successful reply, local disk failure
or changed local metadata. Every later dispatch refuses ALREADY_CLAIMED even
with corrupt/missing markers or whole bundle loss. Query retained remote state
read-only on the SAME pinned host; do not resend/repair/choose a new candidate.
The host independently checks actual current initial source/result, original
runtime/policy/idle scopes and its own permanent candidate/fences; a controller
acknowledgement never bypasses those host checks.

## Inspection and incomplete transactions

inspectControllerIntent adds firstRevision=null only when the permanent candidate
AND all revision records/send fence are absent. Otherwise it reports safe retained
attempt/preparationNonce/admissionNonce/revision fingerprint, localIntent READY or
INCOMPLETE, and preparationDispatch NOT_CLAIMED, CLAIM_RECORDED, SEND_RECORDED,
REPLY_RECORDED or ACKNOWLEDGED. Candidate-only and send-fence-only evidence survive
whole bundle loss. Contradictory/unsafe/corrupt retained data refuses; it is not
interpreted as absence or repaired. Missing candidate payload/complete markers
cannot authorize dispatch. Complete records require matching reservation fences.

All inspection/acknowledgement remains historical LOCAL evidence:
remoteState=UNVERIFIED, accepted=false and recovery=INSPECT_ONLY. No cached remote
phase/exit, current-worker boolean or model/provider readiness is invented. The
controller does not project the host reply's workerAdmitted=false as a current
assertion. The JOB nonce is only reserved and NOT sent/admitted by preparation. A separate
[revision admission handoff](controller-revision-admission.md) now sends it only
after complete recorded preparation, with its OWN permanent fence. Separate
[current result retention/predecessor-aware review](controller-revision-result.md)
now has independently guarded collection and inert materialization. Local/remote
cleanup and journal retention/deletion APIs are not added by this preparation slice.

## Verification and next boundary

`test/controller-revision.test.mjs` uses real temporary Git/locks/fsync/journals,
fake trusted callbacks, and actual model-free host prepare/admit/collect/revision-
prepare helpers. Cases cover independent predecessor/host/role bindings, unchanged
initial records, explicit route preservation, incomplete prerequisites, plan/hash/
identity rejection, concurrency, reservations/collisions, cancellation, lost replies/
markers/bundles, corrupt/out-of-order state, metadata drift and same-host/workspace
reuse without an extra add/enqueue. `test/controller-revision-locks.test.mjs`
adds deterministic real-lock contention, cancellation/stale predecessor after wait,
replaced task/gate inodes (including gate replacement during the task wait), early
admission release/task exclusion and single-callback/no-replay cases. The native
fake-SSH FIRST fixture holds a controller reader after candidate creation and
requires the SAME candidate to complete preparation/admission once the reader
releases, alongside the unchanged exactly-one concurrent follow-up assertion.
Actual host cases include successful preparation,
lost reply AFTER successful host preparation and source drift AFTER initial result
retention. No live worker, SSH endpoint, model, queue daemon or systemd/check runs.
Fixtures are not filesystem rollback/power-loss certification.

The separate controller revision ADMISSION handoff now uses the preallocated JOB
nonce and complete unchanged preparation prefix through its own permanent fence;
see controller-revision-admission.md. Separate revision result/review now retains
current evidence and the independent initial predecessor; see controller-revision-result.md.
Separate LOCAL mirror cleanup now uses exact current guards and explicit identical
closing-subset completion; see controller-mirror-cleanup.md. Separate [controller
REMOTE cleanup dispatch](controller-remote-cleanup.md) now records one INITIAL/FIRST
send/reply without exposing remote subset continuation. Supported subsequent
revision chaining/checks, authenticated bounded transport/tool dispatch and dedicated remote v2 evidence/
auth/check preparation remain missing. Publication/pins/approval preparation,
activation/deployment and bounded live tests retain separate authorization gates.
This does not make the end-to-end remote workflow ready.
