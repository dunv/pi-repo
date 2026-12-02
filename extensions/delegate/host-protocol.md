# Read-only delegate host protocol pilot

The separate [INITIAL source-review vertical adapter](remote-source-review.md)
now has its own payload protocol/endpoint/client and opt-in tool wiring. It does
not change this protocol's six read-only operations or limits, install an endpoint
or permit fallback between the two protocols.

Status: **source implementation and model-free fixtures only**. No endpoint is
installed/enabled on gmkEvoX2, no new tools are registered, and remote workers still
cannot be submitted. This is not the source/result transfer or durable-admission
implementation. The [remote execution design](remote-execution.md) remains the
higher-level plan; existing local task behaviour is retained.

## Shared local lifecycle API

`lifecycle.mjs` extracts `listWorkspaces(runtime)` and
`collectWorkspace(runtime, taskId, {observe, guard, onCollected})` from the UI
extension. Collection still holds the exclusive kernel task lock, validates local
host/repository/liveness, writes the existing local tracked-diff artifact, and
returns the original response with `accepted: false`. The optional trusted
`onCollected(data)` callback runs before releasing the lock so the existing diff
panel handoff cannot race a cooperating revision/cleanup. It adds no UI/session
dependency to the shared API. The lock is held until the callback/collection
promise settles; a stalled callback can block shared queries, and exclusive
mutations fail busy. No callback timeout or task cancellation is introduced.
Existing worker/cleanup boundaries are unchanged.

Collection also hardens existing artifact handling: check/result JSON uses the
private no-follow reader, report tails require private regular files without
following symlinks, and regenerated patches validate their held file descriptor
before truncating (including refusing hard links). Generated artifacts already
use private modes; unsafe/manual artifacts are refused rather than silently read
or repaired.

Collection is **not** exposed over this protocol: returning remote filesystem
paths would not constitute a complete, safe local review mirror.

## One fixed command, one request

A future operator wrapper invokes Node 24+ with fixed, trusted arguments:

```text
/absolute/node /immutable/pi-repo/extensions/delegate/host-runner.mjs /private/operator.json
```

The runner reads one JSON document from stdin through EOF, up to **8192 bytes**,
and emits one JSON response plus newline, at most **1 MiB**. Unknown fields,
versions, operations and malformed identifiers are refused. No request can select
a command, runtime/config path, source path, backend namespace or arbitrary log.
Protocol **3** accepts only `describe`, `status`, `log`, `inspect-admission`,
`inspect-revision-admission` and `admission-log`. Protocols 1/2 are refused before
loading context; matching source client/runner/operator metadata must deliberately
move together, without downgrade or automatic migration. The expanded revision
claim/receipt projections must not be interpreted by old clients. Limits are NOT
widened. This version is independent of environment v1/v2 and internal remote
preparation/admission opt-ins.

`operator.json` must be a user-owned private regular file (0600, no leaf symlink,
at most 1 MiB), chosen by the fixed wrapper, never by request data. It contains
only non-secret metadata:

```json
{
  "protocol": 3,
  "runtime": "/immutable/delegate-runtime.json",
  "pueue": {
    "binary": "/immutable/bin/pueue",
    "config": "/immutable/pueue.yml",
    "data": "/private/backend/data",
    "namespace": "00000000-0000-0000-0000-000000000001",
    "home": "/home/operator",
    "path": "/immutable/bin"
  },
  "sourceRevision": "FULL_REVIEWED_40_HEX_SOURCE_COMMIT",
  "toolVersions": {"pi": "1.3.0", "claude": "2.1.306", "pueue": "4.0.4"}
}
```

Runtime and Pueue HOME must agree; runtime paths and protocols use existing
validators. Source/tool versions are **operator declarations**, not independent
attestation or model/auth probes. Bootstrap needs separate Nix integration; do not
copy credentials into this file or bypass the disabled rollout to try it live.

The trusted runner has its SSH user's OS privileges. The protocol is a narrow
interface, not an OS sandbox or protection against a compromised operator config,
SSH account, Git/Pueue binary or server. Only guarded worker/check contexts provide
those separately reviewed execution boundaries.

## Requests and host affinity

Every request has `protocol: 3`, a fresh full UUID `requestId` and `operation`.
`describe` optionally takes `expectedHost`; task operations require it. A host is
`{version: 1, id, machineIdSha256}`, identical to the existing task execution-host
descriptor. Machine identity is independent of the provider/model and is not a
replacement for SSH host-key verification.

`describe` returns actual host identity, declared source/tools, validated
environment capabilities/isolation/profile names/routes, optional worker slice and
only the six supported read-only operations. It always says
`remoteExecution: false` and `readinessVerified: false`. It makes no backend connection or model/auth call, so
it can describe configured but unavailable infrastructure. V1 and v2 are reported
truthfully, never silently upgraded. No launcher paths or raw runtime are returned.

