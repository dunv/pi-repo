# Remote delegate execution: staged design

The next source slice adds [INITIAL no-check writable execution](remote-initial-execution.md)
behind a distinct payload protocol 2 and explicit runtime/policy approval. The
protocol-1 source-review boundary below is unchanged. A separately approved
[payload protocol 3](remote-first-execution.md) now connects ONE FIRST no-check
follow-up through tools/transport/operator/result/two-sided cleanup. It cannot
upgrade retained tasks. Arbitrary chaining remains unsupported. The distinct
[native payload-4 checked candidate](remote-checked-execution.md) connects checked
INITIAL/ONE FIRST through bounded transport, durable local controller retention,
inert review and separately guarded cleanup. The
[remote checked-preparation foundation](remote-check-preparation.md) supplies its
independently approved remote templates, isolated execution and broker plumbing.
Site enablement, publication/pins, preparation/approval, activation and live
qualification remain separate gates; no existing task is upgraded.
[Paperclip design notes](paperclip-design-notes.md)
record relevant concepts without adopting its orchestration stack or retry policy.

Status: **INITIAL source-review now has complete opt-in source/tool/SSH wiring,
not deployed or live-verified remote execution**. The [source-review vertical
workflow](remote-source-review.md) connects discovery/preparation/admission/status/
logs/collection/local review/two-sided cleanup behind explicit private approvals
and exact remote runtime/policy/source pins. It preserves all existing host and
controller guards. No config, remote runtime/auth approval or endpoint is installed;
no live worker is run by source changes. Payload 1 stays source-review-only;
no-check edits/FIRST require payloads 2/3, and checked execution requires the
separate payload-4 catalog/runtime approval.
The broader design below retains those remaining gates. [The pilot](host-protocol.md) extracts shared
local collection and implements fixed SSH describe/status/log plus protocol-3
initial/revision admission inspection and [receipt-bound logs](admission-log.md),
but installs no endpoint and has no SSH submission/source/result transfer. Old
protocols 1/2 refuse; compatible client/runner/operator publication/pins remain
separate, without version fallback. A separate [internal admission pilot](admission.md) fences one-shot queue
actions for existing v2 workspaces; only its read-only evidence inspector is exposed
by the protocol. The [bounded source/preparation pilot](source-transfer.md) adds
internal snapshot/import APIs with permanent replay fences, not an SSH upload or
prepare endpoint. An [internal result-transfer pilot](result-transfer.md) adds
complete content export and inert review mirrors for initial fully admitted no-check
tasks, not an SSH collection endpoint or support for revisions/check-bearing tasks.
[Local mirror cleanup](mirror-cleanup.md) is separately guarded and carries no
remote cleanup authority. The [dedicated remote cleanup pilot](remote-cleanup.md)
now supports fully prepared/admitted initial no-check tasks, including explicitly
requested closing-subset completion with current backend/scope guards. Incomplete
preparation/admission remains inspect-only; closing is not a reconciliation shortcut.
[First-revision preparation](remote-revision.md) now freezes a separately fenced
candidate in the same workspace, without changing initial task bindings or issuing
a queue action. A separate internal [first-revision admission pilot](remote-revision-admission.md)
now admits that exact candidate with independent nonce/receipt-based worker
authorization, without rewriting the initial manifest. Full revision lifecycle,
transport and approved remote operator views remain gates. The separate internal
[first-revision result API](remote-revision-result.md) now exports completely
admitted first revisions and creates predecessor-aware local review mirrors;
the separate [first-revision cleanup API](remote-revision-cleanup.md) now accounts
for both attempts and their permanent/current evidence through explicit sealed
subset removal. Subsequent chaining and complete authenticated mutation/source/
result/cleanup transport remain unsupported. Pending claims deliberately block old
launch and initial cleanup paths.
Updating tools or installing Pueue alone does not enable delegation. Do not expose
a remote choice in tools until its entire lifecycle is implemented and tested. Existing environments and
local task capabilities remain unchanged.

## Goal and deployment boundary

Keep the main Pi session, review UI and explicit integration on the developer
machine. Run delegated source inspection, edits and eventually checks on gmkEvoX2.
Inference location is independent: local-model inference already uses its Ollama.
A remote hosted-model worker must still preserve the configured backend/model and
effort; moving execution must never switch provider, route or isolation contract.

A dedicated immutable runtime and Pueue 4.0.4 instance on gmkEvoX2 must not share
mutable control state with the existing unauthenticated pi-remote chat service.
Only authenticated SSH with verified host keys carries control requests. No new
public TCP control service or forwarded SSH agent is needed. SSH credentials are
for the trusted controller only, never mounted into workers/checks. Provision
remote model authentication independently; don't copy canonical refresh tokens as
part of source transfer or task records. Preserve access-only leases where used.

