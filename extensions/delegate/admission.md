# Internal one-shot admission pilot

**Source implementation only; not an available remote execution feature.** No
submit/recovery mutation is added to SSH, no host selector is exposed to models,
and no Nix source pin, policy approval or service is changed. The
[read-only host protocol](host-protocol.md) version 3 exposes `inspect-admission`
for retained initial evidence, exact first-revision inspection and explicit
[receipt-bound admission logs](admission-log.md); ordinary status/log still refuse
admission-managed tasks. No endpoint is installed and old protocol/config versions
refuse without fallback.
Do not enable a live runtime merely because the model-free tests pass.

## Scope and interfaces

`admission.mjs` exports:

- `admitPreparedTask(runtimePath, input, {backend, guard?})`
- `inspectAdmission(runtimePath, input, {backend})`

Both operate on an **already prepared, registered canonical worktree**. The
separate [source/preparation pilot](source-transfer.md) can produce one-shot remote
source workspaces; its preparation nonce is distinct from the admission nonce.
These admission functions cannot create/recreate a task, transfer source, migrate work, prepare dependencies,
refresh authentication, submit checks, start revisions or integrate results.
`backend` is the trusted operator's existing Pueue adapter, not request data.

Admission input is exactly `{task, attempt: null, nonce, expectedHost,
expectedFingerprint}`. IDs/nonces are full UUIDs; the host descriptor must match
the actual machine and task; fingerprint must match the clean frozen baseline.
No caller-selected command, cwd, flags, profile, model or brief is accepted here.
The original task retains its exact backend/model/effort and frozen environment.

Only INITIAL v2 `source-review` / `implementation` tasks without checks/profile
are supported. Runtime must explicitly opt in with `remoteAdmissionProtocol: 1`,
provide a `workerSlice`, and retain the existing disposable/containment protocols.
No deployed runtime enables this flag. Slice presence here is operator metadata,
not verification that the actual systemd resource limits are configured. V1,
missing/changed policy, stale source, unsupported routes and legacy work refuse.
Admission-managed tasks are marked `remoteAdmission: 1`; the local revision helper
refuses them before creating follow-up state. The separate internal [first-revision admission API](remote-revision-admission.md)
binds a prepared candidate without handing it to local session-based submission;
separate first-revision result/cleanup APIs now retain original bindings and
current-scope guards. Subsequent chaining, complete transport and approved remote
operator integration remain gates.

Inspection input is `{task, expectedHost, nonce?}`. It uses a shared task lock and
can recover the nonce from the intent even if a crash preceded the task-manifest
update. It never writes a receipt, repairs metadata or repeats a queue action.
The SSH `inspect-admission` operation calls this same API using the fixed trusted
runtime/backend, with a strictly validated, path-free evidence projection.

## Dedicated queue and lock order

`Backend.delegateGroup` verifies/creates `pi-delegates-<namespace>` at exactly
**two slots**, shared across initiating sessions. Existing Running or Paused groups
are retained; incompatible groups fail, never reconfigure. Session groups retain
their separate three-slot policy. A successful group setup is not admission.

Admission first acquires the host-global `.locks/.admission` kernel lock, then
its task's exclusive lock. Both fail promptly if busy; no polling loop follows.
The global lock serializes group setup and durable nonce/intent bindings. It is
released before external add/enqueue calls, while the task lock remains held.
Thus different tasks can proceed concurrently without sharing one task's mutable
metadata. No path acquires global admission while already holding a task lock.
Existing worker/task lock filenames and semantics are unchanged.

A zero-content `.locks/nonce-<UUID>` file is exclusively created and fsynced before
intent. These **minimal permanent nonce fences** survive task cleanup, just like
external task-lock metadata. They contain no source, task report, credentials or
recovery instructions; they are not archives. They prevent the same nonce from
being used for a different task even after backend cleanup or an ambiguous add.
There is no automatic pruning/reset. A failed pre-admission write may burn a nonce
without admitting work; do not delete fences to make a request succeed.

