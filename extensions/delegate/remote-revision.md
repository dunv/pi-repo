# First remote follow-up preparation (internal, no submission)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now connects this internal FIRST lifecycle through authenticated tools/transport
and dedicated operator views. This API alone still submits nothing; broader
chaining, checks and live deployment remain outside this contract.

**This is NOT working same-host revision execution.** `remote-revision.mjs` adds
one fenced first-follow-up preparation and its evidence inspector. It never calls
a model, Pueue add/enqueue/group operations, SSH, systemd, authentication setup or
checks. There is no model-facing tool or installed endpoint. The original task
manifest/admission remain immutable; initial launch, handoff and cleanup paths
refuse once this new candidate has been claimed. A separate internal
[first-revision admission API](remote-revision-admission.md) now supports explicit
one-shot submission and exact-attempt worker authorization. Do not opt in a live
runtime until the complete lifecycle, remote cleanup and approved remote v2 views
exist. The separate [first-revision result API](remote-revision-result.md) now
supports complete first-attempt results and predecessor-aware local mirrors.

## Why a separate attempt contract

Initial preparation and admission seal the complete task plan. Rewriting
`task.json` with a new model/attempt/nonce would invalidate those seals or require
weakening them. This pilot instead retains the initial manifest, nonce, environment,
base/source provenance, repository identity, worktree and build-output location.
It records the candidate under `revisions/<attempt>` with explicit route/effort and
brief. The task's initial model/nonce do not become misleading proxies for a new
admitted worker: no such worker is admitted by this API.

Only the FIRST follow-up of a fully prepared/admitted initial v2 no-check remote
task is supported. There is at most one candidate claim, including failed or
incomplete preparation. No second revision, abandonment, retry, chain migration,
marker repair or incomplete-admission recovery is implemented. Preparation itself
still grants no worker admission authority. Multiple/unknown
claim entries are corruption/unsupported state, never a choice of a newest job.
A future compatible lifecycle must deliberately validate/consume retained bindings;
never delete fences to upgrade or use an ordinary local revision helper.

## Inputs and approvals

```text
prepareRemoteRevision(runtimePath,
  {task, attempt, nonce, expectedHost, expectedNonce, expectedFingerprint,
   plan: {backend, model, thinking, brief}},
  {observe, guard?})

inspectRemoteRevision(runtimePath, {task, expectedHost, attempt?, nonce?})
```

The controller preallocates/persists full UUID task/attempt/nonce and the intended
request before any future mutating transport call. `expectedNonce` is the INITIAL
admission nonce. `expectedFingerprint` is the exact current remote result-envelope
fingerprint (not the core verification hash or origin transport identity).
`nonce` here is a REVISION-PREPARATION nonce, distinct from the original job and
from any future revision admission nonce. Inspection can recover it from the claim.

The plan accepts only explicit native backend/model/effort and a bounded nonempty
brief; environment, check profile and checks are not request fields. The original
v2 environment/capabilities and exact policy remain frozen. Route/effort validation
uses the current original sealed runtime and exact backend policy, without
inference/auth connectivity, alias guessing or provider fallback. An explicitly
selected Claude route is metadata preparation only, not a Claude execution call.

Runtime must have `remoteRevisionPreparationProtocol: 1` from INITIAL source
preparation/admission, plus existing remote preparation/admission v1, v2 environment,
containment/disposable protocols and worker slice. Adding that flag to an old
runtime changes its sealed bytes and cannot upgrade an old task. No installed
runtime or Nix policy/pin is changed here. A flag, model catalogue entry or an old
local preparation seal is not remote isolation/auth/resource approval.

`observe` is the trusted host backend adapter, never request-selected code. It
must supply complete current task inventory and namespace. Host affinity,
registered repository/worktree, original preparation/admission completeness,
current backend identity, scope liveness and fresh stable source/result all must
match. Active/uncertain or unavailable observations block before claiming. Existing
cleanup plans or revision payload directories also block; preparation cannot race
a pre-closing cleanup by silently adopting its workspace.

## Durable ordering, no queue effects

1. Copy/validate the request, exact host/runtime/policy/route. Take global admission
   lock THEN exclusive task lock. Existing kernel lock semantics and initial two-
   slot group are unchanged; this API does not create/reconfigure a backend group.
2. Collect/recollect the stable initial result under the task lock and compare its
   full envelope fingerprint. Freeze separately its core verification fingerprint
   and current transport source fingerprint for future admission checks.
3. Create/validate a private task-scoped permanent claim directory under
   `<state>/.locks/revisions-<task>`. An empty pre-claim directory is not a request
   claim. Cancellation is honored only BEFORE a permanent claim.
4. Exclusively create/fsync `<attempt>.json` there, binding task, attempt,
   preparation nonce, previous initial nonce, host, initial task-plan hash, request
   hash and timestamp. This minimal permanent record has no source/report/brief,
   credential, session transcript or executable/argv payload.