Proposed aggregate worker budget: CPUQuota=1600% (not pinned/reserved cores),
MemoryHigh=48 GiB, MemoryMax=64 GiB, initially two workers and one heavy check.
The hard memory ceiling can kill work; report the actual outcome, never retry.
All worker/check scopes must belong to the budgeted slice: putting only Pueue in
that slice is insufficient because a user systemd scope can otherwise escape it.
Inference and unrelated CI remain outside this budget and compete for host RAM.
The budget is not a reservation for Ollama or a guarantee against host pressure.

## Three identities, no pathname-based routing

1. Execution host: operator ID plus machine identity, authenticated by SSH host
   keys and a capability handshake. It is not the model provider/backend.
2. Task/attempt: globally unique UUIDs, fixed before any mutating request.
3. Source: originating HEAD, frozen baseline tree, source fingerprint, and current
   result fingerprint. A machine identity does not substitute for source checks.

New local manifests already freeze `executionHost`. A remote manifest must be
created on the execution host, not by pretending the developer machine's local
repository identity describes a remote clone. Keep origin provenance separately
from remote repository/worktree inode/device identity and prepared-check approval.
Host affinity is fixed across revisions, status, collection and cleanup. Related
follow-up work should use the retained host/workspace. Unavailable means blocked,
not absent, stopped or eligible for local fallback. Migration is an explicitly
approved future operation, not a side effect of fetching a patch. Legacy tasks
without affinity metadata must never be exported as remote tasks.

## Split controller and execution-host adapters

Extract reusable task lifecycle operations from `index.ts` before adding remote
dispatch. The UI extension and remote runner should call the same validated
operations; do not duplicate cleanup/admission rules in an SSH wrapper.

Keep these host-local and invoke them ON the execution host:

- kernel task locks and one-shot worker claims;
- Pueue admission, exact namespace/nonce status, and logs;
- cgroup scope/boot/liveness evidence and current-attempt fencing;
- repository registration/inode checks, protected-input checks and cleanup;
- environment policy, exact executable/argv and prepared dependency validation.

V2 environment launchers are not a transport extension point: their contract
preserves the current scope and local frozen paths. SSH changes both. Remote
execution needs a higher-level dispatch boundary above task preparation and
supervision, not an SSH implementation of `environmentCommand`.

## Proposed request lifecycle

Use a fixed installed command with bounded, versioned JSON on stdin; command
selection and SSH destination come from operator configuration, not task source.
No shell-interpolated brief, arbitrary executable, token argv or free-form command.
Version negotiation must fail closed before transferring source or admitting work.
The remote descriptor advertises approved host, source pin/tool versions,
environments, exact model/effort routes, check profiles and budget; it is not an
assertion of live model readiness. Retained tasks keep their matching immutable
runtime rather than silently upgrading under new policy.

Operations to implement (names provisional):

- `describe`: non-mutating descriptor and identity discovery.
- `prepare`: accept an exact bounded source snapshot into a private task repository.
- `submit`: explicit one-shot admission for a named task/attempt.
- `status` / `log`: query durable remote evidence, bounded and projected.
- `collect`: require idle backend, scope and task lock; export a stable result.
- `revise`: require expected nonce, result fingerprint and frozen host/runtime.
- `inspect` / `cleanup`: run all normal guards remotely; retain summary locally
  before explicitly removing exact remote scratch. Local review mirrors have
  separate narrow cleanup rules and never stand in for remote cleanup success.

Persist submission intent BEFORE sending/admitting. If the reply is lost, query
that attempt; do not repeat the workload request automatically. A durable admission
claim must prevent a second worker even if two controllers submit concurrently.
Pueue numeric IDs alone are not sufficient. Backend restoration, unavailable
status, absent jobs and KILLED remain uncertain where current scope evidence or
admission state is incomplete. No automatic takeover, retry or scope termination.
An SSH exit (including zero) describes transport/controller execution, not worker
success or absence of descendants. Disconnect must leave admitted work supervised
remotely. A local proxy job must never be labelled as authoritative worker status.
Callbacks/notifications are hints to query the remote authority; they cannot
create completion proof. Reconnection uses status queries, not workload replay.

## Local controller persistence (internal preparation slice)

The separate [controller-intent pilot](controller-intent.md) now retains a bounded
exact original snapshot, independent local origin identity, local/execution-host
separation, fixed SSH metadata and preallocated preparation/admission nonces in a
pre-existing durable private root OUTSIDE source/worktree/disposable/mirror roots.
Separate permanent local preparation/admission send fences and fsynced intents
precede single trusted callbacks, with exact immutable request bytes and
request-bound acknowledgements. [Initial admission](controller-admission.md)
requires complete unchanged preparation proof and authoritative host raw-source
verification before queueing or model launch.
Lost replies, missing payload/markers and ambiguous sends never authorize replay.
Inspection reports LOCAL evidence only and remoteState=UNVERIFIED; no worker state
or successful provider outcome is inferred from a historical acknowledgement.