The at-most-once guarantee concerns a retained registered task/attempt and its
nonce. This API cannot recreate deleted task identities. A future source-import
API still needs its own replay/identity fencing; random IDs alone are not a full
source-import protocol. A state rollback, lost filesystem or backend replacement
requires operator investigation, not automatic re-admission.

## Durable ordering

1. Validate host/task/namespace, route/policy, initial idle state, source and runtime;
   check Pueue 4.0.4 and the shared group without changing existing group settings.
2. Recheck source/runtime bytes and caller guard. Cancellation is honored only
   before claiming. No request abort signal is passed to an admitted worker.
3. Exclusively reserve the nonce, then create `admission-intent.json`. Both use
   file and parent-directory fsync. Intent binds host, task, attempt, nonce,
   namespace, group, source fingerprint, exact runtime path/byte hash, task-plan
   and private-brief hashes, and derived `[launcher, runtimePath, taskUUID]` argv.
4. Atomically persist `task.json` with nonce/annotation and fsync its file, task
   directory and state parent. Durably create `submission.json` with that nonce.
5. Release the global lock. Issue `backend.add(... --stashed ...)` **once** while
   retaining the task lock. Never infer admission from a returned numeric ID alone.
6. Verify exactly one matching nonce label, task UUID reference, numeric ID and
   STASHED phase; fsync `admission-receipt.json` binding intent hash/ID/created time.
7. Recheck runtime/source. Issue `enqueue` **once**, query identity/phase again,
   then fsync `admission-complete.json` binding the receipt hash.
8. Release the task lock. Return compact current queue evidence with
   `admission: CONFIRMED`, `accepted: false` and review still required.

Post-enqueue LOCKED deliberately remains uncertain. In audited Pueue 4.0.4,
LOCKED is used while editing a queued/stashed task; edited properties can include
command, path and label, and restoration can turn it back into STASHED. It is not
sufficient confirmation of the frozen queue action. Do not broaden accepted phases
or automatically unlock/re-enqueue to avoid the conservative failure.

"Complete" means **the admission transaction**, not worker completion. Files use
exclusive creation; the API never removes/replaces a claim or invents another
nonce for an existing attempt. Writes use held directory descriptors and private
files; partial/unsafe records block rather than being silently repaired. Fixed
errors suppress arbitrary backend diagnostics. `guard` is not called after intent
because a disconnected/canceled caller must not interrupt durable bookkeeping of
an already admitted transaction.

Durability relies on a filesystem/device honoring fsync. Tests exercise real file
sync and ordering against a fake backend, not power-cut/storage certification.

## Worker binding

The scope adapter and direct worker entry point check admission records before
model startup. Runtime bytes/path, launcher argv, task plan, private brief, nonce
reservation and durable receipt must still match. Registered worktree/common-Git
identity is checked too; an identical-source clone is not the registered workspace. A changed model, route, policy, executable or resource
slice cannot silently replace the admitted plan. Runtime/configuration remains
trusted operator input; hashing it is not a sandbox for malicious operator code.
Existing `started.json` still provides the worker's one-shot execution claim.

A receipt is necessary before enqueue, but the completion marker is not necessary
for a worker to start: the controller may die after a successful enqueue. Such
work can continue remotely; inspection/cleanup still retain conservative admission
uncertainty until a separate supported reconciliation is designed. No automatic
paid/provider or workload retry occurs. Initial remote-prepared admission now also
uses bounded raw clean-source/index/HEAD verification before claiming and before
enqueue; initial launch repeats it. Git diff/status can hide bytes behind
skip-worktree/assume-unchanged flags, so matching the core fingerprint alone is
not sufficient. Existing one-tree source bounds remain unchanged.

## Crash/uncertainty matrix

