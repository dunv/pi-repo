# Remote checked-preparation foundation

`remote-check-prepared.mjs` defines a data-only, version-2 remote preparation
**template**, separate from the local version-1 prepared-check approval. The raw
host helpers below are now also consumed by the separately versioned
[native payload-4 candidate](remote-checked-execution.md). Payloads 1/2/3 remain
unchanged. No installed/site runtime selects checked execution by default;
compatible publication/pins, independently prepared/approved remote inputs,
activation and bounded live qualification remain separate gates. The layer notes
below describe raw API boundaries, not independent native execution authority.

## Independently approved template

The operator prepares dependencies outside workers and approves the exact template
bytes on the execution host. A descriptor is `{path, sha256}`, not a command or
provisioning request. A template has exactly:

```json
{
  "version": 2,
  "kind": "remote-prepared-check-template",
  "repository": {
    "id": "privatMonorepo",
    "controllerPath": "/home/daniel/GitPrivat/privatMonorepo"
  },
  "executionHost": {
    "version": 1,
    "id": "gmkEvoX2",
    "machineIdSha256": "<64 lowercase hex characters>"
  },
  "policySha256": "<independently approved remote policy digest>",
  "sourceInputs": [{"path": "MODULE.bazel", "sha256": "<approved input digest>"}],
  "checks": [{"kind": "test", "targets": ["//tools/devshell:bazel_action_env_test"]}],
  "sourcePolicy": {"version": 1, "inertAgentFiles": []},
  "operator": {
    "type": "bazel-vendor-v1",
    "environment": {"path": "/remote/prepared/environment.json", "sha256": "<digest>"},
    "vendor": {"path": "/remote/prepared/vendor", "sha256": "<digest>"},
    "executable": {"path": "/remote/prepared/bazel", "sha256": "<digest>"}
  }
}
```

Placeholder strings in this example are not valid seals/approvals. Templates and
payloads contain no credentials. Source/policy/host changes require appropriate
new preparation/approval; local preparation seals cannot approve remote execution.

`repository.controllerPath` is original controller provenance, not a path to open
on the remote host. Imported repositories have task-private remote paths and
independent device/inode registrations. A future trusted preparer must freeze the
controller identity separately and bind the selected template/profile, original
source fingerprint/head/tree, remote host and approved check plan before admission.
It must not rewrite a local version-1 manifest to match a temporary remote path.

`validateRemotePreparedTemplate(descriptor, expected)` takes independently frozen
host, policy, repository, exact requested check plan, source policy and imported
source directory. It checks the sealed template, exact approved kind/ordered target
lists and protected source input bytes. Source inputs must be canonical, bounded,
single-link, user-owned regular files without group/world write permission. Symlink
inputs/parents, changed inputs and unsafe roots refuse without repair. Normal
implementation files may change. This validates protected inputs, NOT the whole
source snapshot, admission, live host state, payload dependencies or offline sandbox.
Those validations must remain separate in the future host lifecycle/operator.

## Inert agent-file policy foundation

`inert-source-policy.mjs` validates an explicit sorted list containing only these
exact paths (or a subset), with an empty list meaning no allowance:

- `.agents/skills/gitea-ci/SKILL.md`
- `.agents/skills/mailhub-analysis/SKILL.md`
- `.agents/skills/mailhub-analysis/contract.json`

`allowsInertAgentFile` is only an exception predicate for regular Git file modes,
not a general path validator. It never allows symlinks, directory entries, arbitrary
`.agents` paths, `.git`, `.pi`, `.claude` or `.gitmodules`. Default source-v1 export/import still refuses `.agents`. The separate explicit
[inert checked-source contract](inert-source-transfer.md) now threads independent
policy through source-v2 capture/import/verification, checked results/mirrors and
cleanup, with per-task content/mode/presence freezing. Native checked transport and
site approval/activation remain disabled; syntax alone never grants permission.

Before any native allowance is exposed, the independently approved policy must bind the
same list through export, import, current-source verification, INITIAL/FIRST
results, mirrors and cleanup. All ordinary path/size/object/symlink guards stay in
force. Agent-control source remains read-only in worker mounts and automatic skill
loading must remain disabled. Never silently omit the files or accept an allowance
learned from a worker/result envelope.

## Per-check scope evidence foundation

`check-containment.mjs` defines a distinct scope per task/check nonce (with the
attempt and planned index bound in the evidence), separate from the model worker
scope. It requires the exact user-systemd `pi.slice/pi-delegates.slice` ancestry,
explicit execution-host identity and current boot/device/inode evidence. It does
not launch a scope, write a startup record, admit work, acquire a lock or delete
anything. A future trusted check helper must persist the observed startup evidence
under its independently reserved one-shot claim before running untrusted code.

Fresh idle checks use subtree-wide `cgroup.events`, not direct process lists,
worker exit or released locks. Populated, replaced, aliased or unverifiable scopes
refuse. A missing events file is not an absent cgroup. Reboot does not excuse a
current same-name populated scope. Current empty/removed scopes produce only idle
observations, never successful check outcomes or permission to replay an attempt.

Before admitting heavy work, the future supervisor must hold the shared host gate,
inspect the complete durable check-admission inventory and account for all current
check scopes. Missing startup evidence or incomplete dispatch remains unknown;
a surviving check scope blocks overlap even if its model worker/lock holder died.
Task handoff and cleanup must independently apply the same check-scope guards.
The internal runner/broker below uses these guards for heavy execution. Task
handoff, result collection and cleanup consumers are not yet wired to them. The
internal journal supplies durable records, not native launch authority.