This is not installed authenticated upload or admission transport. No callback,
operator root, endpoint, tool, source pin, lease or approval is provisioned. The
admission nonce reservation is not admission; only the separate explicit callback
can request the host's own one-shot admission. Separate [INITIAL result retention
and local review handoff](controller-result.md) now preserve the independent original
binding, full result envelope and historical inert mirror materialization through
one-shot collection/review fences. [FIRST-revision controller intent/preparation](controller-revision.md)
now freezes one candidate and preallocated role IDs against that retained initial
result before a separately fenced preparation callback. Separate [controller revision
admission](controller-revision-admission.md) now sends the preallocated JOB nonce
only after the complete recorded preparation prefix. Separate [controller revision
result/review](controller-revision-result.md) now retains the independent INITIAL
predecessor/current envelope and explicitly materializes inert local mirrors.
Separate [controller LOCAL mirror cleanup](controller-mirror-cleanup.md) now binds
retained review/materialization and current exact filesystem guards with explicit
same-intent subset continuation, never remote deletion or permanent local disposal
claims. Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md)
now fences one INITIAL/FIRST send against complete retained result/review proof and
independently expected remote roots. Lost replies remain inspect-only; the host's
explicit subset continuation is not automatically exposed by the controller.
The separately versioned [INITIAL source-review adapter](remote-source-review.md)
now supplies authenticated bounded payload/cleanup transport and tool integration
for that narrow workflow only. It installs no config/endpoint/remote runtime.
Broader revision/check-bearing transport remains missing. The existing read-only
protocol 3 cannot carry these source bytes or cleanup requests.

## Source and result transfer invariants

Preserve dirty-baseline semantics: inherited staged/unstaged edits and nonignored
new files are baseline, not worker changes. Never send a user's Git config,
remotes, credentials, hooks, alternates or unrelated history. Transfer only
necessary commits/tree/blobs, verify object identities and sanitize private Git
metadata. Do not invoke untrusted hooks, filters or flake evaluation on import.
Existing unsupported-source checks remain (conflicts, sparse entries, submodules).
All source must be appropriate for disclosure to the selected execution host.

The [source-only pilot](source-transfer.md) implements bounded raw snapshots and
one-shot preparation for a conservative subset of repositories. It is not yet
wired to SSH/controller tools or revisions. Initial no-check result export/import
is separately implemented by the internal [result-transfer pilot](result-transfer.md),
with independent [local mirror](mirror-cleanup.md) and [remote repository/task
cleanup](remote-cleanup.md) APIs. These do not enable the remote workflow.

Use a bounded explicit file/object manifest rather than unrestricted archive
extraction. Validate counts/bytes, duplicate names, relative paths, executable
modes, symlinks, traversal, Git/agent control paths and every payload digest.
Account for binary files, deletions, renames and all nonignored new files. Ignored
build/cache outputs never become implicit source dependencies or result payloads.
Snapshot-export limits must count the whole transferred payload, not just changed
paths. External guidance needs an approved explicit transfer or secret-free brief.

Collection runs under the task lock after proving current idle state and checks
that source is stable before/after export. Bind report, patch, file manifest and
check evidence to task/attempt/baseline/current fingerprint. Missing evidence stays
missing; a successful export does not make failed checks pass or accept a report.

Import into isolated local review storage, never automatically overwrite the main
checkout. Validate every object/file before materialization and never follow an
imported symlink to write elsewhere. A review mirror is not a runnable execution
workspace and must not enter local cgroup/revision/cleanup validators. Local source
drift is checked against origin provenance before explicit integration. Collection,
worker exit zero and matching hashes are not review acceptance or merge authority.

## Delivery gates

1. Host-affinity foundation and independently reviewed protocol; disabled remote
   Nix infrastructure and pinned tools. No remote delegation advertised.
2. Extract shared lifecycle/admission API, structured runner, safe snapshot
   transfer, persistent host/task handles and read-only remote review pilot.
3. Writable implementation plus complete local result mirrors, revisions, explicit
   integration and safe two-sided cleanup. Disconnect/unknown-state tests mandatory.
4. Separately prepared/approved remote check profiles, same-host output reuse,
   offline check namespaces and aggregate scope placement tests. Never reuse local
   preparation approvals just because source hashes match.

Required model-free tests include lost admission replies, duplicate concurrent
submission, disconnect while queued/running, remote reboot/backend restoration,
foreign-host scope evidence, altered pins/policy, stale revision fingerprints,
malicious transfer paths/symlinks and binary/new/deleted files, source drift,
failed/missing/current check evidence, active descendants blocking cleanup and
all execution scopes sharing the resource slice. Then run an explicitly approved
small live smoke test; never infer readiness from catalogue or Nix evaluation.

Publication/pinning, host activation, authentication preparation and live worker
execution remain separately authorized actions. Nothing here migrates old tasks,
changes pi-remote, provisions SDKs, refreshes credentials or grants fallback.