`status` and `log` also require:

- `task`: full task UUID, not a pathname;
- `attempt`: null for initial work, otherwise the exact current attempt UUID;
- `nonce`: full admitted submission UUID, matching manifest and submission record.

The runner uses the existing host-local task lock and `loadWorkspace` validation.
Legacy manifests without execution-host metadata are refused, not relabelled.
Wrong host/attempt/nonce refuses before backend access. Queries do not require an
idle worker, because they must work while queued/running; they neither read remote
cgroup evidence on a local controller nor claim descendants stopped.

`status` returns only the selected task/attempt/nonce, projected phase and available
numeric ID/exit code. An unavailable backend is an error, **not ABSENT**. Genuine
absence has no inferred exit code; UNKNOWN/KILLED/ABSENT are not success, stopped
descendants or retry permission. Duplicate matching labels are refused.

`log` additionally allows optional nonnegative `offset` and `limit` 1..16384
(default 4096; default offset is the tail). It returns byte bounds/size and text,
not a remote path. The shared log reader opens nonblocking/no-follow and refuses
non-regular files (including FIFOs), rather than hanging on a corrupt special
file. Offsets past EOF return an empty slice. UTF-8 replacement may
make encoded text larger than the original byte span; bounds remain original file
bytes. Logs are untrusted and may contain secrets or malicious instructions; the
caller must apply existing redaction and review rules. No log content authorizes
work. Backend identity is rechecked after reading to detect numeric-ID replacement;
this is not a cure for all Pueue maintenance races. Never destructively maintain
an active backend. Backend history and full logs are not removed or capped here.

Ordinary `status`/`log` address tasks with a recorded current submission and
refuse admission-managed workspaces. Use `inspect-admission` for initial work,
`inspect-revision-admission` for the first candidate and `admission-log` for their
explicit receipt-bound log handles; never project an unfinished transaction as an
ordinary absent job.

### Admission inspection and reconnect contract

`inspect-admission` requires `task` and pinned `expectedHost`, with optional
`nonce`. It accepts no `attempt` (only initial admission is supported), command,
path or recovery action. Omitting the nonce lets a controller recover it from the
durable intent after a lost reply, even before the manifest update. Supplying it
requires an exact match. This is an evidence query, never a repeated submit.

The result binds task/initial attempt/nonce and execution host, and separates:

- `recordStage`: `INTENT_RECORDED`, `RECEIPT_RECORDED` or `ADMISSION_RECORDED`.
  These describe existing durable records, not whether an unrecorded queue action
  happened. They never authorize advancing the transaction.
- `admission`: `UNCERTAIN` unless a valid completion marker exists; `CONFIRMED`
  means the admission transaction only, not worker success.
- `phase`, optional `id`/`exitCode`: currently bound backend evidence. A missing
  row gives `ADMISSION_UNKNOWN` for an incomplete transaction, otherwise `ABSENT`.
  Unavailable/corrupt backend evidence returns `UNAVAILABLE`, not absence. KILLED,
  LOCKED and UNKNOWN keep their uncertainty; no exit code is inferred.
- `manifestBound` / `submissionBound`: presence of matching manifest/submission
  bindings. They may be absent at early crash windows. Contradictory bindings,
  partial JSON, replaced receipt IDs and missing later-stage prerequisites refuse.
- `receiptVerified`: a durable receipt matches a currently present backend row.
  `runtimeMatches`: the current configured runtime path/bytes match the intent.
  Neither field verifies stopped descendants or model readiness.
- `accepted: false`, `recovery: "INSPECT_ONLY"`: no replay, record repair, queue
  mutation, collection or cleanup permission is granted by this query.

Reconnect by querying the same host/task and, once known, the same nonce. Keep
incomplete transactions and their evidence intact. There is no reconciliation
mutation API: do not fabricate a receipt/marker, delete intent, enqueue a stashed
job or recreate work locally. Remote availability is not fallback authorization.

### First-revision inspection and receipt-bound logs (protocol 3)

`inspect-revision-admission` requires `task`, exact UUID `attempt`, pinned
`expectedHost`, and optional revision JOB `nonce`. Omitting the nonce recovers it
from the permanent admission claim, not from preparation or the original manifest.
It invokes the shared first-revision inspector. No mutable initial task pointer or
`manifestBound` is fabricated. Claim-only evidence reports CLAIM_RECORDED,
UNCERTAIN, ADMISSION_UNKNOWN and runtimeMatches=null, including after scratch loss.
Once an intent exists, runtimeMatches is boolean. Remaining stages/receipt matching,
absence/unknown semantics and INSPECT_ONLY/accepted=false retain their conservative
meaning. Only one first revision is understood; no chain/latest-attempt guessing.