## Durable check journal (internal, not exposed)

`check-journal.mjs` stores one immutable request per task/attempt/check index,
with an independently reserved check nonce. The request binds the worker nonce,
task-plan hash, exact runtime and remote-template seals, remote policy digest,
profile, check kind/ordered targets, and **current core verification fingerprint**.
The latter is NOT the original source-transfer fingerprint. The future trusted
factory must independently validate the admitted task/attempt, approved template,
actual runtime and current source before calling this journal. A well-shaped
request or journal hash is not that approval.

Operations have distinct fences:

- `claimCheckRequest`: under a short shared host admission gate, prove the complete
  prior journal and current check-scope inventory idle, then exclusively fsync
  the per-index slot, global nonce reservation and claim. Interrupted creation
  stays incomplete. Changing the nonce/source cannot reuse the same index.
- `dispatchCheckRequest`: revalidate other check scopes and the selected claim,
  fsync dispatch intent, release the gate, then invoke the trusted launch callback
  exactly once. Callback error/lost reply never permits resend. The callback must
  still verify the frozen runtime/task/profile/command and own scope supervision;
  it is not model-supplied or serialized as executable metadata.
- `startCheckRequest`: the trusted helper inside the exact check scope observes
  current containment and fsyncs its one-shot startup record before untrusted
  execution. A duplicate helper cannot acquire another startup record.
- `inspectCheckJournal`: read historical stages without repairing records or
  asserting current liveness/completion. Initial inspection leaves an absent
  registry absent (apart from the normal external kernel gate file).
- `assertCheckJournalIdle`: reread the full journal and trusted local unit
  inventory around fresh check-scope observations. Incomplete claims/dispatch,
  unexpected units, populated scopes, malformed evidence or inventory changes
  refuse. Current empty/removed checks do not become successful results or
  replay permission. Different NEW requests may proceed only after current idle
  proof; that never resumes the old operation.

The gate is a blocking kernel flock for these short transitions, not a spin/retry
loop; ordinary concurrent startup must not fail just because another inspection
holds the gate briefly. The lock descriptor and pathname are revalidated after
acquisition and before releasing a held gate, so replacement while a caller waits
cannot silently split admission across different inodes. It is separate from the
future actual heavy-execution lock. A surviving check scope still blocks new heavy work after its worker or
lock holder dies. The launch callback never runs under the journal gate.

Private host records live in `state/.locks/checks/`. The permanent zero-content
`state/.locks/check-registry-created` fence and immutable `check-registry.json`
root-identity marker prevent recreating/adopting an interrupted, missing or
replaced registry. Slot/claim/dispatch/startup records are exclusive, fsynced,
bounded, single-link regular files. Unknown entries and orphan markers refuse;
there is no deletion, rollback, adoption, replay, refresh or migration API. These
records/fences survive future task-scratch cleanup and must never be mounted into
workers or checks. Inventory is bounded to 4096 files; oversize refuses rather
than truncating or silently pruning uncertain evidence.

Synthetic tests use real fsync/files/flock with fake cgroup/unit observations.
They cover concurrent claims, reentrant startup outside the gate, lost dispatch
replies, surviving check scopes after parent loss, duplicate index/nonce attempts,
stale bindings, incomplete evidence, wrong-scope startup, pre-fence guard stops,
oversized records, root replacement and lock-inode replacement during a blocking
acquisition. No systemd/model/check
process is launched by these tests. Native consumers are described separately in the payload-4 candidate contract.

## Internal INITIAL preparation and execution

The raw host `prepareRemoteSource`/`admitPreparedTask` APIs accept checked INITIAL
plans only with explicit `remoteExecutionProtocol=4`, `remoteCheckProtocol=1`, the
full v2 environment descriptors and the distinct `nixos-remote-checked-v4` policy.
A checked plan additionally carries `profile`, `repository` and `sourcePolicy`.
Approval is matched BEFORE permanent preparation claims; protected input digests
are verified against raw transported blobs, then against the imported filesystem.
The task freezes `remoteCheck={version:1,repository,sourcePolicy}`, profile,
verification command/template seal and exact checks in its existing preparation
and admission hashes. Local version-1 approvals cannot be substituted.

`remote-check-approval.mjs` centralizes that task/profile/host/policy validation.
`check-context.mjs` validates the admitted current role and source, then consumes
the journal startup inside the exact check scope. It does NOT reuse the worker
launch guard's clean-INITIAL/unchanged-FIRST source check: ordinary later worker
edits are valid check input. Hidden assume-unchanged/skip-worktree index modes,
changed protected inputs, changed runtime/profile/host, missing worker startup
proof or cleanup state refuse. The current core verification fingerprint is
bound in each request and rechecked before startup. FIRST check context code
uses the existing exact revision admission API. Its internal checked preparation/
admission and collection paths are described below. Native transport/controller
and two-sided cleanup use the separate payload-4 contract and approvals.

`check-systemd.mjs` queries only the LOCAL user manager with literal bounded
`systemctl --user list-units --all --type=scope --output=json` arguments and
explicit derived bus paths. Unknown/malformed/foreign/incomplete output is not
an empty inventory. It neither signals units nor infers completion from a state.

