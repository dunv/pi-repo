# Remote source-review vertical workflow

The package now connects **discovery -> exact source preparation -> admission ->
status/logs -> result collection/local review -> separate remote/local cleanup**
through one fixed-command authenticated SSH transport and the existing delegate
tools. Model-free tests exercise the complete path, including the actual Pi tool
entry points, fake SSH processes and real temporary host lifecycle APIs.

**Source changes alone do not install or activate this workflow.** No operator
configuration, endpoint, remote policy/auth runtime, SSH key or source pin is
installed by these source changes. Deployment/live evidence belongs in the owning
Nix repositories' runbooks; it does not certify later source revisions.
Local tools remain the default. Missing/disabled/changed approval refuses a remote
selection; it never creates a local worker as fallback. Discovery is not live
model/auth/resource readiness. Enable only under separately reviewed remote v2
preparation and explicitly approved bounded live verification.

The separately approved [INITIAL no-check protocol-2 workflow](remote-initial-execution.md)
adds writable implementation. It does not widen protocol 1 or upgrade its approved
runtimes/tasks. This document describes the unchanged protocol-1 boundary.

## Intentionally small supported workflow

- One INITIAL v2 **source-review** worker, with no edits, checks or profiles.
- Exact explicit remote model/backend/thinking route; independent execution host.
- Dedicated remote Pueue/backend state and `pi-delegates.slice`, unchanged host
  admission/containment/liveness guards. No local proxy Pueue job.
- Complete result retention and inert local review, not automatic integration.
- One remote cleanup send and separately guarded local mirror cleanup. Durable
  controller evidence stays outside disposable roots.

Remote implementation, checks, revision execution/chaining, source-policy
relaxation and cleanup reconciliation/subset redispatch are NOT part of this
milestone. A remote handle passed to delegate_revise refuses rather than creating
a local follow-up. Keep the existing host/workspace for future explicitly
supported revisions; failure is not migration permission.

## Named main sessions and pre-dispatch failures

`owner.session` is descriptive metadata, not a transaction UUID or a custody
check. `owner.mjs` accepts bounded Pi session IDs: 1–256 ASCII letters/digits,
`-`, `_`, `.`, starting and ending alphanumerically. This includes Taskboard's
`tb-...-explain` IDs as well as ordinary UUID sessions. The optional name retains
its 80-character/no-C0-or-DEL bound. Local session-file paths are never sent.
Task, request, preparation/admission nonce and revision identities remain UUIDs;
no replay, source, isolation or cleanup guard is relaxed.

The controller, host preparer and cleanup-plan validator share this validator. The high-level tool
rejects malformed owner metadata **before handshake, task allocation or source
export**, with `INVALID_OWNER_BEFORE_SUBMISSION`. The real-tool fixture runs the
complete remote lifecycle with an actual persistent SDK SessionManager using a
Taskboard-named ID, not only a stub or a synthetic UUID owner.

A local source/preparation or intent-handoff failure before entering preparation
dispatch reports that no remote preparation/admission was attempted **by that
call**, preserving the allocated handle and any local records. It does not claim
that a bundle exists or that the task has no historical remote state. Once
preparation dispatch is entered, errors remain conservatively unknown even if
that function may have refused before sending. Lost replies never become a safe
retry, marker repair, new UUID or local fallback. No automatic replay is added.

The original native-session failure `71824aec-c236-4dc9-86c2-8d0463bdcd80`
exposed the UUID-only owner assumption before a controller intent was written.
It is not resumed/recreated by this fix. Compatible publication/pins, independently
reviewed remote policy and explicit deployment/live-test approvals remain required.

## Tool usage once explicitly provisioned/approved

The operator configures ONE source-review host through
`PI_DELEGATE_REMOTE_REVIEW=/absolute/private/controller.json` on the local main Pi.
Absent this variable, existing local tools and their model registry are unchanged.
There is no automatic config generation, host-key enrollment or credential setup.

```text
delegate_models       {executionHost: "gmkEvoX2"}
delegate_environments {executionHost: "gmkEvoX2"}
delegate_task         {executionHost: "gmkEvoX2", repo, brief,
                       model: EXACT_REMOTE_CATALOGUE_ID, thinking,
                       environment: "source-review", checks: []}
```