| Interruption | Possible current queue state | Supported action now |
|---|---|---|
| Before intent, including a reserved nonce only | No add issued by this call | Inspect/fix prerequisites; never reset a reserved nonce |
| Intent before manifest/submission update | ABSENT | Inspector reads intent nonce; report ADMISSION_UNKNOWN, retain evidence |
| Add sent, reply lost or receipt not durable | STASHED or uncertain | Inspect by nonce/task; no second add and no enqueue |
| Receipt durable, enqueue not confirmed | STASHED / QUEUED / RUNNING / unknown | Inspect; never repeat enqueue based on absence or a failed reply |
| Enqueue succeeded, completion marker missing | Worker may run/finish | Inspector remains UNCERTAIN; worker receipt/runtime checks still apply |
| Completion marker durable | Current queued/running/terminal/absent evidence | Ordinary worker/review/idle rules still apply |
| Corrupt/partial record or mismatched backend ID | Unverified | Fail closed and retain files/logs |

There is deliberately **no mutation/recovery API for incomplete transactions** in
this pilot. Operator inspection must preserve their source, records and backend
logs; a stashed job is not something this API automatically kills/removes. Do not
remove an intent, fabricate a completion marker, edit a nonce, reset the backend
or re-enqueue to unstick it. Any recovery beyond inspection needs a separately
reviewed, explicitly authorized operation. This limitation is a gate before a
live submit endpoint, not a claim of operational readiness.

`inspectAdmission` distinguishes CONFIRMED/UNCERTAIN admission from the current
queue phase. `recordStage` reports INTENT_RECORDED, RECEIPT_RECORDED or
ADMISSION_RECORDED, not a claim that a subsequent action did or did not happen.
`manifestBound` / `submissionBound` report the matching early-stage bindings;
receipt/complete records require both. Altered manifest nonces, removed annotations,
wrong/missing later-stage submissions and contradictory records fail closed in the
shared record validator used by inspection, launch and idle/cleanup checks. Only
ENOENT means absent: present JSON null, false, arrays or other non-object values
are corrupt records, never an unclaimed transaction.

`receiptVerified` requires the receipt to match a currently present backend row;
`runtimeMatches` compares the exact current runtime path/bytes. An absent row with
incomplete intent is ADMISSION_UNKNOWN, never an inferred exit. Backend failure
returns an error, not absence. Results always say `accepted: false` and
`recovery: "INSPECT_ONLY"`. They do not establish stopped descendants, provider
outcome, publication success, acceptance or retry/cleanup permission. Reconnect
using the original host/task and recovered nonce, without any mutation replay.

## Review/cleanup protection

`assertWorkspaceIdle` rejects incomplete admission transactions even if the backend
is ABSENT, KILLED or EXITED. A fully recorded transaction still needs the existing
complete current backend query, all attempt-scope checks and exclusive task lock.
A completion marker alone permits neither collection nor deletion.

After cleanup has already passed its full gates and marked the task
closing (existing cleanup protocol), an explicitly requested finish can tolerate
partial record removal; current backend/scope checks still apply. Closing tasks
cannot start workers. Generated task records disappear with normal disposable
cleanup; zero-content nonce/task lock files and Pueue-owned history remain.
No archive, sweeper, SDK/cache deletion or custody/adoption protocol is added.

## Verification and remaining gates

`test/admission.test.mjs` uses real Git, kernel locks, directory/file sync and
private scratch with fake Pueue commands. It covers ordered single add/enqueue,
lost replies, early controller death, concurrent same/distinct tasks, cross-process
locks, duplicate nonce fences, paused/incompatible groups, runtime/plan drift,
missing bindings, and normal/interrupted cleanup. No real daemon, worker, model,
SSH request or system activation is used.

The separate [controller initial-admission API](controller-admission.md) now
requires a complete local preparation acknowledgement and distinct permanent send
fence; model-free tests cross controller/host lost-add/enqueue and raw-source guards.
No real transport is installed. Before deployment: integrate bounded authenticated
mutation/source/result/cleanup transport and remaining controller/revision lifecycle,
remote v2 provisioning, and actual
scope/resource/auth smoke verification. Incomplete transactions remain inspect-only;
any recovery mutation still requires its own reviewed/authorized contract. This
internal API does not close those gates or authorize publication/pinning/activation.