`runRemoteCheck` in `check-runner.mjs` is a trusted host primitive, not a model
tool. It holds the single `.locks/.check-execution` kernel mutex while preparing,
claiming, dispatching and waiting for its dedicated check scope. Ordinary callers
serialize by waiting on that mutex. The short journal gate remains independent.
If the broker/lock holder dies, a surviving scope or incomplete journal still
blocks every later heavy claim: the mutex alone is never current-idle proof.
`check-scope.mjs` and the standard launcher hold independent shared task locks;
untrusted descendants remain in the dedicated budgeted check scope.

Check control lives under the current attempt's `checks/<nonce>/`: exclusive,
fsynced `intent.json`, trusted `execution.json`, final `result.json` and raw
`output.log`. Workers and checked code must not have write access. The outer
runner requires the independently written execution record, current stopped
scope, exact current request/approval/source and stable bounded artifacts. A
systemd client exit 0 alone is INCOMPLETE, not success. Conversely, client failure
does not overwrite an independently verified command outcome. `COMPLETE` means
complete evidence for an operator attempt, not a passed test: nonzero/signal
outcomes have `passed=false`. Missing/forged metadata, live descendants or logs
larger than 1 MiB remain INCOMPLETE; the original host log is retained, never
silently truncated or retried. Later source movement yields STALE, never a pass.

## Internal worker/broker integration (native runtime still disabled)

`check-broker.mjs` creates one private, attempt-local Unix listener below the
canonical user runtime directory. The trusted host freezes runtime/task/attempt,
planned count and executor; a worker sends only `{version:1,capability,index}`.
The random per-listener capability is passed to the outer launcher in its
environment, then via a sealed memfd/private namespace view to the worker
bootstrap. It never appears in argv, launch records, source or reports. It is not a model/auth credential.
A worker must see only its own socket, never the runtime directory or another
attempt's capability. The listener is not a daemon, service or SSH operation.

Requests and replies are bounded to 256 and 4096 bytes; extra selectors, wrong
capabilities, malformed input, unplanned indices and duplicates refuse. Each
index is reserved synchronously BEFORE waiting on the runner's shared heavy
mutex. The broker supplies a fresh check nonce once. Neither refusal, failure,
SDK/client cancellation nor lost reply restores that index. The host runner's
permanent journal remains authoritative for dispatch, evidence and liveness.
The small reply is a summary only; complete host check records/logs still require
the future independently validated result transport.

`check-client.mjs` opens a socket only when `delegate_check` executes. It never
spawns, locks, chooses commands or resends. Connection failure also consumes its
in-memory index; abort/shutdown closes waiting clients, NOT trusted checks. Only
a complete, passed, correctly shaped reply returns success to the worker. Errors
are generic and cannot echo runtime paths, capabilities or executor exceptions.
The real `worker.ts` selects this client only for the explicit raw checked
runtime/task. Missing capability, changed flags or an unsupported remote checked
context fail; there is no fallback to `check.mjs` or a private-shadow flock.
Legacy local check behavior remains unchanged. Session shutdown is idempotent.

`run.mjs` uses independent REMOTE template approval rather than local version-1
preparation for raw checked tasks. Immediately before a Pi worker launch it
starts the trusted broker; `finally` stops admission and drains all accepted
operations on SDK exit/abort or launcher failure BEFORE final source observation
and task-lock release. Partial sockets are discarded and only the broker's own
short-lived directory is removed, nonrecursively. Abrupt host/runner death can
interrupt that drain: permanent journal/current-scope guards still prohibit
replay or overlap, and there is no automatic listener restart or recovery.
Non-Pi checked backends refuse. Payload-4 telemetry uses `worker-output`, never
the trusted control/check directory root.

These primitives alone are not native execution authority. The raw INITIAL/ONE
FIRST views and separate native payload-4 candidate consume them; Nix site policy,
preparation, activation and live readiness remain independently gated.
Tests use actual local Unix sockets and the actual SDK extension loader plus
synthetic trusted scopes/executors; they do not establish native/live execution.

## Raw payload-4 INITIAL/ONE FIRST worker isolation

`startRemoteCheckBroker` now exclusively fsyncs `check-broker.json` before SDK
launch. This attempt-local record binds the worker nonce/plan, host, runtime bytes,
exact socket/directory device+inode and capability HASH, never its secret value.
An interrupted/missing/changed record refuses; it cannot restart a listener.
FIRST uses its own attempt-directory record/new worker nonce/socket capability,
never the INITIAL record. The ephemeral listener directory is removed only after
draining; its historical binding remains with task evidence.

`remote-worker-context.mjs` has distinct raw checked INITIAL/ONE FIRST projections.
Outside any sandbox it independently validates the remote template/profile/protected
inputs, exact one-shot role admission and source handoff, registered workspace,
startup proof, current worker scope under the aggregate slice, no cleanup state,
and its own live socket binding/capability. INITIAL refuses revision claims; FIRST
requires the one exact candidate/admission and cannot select a newer directory. Task/runtime/source/socket/current
scope evidence is rechecked before returning a minimal route/broker context. No
prepared dependency payload, global lock/backend or capability value is projected.
The existing payload-3 FIRST helper/shape is unchanged. Test-only filesystem/root
injection is not an environment/runtime/CLI selector; production root stays fixed.