Remote discovery uses the remote approved environment routes and thinking policy,
NOT the development machine's model registry/auth. Claude IDs are exact
`claude-code/claude-*`; Pi IDs retain their full provider/model identity. No model,
auth probe, SDK provisioning or refresh occurs during discovery. Conflicting
backend overrides and unsupported routes/effort refuse.

Submission returns a **`remote-review:<UUID>`** handle, execution host, independent
job nonce and current admission inspection. An intent entry is appended to the
main session BEFORE dispatch. Errors after allocation include the handle for
inspection, not permission to call delegate_task again with a fresh UUID.

```text
delegate_review  {task: HANDLE, statusOnly: true}
delegate_review  {task: HANDLE, logs: true, offset?, limit?: 1..16384}
delegate_review  {task: HANDLE}
delegate_cleanup {task: HANDLE}                         # inspection only
delegate_cleanup {task: HANDLE, disposition, summary}   # explicit two-sided cleanup
```

There is no polling loop. Queued/running/uncertain reviews return current remote
inspection without claiming collection. Terminal backend evidence alone is not
stopped-descendant proof: the actual host collector still checks task locks,
current scopes/runtime/source/admission before exporting.

After complete collection, the controller retains the full validated envelope and
materializes the inert baseline/current/artifact/review files locally. The tool
returns bounded metadata and paths, not a 101 MiB model-facing source dump.
Reports/logs remain untrusted. Read all necessary result files and give an actual
review verdict. There is no automatic apply, commit, PR, acceptance or migration.

`openDiff` refuses for remote handles: inert mirrors are deliberately NOT Git
worktrees and must not enter worktree_panel_target, local revision or execution
validators. Retained result status and mirror handoff are explicitly historical,
never current existence/liveness proof. Repeated review reads retained evidence;
it does not recollect or recreate a missing/cleaned mirror. After local cleanup,
mirror file paths are withheld and mirrorState says CLEANUP_ACKNOWLEDGED (or
CLEANUP_UNKNOWN for an incomplete local cleanup); full envelopes remain retained.

Explicit cleanup requires completed result/review handoff and a used/discarded
summary after the main caller retained needed evidence and established foreground
users idle. The remote deletion response must match independently configured
remote roots and the exact result. Only after its acknowledgement does the same
explicit request perform local mirror cleanup through current content/inode/
materialization/session guards. Remote host protected session paths come from
its trusted config, never from controller-local session filenames.

A remote ACKNOWLEDGED reply can be read on a later explicit cleanup call without
resending it, allowing independent LOCAL interrupted cleanup to finish. Its
summary/disposition must remain identical. Lost remote replies or missing remote
completion markers remain unknown and block this combined removal path; mirrors
and all durable evidence stay retained. NO_PLAN/absent paths never manufacture a
successful historical deletion. No archive/sweeper/controller-journal cleanup is
introduced; storage reclamation and provider outcomes are not inferred.

## Separate wire protocol and fixed endpoint

`remote-review-protocol.mjs`, `remote-review-client.mjs` and
`remote-review-host.mjs` implement source-review payload **protocol 1**. This is
NOT read-only host protocol 3 or environment contract v1. The old protocol's six
operations and 8 KiB/1 MiB bounds are unchanged, with no version fallback.

The fixed remote wrapper runs only:

```text
/immutable/node /immutable/pi-repo/extensions/delegate/remote-review-host.mjs /private/operator.json
```

One request is JSON on stdin; one response is JSON on stdout. Source/brief/auth
never enter argv or a model-selected command. The wrapper and operator config
paths come only from trusted local config. SSH verifies existing host keys and
uses batch mode, no agent/forwarding/TTY/LocalCommand/control socket, one connection
attempt and an eight-second connection timeout. There is no automatic key setup,
provider retry or operation-timeout kill of remote workers.

Operations: describe, prepare, admit, preparation-status, status, log, collect,
inspect-cleanup and remote-cleanup. The endpoint accepts source-review preparation
only and independently refuses implementation task admission/collection/cleanup.
Read-only inspectors can retain uncertainty after scratch loss. There is no remote
shell, arbitrary executable/runtime/path selector, revision or check operation.