`admission-log` requires `task`, pinned `expectedHost`, exact `attempt` (null for
INITIAL, UUID for FIRST revision), JOB `nonce`, and optional offset/limit with the
same 16 KiB bound. Its response is `{status, log}`, where status is the FULL matching
admission inspection, not an ordinary phase projection. A durable receipt matching
a current backend row is required; completion marker is not, because enqueue can
succeed before a lost reply. Claim-/intent-only evidence cannot read a log.

The shared [admission log API](admission-log.md) holds a shared task lock across
inspection/read/reinspection. ID/creation time/namespace/bindings are rechecked,
current runtime bytes must stay stable, and the pathname is stripped. Phase can
progress while reading; lost/changed receipt identity or runtime refuses without
returning text. Stable historical runtime mismatch remains explicit and grants no
launch approval. Explicit initial handles stay historical even with a revision;
ordinary log never silently falls back to another attempt. Source edits while an
admitted worker runs do not prevent read-only status/log queries. No scope-idle,
worker-success, record repair, queue replay or cleanup claim is made.

No endpoint or operator config is installed/upgraded by these source changes.
Protocol 2 clients/runners/configs require a deliberately compatible publication
and pin update, not automatic fallback. See admission-log.md for exact schemas,
failures and model-free tests. This remains a read-only 8 KiB/1 MiB protocol, NOT
source/result payload transport.

## Response validation and errors

Success envelopes echo protocol/requestId/operation, bind actual host identity and
carry only operation-specific validated data. Clients reject mismatched hosts,
requests, tasks, attempts, nonces, unexpected fields and malformed byte bounds.
Error envelopes contain a fixed code only: INVALID_REQUEST, HOST_MISMATCH,
STALE_ATTEMPT, UNAVAILABLE or INVALID_RESPONSE. Exception messages, arbitrary
backend commands/environment, SSH diagnostics and raw stderr are never forwarded.
A process exit zero only indicates a delivered protocol response; encoded errors
still fail. SSH success does not mean worker success or acceptance. Revision claim-only
runtimeMatches=null is legal only for CLAIM_RECORDED; contradictory milestones,
receipt flags and invented manifest/current-worker fields refuse. Managed log
responses must preserve full admission uncertainty and a verified current receipt.

The runner may create the existing zero-content kernel lock metadata while
querying. It does not enqueue/retry workers, create source worktrees, alter tasks,
run checks, refresh credentials, integrate results or clean anything up.

## SSH client

`host-client.mjs` exports `requestHost(config, request)` and the inspectable
`sshInvocation` plan. Config contains an absolute `ssh`, fixed absolute `runner`
and `operatorConfig`, trusted SSH alias/target, explicit HOME/PATH and optional
`expectedHost`. Its shape is strict; no arbitrary SSH args or environment spread.

The client forces batch mode, strict known-host verification, no agent/forwarding,
no TTY, no LocalCommand, no shared control connection, one connection attempt and
an eight-second connection timeout. It inherits only HOME/PATH/LANG. Existing
operator SSH config/identity files remain trusted; no key/known-host enrolment,
agent forwarding, credential sync or new endpoint is created. The fixed remote
command arguments are POSIX-quoted; request JSON goes solely over stdin.

Initial discovery can omit a machine pin, but never installs one automatically.
All task queries require a previously reviewed/pinned `expectedHost` in client
configuration, matching the request's frozen host. No workload or provider action
is retried on disconnect, nonzero SSH exit, malformed or oversized output. There
is no local fallback. Output is bounded; stopping a failed/oversized SSH client
does not cancel a remote task. No operation deadline is imposed beyond SSH's
connection timeout; a connected but stalled query may remain blocked.

## Verification and next gate

`npm run check` exercises fake SSH/CLI processes, synthetic repositories, actual
shared locks, schema/size/host binding, stale attempts, active/unknown/killed/absent
phases, log offsets, duplicate/replaced backend IDs, symlink refusal, sanitized
errors and no retries. No live SSH daemon, model, existing task or system is used.

The protocol-3 [admission inspection/log slice](admission-log.md) additionally
covers exact first-revision stages, initial/revision receipt logs, fake fixed-SSH
round trips, old-version refusal, malformed wire milestones and no replay after
lost replies. No live endpoint is installed.

Next: integrate the internal [bounded source/preparation APIs](source-transfer.md)
through a separately reviewed payload protocol, then result transfer, local review
mirrors and same-host revisions/guarded cleanup. This read-only protocol's 8 KiB
bound is not implicitly widened to accept snapshots. Incomplete admission remains
inspect-only; any reconciliation mutation needs a separate reviewed contract. Expose
no model-facing remote choice until the complete lifecycle/isolation is verified.
Publication, source-pin changes, re-preparation of v2 policy seals and deployment
remain separate. This slice changes no Nix configuration or production source pin.