`remote-review-sandbox.py` separately validates raw protocol4/check1/full-purpose
metadata, the distinct checked policy/immutable settings, frozen task/launch argv
and local Qwen medium route. It calls that host helper before AND after building
the private Git/HOME view. This slice accepts checked INITIAL/ONE FIRST under
payload4; FIRST requires its original sealed revisionProtocol/preparation/admission
opt-ins. No-check payload4 and arbitrary chaining refuse rather than downgrading.
Native payload 4 is separately opt-in and checked-only; payloads 1/2/3 retain their prior policies, purposes and limits.

The namespace mounts the ENTIRE shadow/state task root RO, including checks and
ABSENT completion/cleanup markers. Only source, the current worker-output/sessions,
task build-output and private model HOME are writable. Git exposes selected objects
only. Existing `.agents` data is overlaid RO; transfer allowances remain independently
closed and `--no-skills/--no-approve` remain required in the frozen SDK invocation.
It binds only the exact attempt socket inode into namespace-private parents, never
its host runtime/parent directory or sibling sockets. All global locks, prepared
bundles, host HOME, backend and refresh credentials remain absent.

The capability enters Bubblewrap through a sealed memfd (`WRITE/GROW/SHRINK/SEAL`),
using a 0400 RO private-memory file at `/run/pi-delegate-check-capability`.
The same immutable Python operator, under `-I -S`, reads that exact regular RO
64-byte view, adds only the worker capability environment variable and `execve`s
the frozen SDK command/argv. No token argv, disk copy, shell/setup, inherited FD,
new provider, implicit dependency preparation or credential refresh is introduced.
The outer process closes its memfd after execution. This ephemeral capability is
not a model credential or canonical auth token; checks never receive it.

Tests use real Git/files/socket/memfd/seals and synthetic host/cgroup observations.
An explicitly opted-in LOCAL model-free Bubblewrap probe also establishes actual
socket connectivity, RO present/absent controls, private capability and writable
source/output/session views using only a public fake worker and public immutable
operator copy. Host-helper approval/scope evidence is synthetic in that probe;
it is NOT native remote/systemd/model/Bazel qualification or live readiness.

## Standard v2 bridge and offline Bazel operator

The environment-v2 checkLauncher argv remains unchanged:

```text
CHECK_LAUNCHER 2 check RUNTIME TASK ATTEMPT_OR_- INDEX COMMAND [ARG ...]
```

Its future immutable Nix wrapper supplies the approved Python executable as an
operator argument to `check-launch.mjs`, followed by this v2 argv. The bridge
checks the exact frozen command/expanded arguments and resolves ONLY the permanent
per-attempt/index slot (not a newest directory). The scope's actual nonce is
still independently verified by the context helper. No source-selected Python
or arbitrary model command is accepted. The bridge invokes the immutable
`remote-check-sandbox.py` with the internal runtime/task/attempt/index/nonce/claim
fingerprint tuple. Python and script must resolve within the store; caller HOME,
credential variables, loader hooks and agent sockets are not inherited.

The Python operator independently checks policy/context/remote-template seals,
protected source inputs, approved check/targets and prepared payload integrity.
Private mutable user-owned approved bundles are supported alongside immutable
store data; they are not provisioned by workers. It builds a private selected
Git view and runs exact offline Bazel argv in a credential-free `--unshare-all`
namespace: source/dependencies/Git/store RO; task output, private HOME/temp and the
vendor generated-link root writable; no control/journal, model HOME, auth or
service sockets. Canonical shell/env/nix-ld aliases match the existing local v2
operator, including the private immutable fallback library view. No additional
glibc is injected into global `LD_LIBRARY_PATH`.

The vendor digest includes directory metadata and uses the existing pathlib
component ordering, not raw string order. Relative dependency links are resolved
in filesystem order; escaping, dangling, looping and writable-root links refuse.
Top-level symlinks are copied as validated metadata in the private vendor root,
NEVER passed as host-dereferenced bwrap bind sources. Only contained immutable
inputs or immutable store references are allowed. Vendor and executable digests
are checked before AND after execution. No downloader, shell hook, SDK bootstrap,
credential refresh or network fallback is performed.

Tests exercise real Git/fsync/files/seals/kernel locks and synthetic scopes/CLI
outputs. Python unit cases compare the independent vendor digest contract and
actual namespace argv/env construction with mocked bwrap/context execution.
These are NOT live namespace/systemd/Bazel qualification on gmkEvoX2.

## Internal checked INITIAL collection (not native transport)

`checked-result.mjs` supplies a separate `{version:1,kind:
"remote-checked-initial-result"}` envelope. Legacy no-check result versions 1/2,
their byte limits, native endpoint, mirror and cleanup validators remain unchanged
and still refuse checked tasks. This collector is the prerequisite consumed by the
separate internal FIRST preparation below, not native revision/transport authority.

The independently retained expected binding includes task/INITIAL/worker nonce,
host and execution UID, original source fingerprint/HEAD/tree/base, admitted task
plan hash, exact runtime and policy seals, frozen profile/command/template/check
plan, repository provenance and explicit inert-source policy. A receiver must NOT
learn this approval from a response. The original controller snapshot must match
those source bindings, preserving inherited staged/unstaged/new-file semantics.
Current raw source includes all supported binary/new/deleted/executable files.