Every request binds a fresh requestId, operation, expected host, exact operator
contract, canonical payload SHA256 and payload. The contract binds source revision,
remote runtime SHA256, remote policy SHA256, configured remote source/state roots
and exact shared worker slice. Actual host identity and current runtime/policy
bytes must match before and after each operation. Source-revision metadata is an
operator declaration, not independent code attestation: the installed immutable
wrapper/source must be reviewed/pinned compatibly. Hash echoes are not authentication;
verified SSH is the authenticated channel. The runner has its SSH user's host
privileges; this narrow protocol is not a host sandbox.

Prepare payload remains bounded by the existing controller 97 MiB request plus
8 KiB framing; other requests are <=8 KiB. Collection responses are bounded by
the existing 101 MiB result envelope plus 8 KiB framing; other responses <=1 MiB.
Raw input/output is bounded before parsing. Existing source path/file/byte and
result/artifact limits are not widened. Large JSON travels as an object, not
shell text, unrestricted archives or a double-escaped unbounded string.

Controller send fences still persist BEFORE each single transport callback.
Lost replies, oversized/malformed output, source/pin/host drift and nonzero SSH
exit never resend. SSH zero means a delivered protocol response, not worker
completion. Incomplete preparation/admission remains INSPECT_ONLY; reconnect
queries cannot repair local acknowledgements or advance a transaction.

## Operator configuration contract (no automatic provisioning)

Both files are private user-owned JSON. These are SHAPES, not deployable approvals:
use independently reviewed real pins/paths/host identity. Never copy a local
preparation seal and call it remote approval. Do not copy canonical refresh tokens.

Local controller:

```text
{version: 1, enabled: true,
 controllerRoot: PRIVATE_DURABLE_ROOT_OUTSIDE_GIT_DISPOSABLE_AND_CACHE_ROOTS,
 mirrorRoot: PRIVATE_INERT_REVIEW_ROOT,
 protectedRoots: [KNOWN_LOCAL_DISPOSABLE_BUILD_AND_CACHE_ROOTS],
 transport: {ssh: ABSOLUTE_SSH, target: TRUSTED_SSH_ALIAS,
             runner: IMMUTABLE_FIXED_REMOTE_WRAPPER,
             operatorConfig: PRIVATE_REMOTE_OPERATOR_JSON,
             home: LOCAL_HOME, path: EXPLICIT_LOCAL_PATH,
             expectedHost: {version: 1, id, machineIdSha256}},
 executionContract: CONTRACT}
```

Remote fixed operator file:

```text
{protocol: 1, enabled: true, runtime: IMMUTABLE_REMOTE_RUNTIME_JSON,
 pueue: {binary, config, data, namespace, home, path},
 contract: CONTRACT, protectedSessionFiles: [KNOWN_REMOTE_SESSION_PATHS]}
```

Shared data-only CONTRACT:

```text
{protocol: 1, sourceRevision: EXACT_40_HEX_SOURCE_COMMIT,
 runtimeSha256: EXACT_REMOTE_RUNTIME_SHA256,
 policySha256: INDEPENDENTLY_APPROVED_REMOTE_V2_POLICY_SHA256,
 sourceRoot: REMOTE_PRIVATE_SOURCE_ROOT, stateRoot: REMOTE_PRIVATE_TASK_STATE_ROOT,
 workerSlice: "pi-delegates.slice"}
```

Runtime must already satisfy the existing remote preparation/admission, v2 policy,
source-review route and containment contracts. Exact immutable remote evidence/Git/
auth views, dedicated backend/group, two-worker budget and current slice membership
are still real provisioning/live-verification gates, not assertions these config
flags can prove. Existing chat/Ollama/CI services and their mutable control state
must remain untouched.

The contract is frozen into each controller intent's config hash. Changing pins,
roots, endpoint or host blocks old handles rather than reinterpreting them. Keep
matching immutable configuration/runtime for retained tasks; do not upgrade/reset
a backend with admitted or uncertain work. Controller configuration permits no
new credentials, model auth, SDK setup or deployment action.

Unsupported source controls (including tracked `.agents`), sparse/submodule/
conflicted sources and non-SHA-1 repositories still refuse. Do not omit guidance
or loosen transfer checks to make a smoke test pass. Choose a suitable explicitly
approved small source repository for the first live run.