5. Exclusively reserve/fsync a global zero-content
   `<state>/.locks/revision-attempt-<attempt>` fence and the ordinary nonce fence.
   Collisions can burn the new task's candidate without preparing any payload;
   presence of a fence does not attest its ownership. Never remove/reset them to
   reuse identities.
6. Create private `revisions/<attempt>`, persist/fsync the preparation intent
   BEFORE brief/attempt payloads, then release the global lock while retaining
   the exclusive task lock. Intent binds claim, immutable runtime, result/core/
   transport identities and exact candidate-plan/brief digests.
7. Write/fsync `brief.md` and `attempt.json` exclusively. Recheck original task,
   runtime, preparation/admission/worktree binding, current original backend/scope,
   payload bytes, fences and stable source. No source branch/index baseline,
   worktree or build output is recreated.
8. Exclusively fsync the complete marker, then return `revisionPreparation:
   PREPARED`, `admissionRequired: true`, `workerAdmitted: false`, `accepted: false`.
   The nonce is NOT a Pueue worker handle. No workload action follows.

After claiming, failures return `PREPARATION_UNKNOWN` and leave the claim, burned
identities and all existing payload/intent evidence. Disconnect/absence never grants
replay, a fresh candidate, local migration or record repair. Filesystem fsync
assumptions remain; these fixtures are not power-cut/storage certification.

## Existing-path guards and inspection

The permanent claim is discoverable independently from task annotations or mutable
attempt scratch. Any claim (even corrupt/incomplete) blocks initial worker/scope
launch, normal idle handoff/result collection and initial remote cleanup, including
an already-created cleanup plan. Local `prepareRevision` continues to refuse
remote-prepared/admission tasks. Losing scratch therefore cannot restore an old
initial launch path or authorize another candidate. Ordinary local tasks do not
need this remote control view; removed remote annotations still fail the original
permanent preparation/admission binding checks.

`inspectRemoteRevision` reads only bounded private records under the task lock.
Only ENOENT is absence; present null/false/arrays, mismatched claim/request/payload
hashes, unsafe directories/links or contradictory records refuse. It reports:

| Durable evidence | State | Meaning |
|---|---|---|
| Claim only, including failed global fences or lost scratch | CLAIM_RECORDED / UNCERTAIN | Recover identity, retain; never repeat preparation |
| Intent with partial payload and no complete marker | INTENT_RECORDED / UNCERTAIN | Retain/investigate; no marker repair |
| Bound complete marker, original task/admission and both fences | PREPARATION_RECORDED / PREPARED | Historical preparation only, not current source/readiness or worker admission |

`attemptReserved` / `nonceReserved` describe fence presence, not ownership or
permission. `runtimeMatches` is null before intent and otherwise compares actual
current runtime path/bytes. A complete historical preparation may report runtime
mismatch; that never authorizes launch. Responses say `workerAdmitted: false` only while there is no separate admission
claim or admission/worker evidence; once any exists, they say `workerAdmitted: null`. Use the separate
admission inspector for queue evidence. They always say `accepted: false`,
`recovery: INSPECT_ONLY`. No queue completion, exit code,
provider outcome, acceptance or cleanup permission is fabricated.

Brief bytes are bounded to 128,000 UTF-8 bytes and must remain private, single-link
regular data. No report is executed/evaluated. Original task records remain sealed
and byte-identical; a prepared candidate is not an implicit mutable task pointer.

## Remaining integration boundary

The separate internal admission API now uses its own fresh nonce and exact-attempt
worker authorization; the separate result API supports that complete first
revision. The source-only [protocol-3 inspection/log slice](admission-log.md)
now carries exact first-revision admission evidence and receipt-bound logs without
widening payload limits or installing an endpoint. Still required before use:
subsequent revision chaining and complete authenticated mutation/source/result/
cleanup transport. The separate [first-revision cleanup API](remote-revision-cleanup.md)
now validates complete original/current proof and both scopes through sealed
subset removal; old initial cleanup never adopts a candidate.
Those operations must preserve this host/workspace/output and independently check
current liveness/source; they cannot interpret an initial receipt as a new worker
or bypass pending claims through the initial cleanup API.

Approved remote v2 views must expose the exact task's required preparation and
revision claim/fence evidence read-only, never general host lock/backend state.
The existing local operator/seal does not provision or approve that new view.
Authenticated transport/controller intent persistence, compatible publication/pins,
remote auth/check preparation and bounded live tests remain separately gated. No
SSH protocol limit is implicitly widened and no remote choice is advertised.

## Verification

`test/remote-revision.test.mjs` uses real temporary Git/files/fsync/locks and a fake
read-only backend. It covers immutable initial state/output reuse, native exact
routes without model calls, fresh-result/runtime/policy gates, duplicate/concurrent
controllers, cancellation, global fence collisions, post-claim failures/source
drift, scratch loss, malformed evidence and all old launch/handoff/cleanup guards.
These are model-free source checks, not supported live revision execution.