The envelope retains raw report/result/optional Claude-result/broker-record bytes,
MANDATORY worker `started.json` and `containment.json` bytes, and one explicit entry
for EVERY planned check. Terminal/absent backend rows and absent markers alone
cannot prove a scope never started. Missing/malformed worker startup proof or a
scope outside the exact INITIAL shared-slice/UID binding refuses, even if the
backend reports EXITED/KILLED/ABSENT. The trusted scope record is independently
checked for CURRENT stopped descendants, never merely replayed as historical idle. Claimed entries include complete
claim/dispatch/startup evidence plus raw intent/execution/result/log bytes (or
explicit nulls for missing files). A check without a journal slot is `NOT_RUN`,
never success. Orphan directories/slots, unknown check-control entries, malformed
records, unsafe files and oversized data refuse instead of being omitted.

`checked-evidence.mjs` independently binds each request to the expected worker,
task plan, host/runtime/policy/template/profile/index/ordered targets, validates
historical scope shape and artifact digests, and recomputes outcomes. It never
accepts a producer `passed`/`current` flag on trust. Historical `STALE` or
`INCOMPLETE` records cannot become passes merely because source bytes are restored.
A once-valid check whose source no longer matches is freshly classified `STALE`.
Command failure remains separate from evidence completeness; diagnostic transport
failure cannot overwrite independently valid execution evidence.

Missing control/log bytes after independently proved startup and current idle
state produce explicit `INCOMPLETE`, not `NOT_RUN` or pass. This does NOT waive
unknown admission/startup/liveness: incomplete journal claim/dispatch or active,
foreign, unknown or replaced check scopes block collection entirely. Failed,
stale and never-run outcomes are retained honestly for the future explicitly
approved FIRST repair workflow; this envelope itself grants no revision authority.

The host holds an exclusive task lock, validates complete one-shot admission and
remote approval, proves worker idle and WHOLE-host check-journal/current-scope idle,
then repeatedly captures source/status/artifacts/check evidence. Final source,
bytes, runtime/policy/template/task/admission checks follow the final asynchronous
backend/scope observers and cancellation callback. Observations never resend,
create check claims, truncate/repair logs or rewrite trusted outcomes. Only the
ordinary external short kernel gate may be created; an absent journal stays absent.

Check JSON artifacts are bounded to 64 KiB each and each raw log to 1 MiB, up to
eight checks. Reports and optional ancillary worker artifacts are bounded to
1 MiB (worker result/broker/startup/scope JSON uses the stricter 64 KiB bound). The distinct
envelope budget is the unchanged 96 MiB source budget plus 24 MiB for base64
artifacts/metadata; no old wire limit is silently widened. Oversize refuses and
retains originals. Check observations in the hashed envelope exclude fresh wall
clock timestamps, so unchanged source/status/evidence have a stable fingerprint.
The independently expected execution UID permits pure structural review when
controller and host UIDs differ; LIVE host scope checks still use the host's own
UID and never consume a peer-selected UID override.

Pure receiver validation reports `currentLiveness=UNVERIFIED`, `accepted=false`.
A fingerprint, raw check exit 0 or successful collection is not local review,
readiness, integration, cleanup or merge authority. The distinct native payload-4
consumers retain this boundary; legacy consumers still refuse checked tasks. Tests use actual Git,
raw bytes, fsync/locks/admission and synthetic worker/check/systemd observations;
they establish model-free integrity/refusal behavior, not remote live readiness.

## Internal ONE checked FIRST preparation/admission/execution

The existing host revision APIs now have a separate raw protocol4/check1 branch.
`prepareRemoteRevision` consumes the exact checked INITIAL result fingerprint,
under the exclusive task lock, with current worker/check idle proofs and unchanged
runtime/policy/approval/source. It preserves the entire task/environment/profile/
verification/target plan, original receipts/source repository/worktree and task
build-output. The brief/model/effort remain the only selectable revision inputs;
unsupported backends, profile/check/environment overrides and role-ID collisions
refuse before a candidate is claimed. Original revision opt-ins must already be
in the admitted runtime seal; there is no late runtime/task upgrade.

The ONE permanent candidate/attempt/preparation nonce and distinct admission JOB
nonce still use the existing claim-before-send/fsynced intent/receipt protocol.
Disconnect/lost reply, malformed or missing prefix data, absent/UNKNOWN/KILLED and
scope/lock uncertainty never authorize re-add/enqueue/replay, a second candidate,
source repair, or refreshed approvals. INITIAL launch/collection/check requests
remain blocked once that one revision claim exists.

The attempt plan additionally freezes a `checkedInitialResult` descriptor:
version1, exact result fingerprint, raw-file SHA256 and byte count. The complete
INITIAL envelope (including all source and check logs) is exclusively fsynced as
`initial-checked-result.json` in that attempt, not reduced to a summary. A bounded
no-follow/single-link reader supports the distinct 120 MiB checked-envelope limit,
not the ordinary 1 MiB control JSON reader. Partial/interrupted writes remain
uncertain, never completed/repaired/retried. Its descriptor is in the existing
plan/claim hashes. Every checked admission/worker/check context independently
validates the retained envelope against the ORIGINAL admitted task's host, nonce,
plan/profile/runtime/policy/template/source bindings; it never learns approval
from the copied envelope. This host-retention validation does not replace the
controller's separate original-source/explicit-review validation.