## Dedicated no-auth operator and Nix integration

`remote-review-sandbox.py` is the dedicated x86_64 Linux/Bubblewrap operator for
INITIAL source-review through **Pi only**, `evo-x2/qwen3.8:27b`, thinking=medium,
using existing loopback Ollama `http://127.0.0.1:11434/v1`. It does not read/copy
canonical HOME credentials, implement Claude leases, refresh, set up SDKs or
provide checks/revisions. Unsupported routes/effort refuse, never switch model.

It requires the explicit v2 `environmentPurposes: ["source-review"]` runtime,
no profiles, exact policy/task/worker-launch data, current host identity and
private initial preparation/admission/control files. Host `run.mjs` independently
retains exact admission/source, kernel task lock and current scope checks before
invoking it. The launcher preserves that scope and never detaches a daemon.

Workers receive a private HOME and single no-auth model document, host model
network, RO source, sanitized selected-object private Git with highest-precedence
raw attributes, and exact task control/preparation/admission files overlaid RO.
The real state root/global claims/backend/other tasks, original main Git/config,
real HOME/SSH/auth and service filesystem sockets are not mounted. Trusted current
report/session/metrics output remains writable. This is not a host-network egress
allowlist; local TCP/abstract Unix risks and readable non-secret Nix store remain.

The `nixos-remote` module `hosts_lan/gmkEvoX2/pi-delegate-source-review.nix` exposes
an immutable candidate (policy, runtime, contract, endpoint, private config
preparer) only for an explicitly supplied compatible immutable pi-repo source.
Its enable flag stays false; it requires dedicated foundation enablement, reviewed
source revision and an independently supplied REMOTE policy SHA256 matching this
candidate. No default source fetch, site approval, credential or deployment is
introduced. Generated config templates remain data, with enabled=false while the
feature is disabled; private files are versioned by the whole template hash and
never overwritten/repaired on mismatch. The source-review worker/check slice
budget is the existing foundation's shared budget; actual remote membership is
still a live gate.

The separate `/etc/nixos/common/daniel/pi/remote-review.nix` controller module is
also disabled by default. It requires independently approved remote machine
identity, fixed SSH endpoint/operator path and exact contract, checks compatible
source presence, and prepares private versioned controller config/roots only upon
approved Home Manager activation. It sets PI_DELEGATE_REMOTE_REVIEW for fresh
sessions; it neither discovers/approves host keys/pins nor contacts the host.
Neither repository's production source pin or enable setting is changed here.

## Verification and rollout boundary

`test/remote-review{,-tools}.test.mjs` covers the entire module workflow and actual
Pi loader/tools through fake SSH + real temporary host preparation/admission/
result/cleanup. It includes queued/unknown/running/killed evidence, bounded logs,
source/host/pin/route rejection, lost prepare/admit/collect/cleanup replies,
historical cleaned mirrors, independent two-sided deletion and no local proxy or
fallback. Fixtures invoke no live worker/model/auth/provider/daemon or systemd.

After source verification, the next DELIVERY step is separately approved remote
v2 runtime/auth/evidence provisioning and compatible publication/pins, then bounded
live source-review smoke tests with actual cgroup/resource/service preservation
checks. Only those can establish that the intended workflow works on gmkEvoX2.
The broader implementation/check/revision task is not completed by these fixtures.

`test/remote-review-operator.test.mjs` adds explicit-purpose contract regressions,
six Python context/mount-plan/raw-Git fixtures and an opted-in REAL LOCAL namespace
probe using immutable PUBLIC synthetic Pi/runtime/policy files, not a model or
live task. It verifies RO source/control, private HOME/no inherited secret, hidden
original Git/claims/SSH/service socket paths, clean raw Git and the single no-auth
route. Run with `PI_TEST_REMOTE_REVIEW_NAMESPACE=1` and existing Node/Python/Git/
Bubblewrap/Nix tools; missing tools/namespaces fail, never bootstrap or fall back.
It does not establish remote scopes/budgets, live model/tool execution or gmkEvoX2
readiness. Nix module tests evaluate disabled and synthetic-enabled candidates
offline and exercise only temporary private-directory fixtures; their hashes and
enable overrides are NOT operator/production approvals.