Failed, stale and never-requested INITIAL checks can be followed by FIRST only
after positive current idle proofs. This bounded implementation does NOT recover
`INCOMPLETE` heavy-check outcomes: those remain refused even after current idle,
with original evidence retained. The INITIAL result is historical, not re-collected
from FIRST's later source. Ordinary later FIRST edits remain valid input to its
checks; launch guards requiring an unchanged handoff must NOT be reused for checks.
Protected inputs/approval changes still require explicit new preparation, not
rewriting either the old template or task to match a temporary import path.

FIRST has a fresh started/scope record and attempt-only broker record/capability.
Its checked worker helper projects ONLY the exact eight read-only claim/fence files
(as for existing no-check FIRST), never global journal/backend/heavy locks. The
namespace keeps both INITIAL and FIRST control roots RO including absent markers,
retained predecessor, previous reports and every check control. Only current
sessions/worker-output plus source/shared task output are writable. Each check
uses FIRST's own permanent `(task,attempt,index)` slot/new nonce/current worker JOB
nonce/current source evidence. INITIAL check passes are never inherited. The
outer broker still drains accepted checks before final source observation and
worker task-lock release. Both attempts' worker/check scopes use the same slice.

Installed/site payload-4 execution remains disabled pending separate rollout and
qualification. Legacy no-check FIRST exporters/cleanup reject checked metadata;
they cannot omit the predecessor or check evidence. The checked FIRST collector
and distinct native candidate preserve those separate formats and approvals. No revisionLimit increase/arbitrary chaining,
new provider/auth route, dependency setup, publication/pins/policy approval,
activation or live qualification is introduced. Model-free tests use real Git,
fsync/locks/admission/complete predecessor bytes (including >8 MiB logs), fake
queue/systemd/check executables and independently reviewed source. Local public
Bubblewrap INITIAL/FIRST probes exercise real socket/memfd/RO controls with
synthetic host/cgroup approval, not native remote/model/Bazel qualification.

## Internal checked FIRST collection (not native transport)

`checked-first-result.mjs` adds a distinct `{version:1,kind:
"remote-checked-first-result"}`. It never changes the INITIAL kind, legacy no-check
versions 1/2 or native wire limits. Its binding preserves all original task/profile/
source/host/runtime/template metadata, plus the exact FIRST attempt/JOB nonce and
revision `{previousAttempt:null,preparationNonce,previousNonce,previousFingerprint,
planHash,predecessor}`. The final field is the already frozen complete INITIAL
file descriptor (fingerprint/SHA256/bytes). Role IDs must remain distinct.

A receiver must independently supply BOTH its original controller source snapshot
and the exact retained INITIAL envelope, in addition to the independently retained
FIRST binding. Validation checks original provenance, complete INITIAL evidence,
the sealed predecessor bytes/fingerprint, FIRST plan hash/role and every FIRST
artifact/check. The reply never supplies its own approval or predecessor. FIRST
cannot stand in for INITIAL or become a chained predecessor. The FIRST envelope
does not redundantly embed the complete INITIAL source/logs; the independently
retained INITIAL data is required. Each envelope retains its own unchanged 120 MiB
checked-result budget; no implicit larger native response is enabled.

The host holds the exclusive task lock, requires complete exact FIRST admission,
original/current positive worker startup/slice proofs, current stopped observations
for BOTH workers, known/receipted terminal-or-absent backend observations and WHOLE-host current
check-journal/scope idle. Missing markers, unknown attempts/jobs, active/unknown
scopes, changed predecessor/admission/approval or cleanup state refuse. ABSENT and
KILLED never invent an exit code, permit replay or replace current scope proof.

Only FIRST's own directory and exact `(task,FIRST-attempt,index)` slots supply its
report/result/worker proofs and check artifacts. Missing current reports/results
remain null even if INITIAL has them; absent current checks are NOT_RUN, never
inherited passes. FIRST worker containment/check identities must match its own
attempt/JOB nonce and current verification fingerprint. The startup timestamp is
only a timestamp; role identity comes from the exact scope/admission/check bindings
and the trusted host's role-directory reads, not timestamp ordering.

Collection also compares the actual INITIAL control/artifact/journal bytes with
the immutable retained predecessor. It does NOT re-collect the predecessor's source
from FIRST's later worktree or rewrite its historical outcomes. INITIAL source
and checks remain the separately validated historical review baseline. Current
FIRST source includes exact supported binary/new/deleted/executable changes, and
pure validation returns both predecessor and current snapshots for a future
inert reviewer. Parent/current source reads and all raw artifacts are compared
repeatedly after async backend/scope observers and cancellation checks. Late
source/report/status/policy/control changes refuse, never trigger repair/resend.

FIRST outcomes are independently recomputed from its trusted raw execution,
request/intent/result/log references: failed/stale/not-run/missing outcomes stay
non-success. Oversized, linked, symlinked, malformed or orphan data is not omitted
or truncated. The host-retention helper still grants no current-liveness/origin
substitute; pure receiver validation reports liveness UNVERIFIED/accepted false.
Legacy checked-result INITIAL validators continue rejecting FIRST, and legacy
no-check exporters/mirrors/cleanup continue rejecting both checked kinds.

Model-free tests cover predecessor/role spoofing, own missing artifacts/no inherited
passes, binary/new/deleted/mode fidelity, both worker proofs/current idle checks,
receipt/source/policy/report drift, unsafe/oversized current data, missing/failed/
stale check evidence and eight full FIRST 1 MiB logs. They do not execute a remote
model/systemd/Bazel qualification or enable native transport/mirror wiring/cleanup/rollout.

## Local inert checked INITIAL/FIRST review mirrors

`checked-mirror.mjs` provides separate explicit LOCAL `importCheckedResult`
materialization. It validates/clones the complete envelope and independently
retained binding/origin (and exact predecessor for FIRST) BEFORE any asynchronous
filesystem work. Later caller mutation cannot change raw evidence, source data,
local mapping or materialization paths. No remote query, worker/source execution,
Git checkout/registration, dependency setup or source integration occurs.

The caller supplies a pre-existing canonical private 0700 mirror root, trusted
local Git/flock runtime and independently captured controller repo identity. The
repo and Git common/main identities must still match. Approved controller
provenance must identify that captured checkout OR its independently recorded
canonical main repository; this permits a captured linked checkout within the
same approved repository, not a clone/path migration. Remote paths are only data
or equality checks, never local IO selectors. Mirror roots must be disjoint in
BOTH directions from source/main/common/worktree roots and any configured local
task/source state. Symlink aliases, mounts and any containing Git context refuse.

Each mirror has the distinct fixed name `checked-TASK-FINGERPRINT`, a new local
materialization UUID and recorded physical device/inode. A per-task kernel lock
under the local mirror root excludes concurrent cooperating materializations.
Duplicate or partial same-result roots never overwrite/resume; failure retains
partial data. A mirror is not a Git/SDK/task workspace and has no root task.json or
.git. It cannot pass the worker/revision/workspace validators. This is data-only
materialization, not an OS sandbox for somebody later choosing to execute source.

Files include complete result.json/origin.json (and previous.json for FIRST),
`baseline/` and `current/`, raw `artifact-<worker-name>` bytes when present, and
`checks/INDEX/{journal.json,outcome.json,intent.json,execution.json,result.json,
output.log}` as applicable. Missing artifacts stay absent with explicit presence
metadata/nulls in the validated envelope; NOT_RUN journals are explicit JSON null.
Full per-check logs are retained, never model-facing/truncated summaries alone.
Source symlinks are REGULAR target-byte files and executables have NO execute bits:
all files 0600, all directories 0700. Original Git file modes remain metadata only.
Everything is created via held directory FDs with no-follow/exclusive file opens;
unsafe links/modes/ownership/device changes refuse, not repair shared targets.

INITIAL baseline is the original controller snapshot (including inherited dirty
staged/unstaged/new-file data). FIRST baseline is INITIAL's final source snapshot,
NOT the original controller tree, so inherited initial changes do not become FIRST
changes. Only FIRST's own evidence supplies current check summaries/artifacts.
Current controller-source drift is reported explicitly UNCHANGED/DRIFTED after
before/after raw snapshots and identity checks, never auto-applied or reconciled.

All planned materialized files/dirs are checked against the independently
validated byte plan, using bounded streaming digests/no-follow/single-link and
stable FD/path metadata. Parent/child identities and fresh mount/Git-context guards
are rechecked. `review.json` is written/verified LAST: absence means interruption,
never acceptance. The completion metadata has a distinct
`remote-checked-review-mirror` kind, exact result/predecessor fingerprints, local
identity/materialization UUID, changes and every planned check's derived state,
raw-artifact presence/hash/size and `currentToResult` flag. It always reports
liveness UNVERIFIED, runnable false, accepted false, review/integration required.
Point-in-time repeated checks are NOT an atomic filesystem transaction; readers
must treat incomplete roots as unready and integration needs fresh explicit review.

Legacy no-check import/mirror cleanup continues refusing checked formats.
Materialization itself never deletes or resumes/overwrites. The separate explicit
LOCAL checked cleanup below does not enable remote deletion, native controller
materialization routes, publication or activation. The owner must retain complete
results/review evidence before any cleanup. Tests use actual local Git/fsync/locks/file identities and synthetic remote
evidence; INITIAL/FIRST baselines, full logs, mode/symlink inertness, original repo/
index preservation, root/mapping refusal, mutation/partial-write/corruption and
completion-marker behavior are model-free evidence, not native live readiness.

## Explicit LOCAL checked mirror cleanup

`checked-mirror-cleanup.mjs` adds `cleanupCheckedMirror` for only the exact inert
local INITIAL/FIRST copy. It is not remote task cleanup or source integration.
The caller must already have retained complete envelopes/origin/predecessor and
needed reports/check logs, reviewed/used or discarded them, and established all
foreground mirror readers/writers idle. No main/source/session/operational data
belongs inside disposable mirror storage. No automatic sweep, archive, expiry,
worker retry or background/provider action is installed.

The import acknowledgement now includes `mirrorIdentity={device,inode,
materialization,reviewSha256}`. The new digest is of the exact pretty review.json
bytes verified at creation, not a hash learned later from the deletion directory.
Cleanup REQUIRES that independently retained four-field identity, disposition
(used/discarded) and bounded summary. Old three-field identities refuse; there
is no implicit adoption/enrollment of unacknowledged or partial imports. The
controller must retain this identity outside the mirror before requesting removal.

All inputs are cloned before awaits and revalidated against independent expected
binding/origin/previous. Local root names are derived from validated task/result
IDs, never an unconstrained path list or a remote pathname. Origin/main/common/
worktree and configured local state/source roots are excluded in both directions;
real and projected symlinked-ancestor paths are checked even for missing leaves.
Declared `sessionFiles` and additional `protectedPaths` block disposal if inside
the target directly or through aliases, including not-yet-created files. Known
source/state aliases are not assumed disjoint merely because a path is missing.
No Git/source export, remote query, cgroup/Pueue check or worker command is needed:
local copy disposal is independent of remote liveness and later local source drift.

The same per-task LOCAL kernel lock excludes cooperating imports/readers/cleanups.
Root/parent ownership, 0700 mode, safe device/inode, canonical paths, mounted
payload/Git context and completion-byte digest are checked. The entire expected
file/directory plan is reconstructed from independently retained validated data,
not from untrusted review changes or a deletion inventory. Every existing file
must be expected regular 0600, same-device, single-link and byte/hash/stamp-stable;
directories must be expected private same-device directories. Symlinks/hardlinks,
changed bytes/modes/owners, copied/replaced roots and unknown operational files
refuse without following/chmodding/deleting shared targets. Remote task/source,
original repo/index/worktrees, canonical SDKs, controller intents and sessions
remain outside this operation.

Only after FULL validation (again after cancellation callbacks) does cleanup
exclusively fsync `checked-mirror-cleanup.json`. This transient closing witness
binds task/attempt/JOB nonce/result/origin/predecessor, the independently retained
identity/review digest and exact disposition/summary. It copies the validated
review projection so explicit same-intent continuation works even if review.json
has already been deleted. While closing, only MISSING expected entries are
permitted: extra/changed/aliased data or a different identity/intent still refuses.
No automatic retry, data repair or new generation takeover follows interruption.
INITIAL and FIRST mirrors remain separately disposable; FIRST continuation still
requires the independently retained predecessor even after previous.json or the
separate INITIAL mirror is gone.

Deletion re-verifies entries through held FDs before unlink/rmdir, syncs parent
directories, and checks cancellation/current root/session protections after
progress. Review/closing controls survive payload deletion until last. Unexpected
or reintroduced payload keeps the closing witness and refuses. After validating
that ONLY closing remains, it is removed immediately before final rmdir/fsync,
with no intervening callback. A process/storage failure in that last tiny window
may leave an empty root without a witness: it is inspect-only, NOT automatically
adopted/completed on retry. Success is returned only after rmdir/parent sync and
identity checks; target absence alone never fabricates an ACK. These are bounded
point observations, not an atomic filesystem transaction; foreground exclusivity
remains the caller's responsibility.

Tests exercise positive disposal, original/index/remote preservation, exact review
hash and identity/intent refusal, sessions/plans (including alias/dangling leaves),
changed/extra/link/mode payload refusal, copied-root refusal, before-intent abort,
explicit payload/review/predecessor-deleted subset continuation, closing corruption,
caller mutation and late callback/session/reintroduced-file refusal. Full FIRST
logs and predecessor-aware mirrors are removed only as local data; this is not
live remote cleanup qualification. The separately approved native candidate uses
one-shot dispatch; this local/raw API alone does not enable native deletion.

## Internal checked remote scratch cleanup

[Checked remote cleanup](remote-checked-cleanup.md) now defines separate raw
INITIAL/ONE FIRST cleanup and inspection APIs, requiring independently retained
complete result envelopes (and exact INITIAL predecessor for FIRST) on every
continuation. It validates complete original/role/approval evidence, CURRENT worker
and whole-host check-journal/scope idle, permanent fences and exact inventories.
Failed/stale/not-run checks can be disposed explicitly; INCOMPLETE outcomes and
uncertain admission/startup/liveness refuse. It preserves permanent journals and
all shared/controller/local state, deleting only the three original private roots.

A checked-specific kind/strict schema uses the existing recognized launch-blocking
cleanup filenames, never legacy format adoption. An immutable plan and durable
closing seal precede deletion; unsealed continuation requires full originals,
sealed continuation permits only explicit same-intent verified subsets. Full
source/log envelopes remain independently retained OUTSIDE the compact plan.
Shared deletion mechanics retain their default limits; only checked scratch-root
`build-output/` descendants gain a separate fixed 16 GiB allowance. Other combined
bytes remain capped at 256 MiB, entries at 100,000 and plan metadata at 64 MiB.
No unknown-data omission, marker repair, scope signalling, SDK/provider action,
source acceptance, automatic continuation or native transport is introduced.
See the linked contract for retained-proof, protected-path/mount and failure limits.

## Remaining lifecycle work

The native payload-4 candidate now connects INITIAL/FIRST preparation, admission,
complete result retention, inert review and guarded cleanup with independently
pinned profiles/source policy and operation-specific bounds. Model-free fake-SSH
coverage is not remote qualification. Compatible publication/pins, independently
reviewed remote policy/template/dependency preparation, activation and bounded
live checked qualification still require separate approvals. Hosted-model routes
and arbitrary chaining remain out of scope.

The foundation tests run with `node --test
extensions/delegate/test/remote-check-prepared.test.mjs`. They make no model,
network, setup, remote or build calls and do not establish deployment readiness.
