# Disposable delegated workers

Delegates are temporary execution workspaces, not a durable recovery/archive
system. The main agent owns design, acceptance and integration.

## Main-agent delegation policy

[`orchestrator-policy.md`](orchestrator-policy.md) defines when delegation is
worthwhile: focused summaries, better model fit, separable parallel work, isolated
task guidance and independent examination. More agents are not inherently better;
coordination and verification costs matter.

It also supplies a provisional model/effort hierarchy: Opus/Sol for substantial
reasoning and unresolved design, Sonnet or a mid-tier coding model for ordinary
features, and validated cheaper/local models for bounded mechanical work.
Capability and effort are separate choices; exact catalogue routes and operator
restrictions take precedence. This is advisory prompt guidance, not a new runtime
router or a claim that benchmarks establish one universally best model. Jev
integration is deferred. Evaluate changes against representative worker tasks,
including review/correction effort and time/cost per accepted result.

The extension loads this file once per extension load and contributes a structured
`delegate_orchestration` system-prompt section before each run where `delegate_task`
is selected and not hidden. Other prompt sections are preserved; disabling/hiding
the tool removes this section. Reload the extension to pick up policy edits.
An explicitly forced full system prompt remains authoritative; this extension does
not replace it. The policy grants no additional permissions or execution modes.
`source-review` now enforces read-only source tools, not OS filesystem isolation.
Under default v1, network and HOME credential isolation are not provided; discovery
reports these limits explicitly. [Opt-in v2](environment-contract-v2.md) defines
OS allowlisting, offline checks and access-only leases. It requires separate
operator preparation and deployment; loading source does not enable it.
See [the v1 contract](environment-contract.md) for unchanged default behaviour.

[`policy.md`](policy.md) remains the separate worker prompt for both Pi and Claude.
It is unchanged by the main-agent policy and is not replaced by it.

## Structured task briefs

The invoker writes an adaptable Markdown brief inside the existing `brief` string
for both `delegate_task` and `delegate_revise`; there are no new mandatory API
fields or heading validators. The template in
[`orchestrator-policy.md`](orchestrator-policy.md#preparing-the-launch-prompt)
covers goal, scope/exclusions, context, settled/open decisions, guidance to read,
acceptance/verification and expected report. Combine or omit inapplicable sections.

The launcher supplies shared worker rules automatically. The delegate reads
referenced repository/language/framework guidance in its own environment; the
invoker must ensure references are accessible or include secret-free excerpts.
Do not assume the delegate inherits the main or previous worker conversation.
Model, thinking, environment, verification profile and executable checks remain
separate tool arguments, and the brief must agree with that actual plan (frozen for follow-ups).
A request not to edit is still an instruction, not an enforced read-only mode.

## How to use delegates

1. Define bounded work, decided interfaces, acceptance criteria and needed checks.
2. Discover an environment with `delegate_environments` and an exact model/effort
   with `delegate_models`; start `delegate_task` with an explicit environment.
3. Wait for completion. Do not edit/check the workspace while its worker owns it.
4. Collect with `delegate_review`. Read the full tracked patch, every new file,
   relevant context and current check evidence. Report your own verdict; a worker
   report or exit zero is not acceptance. Do not delegate review to the user.
5. If needed, explicitly request a fresh follow-up with `delegate_revise`.
6. Apply useful changes to the parent checkout, reconciling source drift, or
   explicitly discard the result. Keep the needed summary/evidence in the main
   session. Integration/publication retain the repository's approval rules.
7. Call `delegate_cleanup` with the explicit used/discarded disposition and summary.
   The workspace, ref, build output and task-local temporary records go away without
   a separate user confirmation or UI. This final cleanup is included in normal
   authorized delegation; worker exit alone never triggers removal.
   **No archive is made. There is no enrollment, expiry or later disposal step.**

Do not put irreplaceable data, real operational plans/approved sets/Trash journals
or unknown provider-outcome evidence in disposable scratch. Preserve those outside
this operation; delegation grants no provider action or unknown-outcome retry.

## Six tools

- `delegate_environments {}` discovers the operator-provided environments, source
  capabilities, approved verification profiles and actual isolation limitations.
- `delegate_models {backend?, provider?, query?, offset?, limit?}` discovers routes
  without model/auth calls. Catalogue presence is not worker readiness.
- `delegate_task {repo, brief, model, thinking, environment, profile?, checks, backend?}`
  creates an isolated sibling worktree and submits one fresh worker through Pueue.
  Choose `source-review`, `implementation` or `implementation-checked`. Only the
  last accepts/requires an approved verification profile; others need `checks: []`
  and no profile. There is no default environment or fallback.
- `delegate_review {task?, openDiff?}` lists disposable workspaces or collects an
  idle workspace's current result. `openDiff` is optional; review is the main
  agent's responsibility, not an extra mandatory human approval step.
- `delegate_revise {task, expectedNonce, expectedFingerprint, brief, model,
  thinking, backend?}` explicitly starts a new attempt in the SAME idle worktree
  and build directory with its frozen environment and checks/profile. It can follow failed work;
  it is never an automatic retry or Claude `--resume`. Stale nonces/fingerprints
  and current live/uncertain jobs refuse another submission.
- `delegate_cleanup {task, disposition?, summary?}` inspects an idle workspace
  without the optional fields. Supplying `disposition: "used"|"discarded"` and a
  short summary requests removal without a separate user confirmation or UI.
  The main agent must already have reviewed/applied or discarded the result,
  retained everything it needs and established that foreground/build users are idle.
  Legacy/manual cleanup and anything outside the exact disposable workspace still
  require separate explicit authorization. A compact outcome is appended to the
  receiving main session; task-local records are disposable.

## Orphans

A disposable workspace is not reserved forever to its original spawning session.
If that agent has gone away, another may inspect it, continue in the foreground,
request a fresh follow-up, or discard it. No adoption, custody transfer, session
ancestry reconstruction or special recovery tool is required. Original owner
metadata is descriptive, not authority over future work.

**Parent death is not worker death.** Current Pueue jobs (including queued and
unknown jobs), scoped worker descendants and a kernel task lock guard operations.
A lost admission reply is not permission to submit again: the adapter privately
extracts UUID references from current job commands so a queued/running worker can
still be found without exposing those commands or reading its owner's transcript.
No absence/KILLED observation is presented as historical completion proof.

A main agent may also have foreground commands or external build servers outside
worker containment. Ensure those users are idle before cleanup. The tool does not
stop processes and does not scan unrelated desktop/container PIDs. Unknown current
worker liveness remains a blocker, not a reason to guess or retry until lucky.

## Execution and source boundaries

- Anthropic selections use Claude Code only. Local/OpenAI selections use Pi only.
  Use an exact catalogue ID; no fuzzy selection or silent model/provider fallback.
- Set thinking explicitly. Claude effort is `low/medium/high/xhigh/max`; Pi supports
  `off/minimal/low/medium/high/xhigh/max`, subject to configured model policy.
- Reserve local GMKtec models for small, well-specified mechanical slices. Choose
  a stronger route explicitly for complex multi-file reasoning/policy alignment.
- Preparation snapshots staged/unstaged source and nonignored new files using a
  private temporary Git index. The parent's branch/index/files are not changed.
  Dirty baselines are internal snapshot commits, not commits on the parent branch.
  Ignored caches are not copied; tracked ignored additions are preserved.
- Review compares against that baseline, so inherited parent changes do not become
  worker work. Foreground continuation commits are included in review/fingerprints.
  Conflicts, sparse/assume-unchanged entries, submodules and oversized snapshots
  fail rather than silently omitting source (10,000 paths / 64 MiB source bound).
- Pi workers have read/search/edit/write and planned-check tools, not shell, Git,
  publication, Pueue or delegation tools. Three cumulative unavailable-tool calls
  stop a Pi attempt and retain its partial result for inspection. No retry follows.
- Claude runs a restricted fresh CLI with a private stdio MCP exposing equivalent
  source/check operations. Hooks, other tools/MCP and session persistence are off;
  no extra HOME transcript is retained. Output/report/checks live in task scratch.
- Source write guards reject traversal, Git/agent configuration and external
  symlinks. Check commands are explicitly configured, frozen and invoked as literal
  argv. No model-selected shell or implicit SDK bootstrap is provided. The deployed
  Bazel profiles use `--batch` so checks do not leave persistent servers holding
  task output directories or worker scopes alive.
- Environment-specific launchers and PATHs are frozen per task. A changed/missing
  descriptor blocks workers, tools, checks and follow-ups; legacy tasks are not
  silently upgraded. Inspection and cleanup still work.
- V1 provides capability boundaries, **not an OS sandbox**. Trusted check commands
  and HOME-based worker authentication still run as the local user. Do not escape
  the scope or enlist external mutable services without independent lifecycle care.

## Current-state cleanup, not historical lifecycle proofs

Each disposable task binds its private state directory, registered worktree,
branch and canonical local Git repository. A clone, alias, changed repository,
locked/reused ref, mount crossing or unsupported entry is not silently accepted.

Workers/checks hold shared kernel task locks; main-agent task mutations and cleanup
hold the exclusive lock. Workers wait for submission metadata to finish; cleanup
fails promptly if busy. Small zero-content lock files live outside task directories
so deleting a workspace cannot replace its lock underneath a competing caller.

Dedicated cgroup-v2 scopes cover worker/check descendants. Current empty/removed
scopes permit handoff; a genuine later boot does not make old workers survive, but
any current same-name populated scope still blocks. No original terminal review,
old Pueue numeric identity, custody receipt or global PID snapshot is required.

Cleanup rechecks current liveness/source/repository immediately before removal.
It removes only the registered worktree and unchanged ref, then deletes task-local contents
through held directory descriptors. User-owned read-only build-output directories
receive owner access through those held descriptors so Bazel outputs can be removed.
Symlinks are unlinked, never traversed or chmodded into shared SDK/cache targets.
Main/originating sessions remain outside this scope.
There is no archive-size limit because nothing is copied into an archive.

Interrupted cleanup retains the current manifest with a closing flag until the
final removal step. Cooperating writers reject a closing workspace. Inspect a failure;
an explicitly requested cleanup can finish remaining paths through the same API.
There is no permanent one-shot disposal claim, automatic retry, provider action,
background retention runner or global task-directory sweep.

## Execution-host affinity (foundation)

New tasks freeze an `executionHost` descriptor containing a version, display/routing
ID and SHA256 of the execution machine's `/etc/machine-id`. The optional runtime
`executionHostId` gives that host a stable operator name; otherwise its hostname
is used. This is distinct from the model provider/backend and is not an endpoint,
credential or cryptographic host authentication mechanism. SSH must independently
verify host keys; cloned machine IDs must not be used for separate execution hosts.

Trusted host adapters reject foreign-machine tasks before launching, interpreting
cgroup/boot evidence, revising, reviewing or deleting them. The machine check is
outside worker/check namespaces, which need not expose the host machine-id.
Same-machine renaming without an explicit runtime name preserves access; changing
an explicitly configured host ID blocks reuse pending operator investigation.
Existing tasks without the descriptor retain their old local-only behaviour;
installation neither relabels nor migrates them. Do not copy legacy manifests to
another host or infer that they have remote affinity protection.

Keep related work on its original host/workspace to reuse source and caches.
Unavailable hosts block work; they never authorize local fallback or replay.
Results collected for local review are not a workspace migration.

**Remote execution is not configured by default.** The opt-in
[source-review vertical workflow](remote-source-review.md) now connects INITIAL
source-review discovery/submission/status/logs/collection/review/two-sided cleanup
to the tools through a separate authenticated fixed-command SSH payload protocol.
It requires explicit private controller/host approvals and independently prepared
remote v2 runtime/auth; none is installed or live-verified by these changes.
Omitting executionHost preserves local behavior; remote failures never fall back.
Checks, edits, remote revisions and reconciliation are not exposed by that protocol-1 path.
A separately approved [payload protocol 2](remote-initial-execution.md) adds INITIAL
writable no-check implementation using the same lifecycle tools. Existing
source-review approvals remain read-only; protocol 2 needs its own runtime/policy
and compatible deployment/live verification. A separately approved [payload protocol 3](remote-first-execution.md) adds ONE
FIRST same-host no-check follow-up with explicit revisionLimit=1. It reuses the
existing host guards and independently accounts for both local mirrors. Arbitrary
chaining remains unsupported. A distinct [payload-4 checked candidate](remote-checked-execution.md)
now connects checked INITIAL/ONE FIRST, complete local result retention, inert
review and one-shot remote cleanup. It requires independently pinned remote
profiles/templates/source policy and separate publication, preparation/approval,
activation and live qualification; it does not upgrade the installed runtime.
[Paperclip design notes](paperclip-design-notes.md) describe
relevant identity/evidence/observability concepts, not a runtime dependency.
A separate source-only
[read-only host protocol pilot](host-protocol.md) version 3 implements
describe/status/log, initial/revision admission inspection and explicit receipt-bound
`admission-log` through a fixed SSH client, without installing an endpoint or
enabling submission. Versions 1/2 refuse; client/runner/operator metadata need a
deliberately compatible publication/pin update, never automatic fallback. This
read-only protocol is not silently widened for the separate source-review payload
endpoint. A separate [internal one-shot admission pilot](admission.md) adds fsynced
claims, shared two-slot grouping and runtime/plan seals for existing v2 workspaces,
but no SSH submit/recovery mutation or live opt-in. Its inspector
reports durable milestones independently from current queue phase; incomplete
transactions deliberately block handoff without automatic repair or replay.
[Bounded source/preparation APIs](source-transfer.md) now export exact raw baselines
and import them into dedicated host-local repositories, with permanent task/nonce
fences and inspect-only crash evidence. The internal [result-transfer
pilot](result-transfer.md) exports fully admitted initial no-check task results
into inert local review mirrors, with independent origin mapping and source drift
checks. It is not a runnable workspace or integration authority.
[Explicit local mirror cleanup](mirror-cleanup.md) validates retained result bytes,
independent materialization identity and shared local locks; it never deletes remote
source/task state. A separate [internal remote cleanup pilot](remote-cleanup.md)
owns initial tasks' private repositories/worktrees/scratch, retaining closing
bindings for explicit interrupted completion and permanent preparation/nonce fences.
An internal [first-revision preparation pilot](remote-revision.md) now records a
candidate without rewriting the sealed initial task or admitting another worker.
Its permanent claim blocks old launch/handoff/cleanup, including after scratch loss.
A separate internal [first-revision admission pilot](remote-revision-admission.md)
now binds one new queue nonce/receipt and exact-attempt worker authorization without
rewriting initial state. The separate internal [first-revision result API](remote-revision-result.md)
now exports complete first revisions with independently retained predecessor
bindings and revision-relative inert local mirrors/cleanup. Separate internal
[first-revision remote cleanup](remote-revision-cleanup.md) now validates both
attempts' complete proof, permanent claims/fences and current scopes through
explicit sealed subset removal. Subsequent chaining, complete mutation/source/
result/cleanup transport for FIRST revisions and approved remote operator views
remain unsupported. Only the separate INITIAL source-review path has tool/payload
wiring; no remote revision execution tool or check-bearing lifecycle is exposed.
An internal [local controller intent pilot](controller-intent.md) now persists
exact original source/origin, separate host/endpoint bindings and preallocated
nonces OUTSIDE disposable roots, with separately fenced preparation and
[initial admission callbacks](controller-admission.md). Admission requires the
complete unchanged preparation prefix and host raw-source checks; no duplicate
add/enqueue follows lost replies. Separate [INITIAL result retention/local review](controller-result.md)
now retains the full independently bound envelope and explicitly materializes inert
mirrors through separate permanent fences; neither is acceptance or cleanup authority.
[FIRST-revision controller intent/preparation](controller-revision.md) now freezes
one candidate against that retained initial result and separately fences its
preparation callback, without new source transfer. Separate [revision admission](controller-revision-admission.md)
now sends only its reserved JOB nonce after complete recorded preparation through
an independent permanent fence. Separate [revision result/review](controller-revision-result.md)
now retains complete current evidence against the independent initial predecessor
and explicitly materializes inert local mirrors. No SSH mutation adapter is
installed. Separate [controller LOCAL mirror cleanup](controller-mirror-cleanup.md)
now journals exact identity/disposition and reuses current content/inode guards
with explicit same-intent subset completion, without permanent local disposal
claims or remote authority. Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md)
now retains independently bound INITIAL/FIRST one-shot send/reply records; lost
replies never authorize resend, and controller-side remote subset continuation
is not exposed. The separate INITIAL source-review vertical adapter supplies
fixed-command authenticated payload/cleanup transport and tool integration.
Remote runtime approval, compatible deployment and live gates remain; broader
implementation/check/revision workflows are not enabled.
Unsupported control paths (including `.agents`) refuse rather than being omitted.
See [the remote execution design](remote-execution.md) for remaining gates; an SSH
environment launcher alone cannot implement them safely.

## Storage and deployment

Source: `<repo>.worktrees/delegate-<initiator-label>-<UUID>`.
Scratch: `<runtime.state>/<UUID>` with current v2 `task.json`, per-attempt brief,
result/report/check/log/session files and `build-output/`. Follow-ups keep their
separate attempt files under `revisions/` until the whole workspace is cleaned.
Main/originating external sessions and Pueue's own backend history are not deleted.

The operator supplies `PI_DELEGATE_RUNTIME`: absolute trusted `git`, `node`, `pi`,
`flock`, `ssh`, `home`, `state`, `launcher`, an explicit absolute-component `path`,
`revisionProtocol: 1`, `containmentProtocol: 1`, `disposableProtocol: 1`,
`systemdRun`, optional `claude`, named verification `profiles`, and
`environmentProtocol: 1` / `environments` implementing
[the versioned environment interface](environment-contract.md).
Profiles contain an absolute `command` and literal `args` with one standalone
`{targets}` and optional `{worktree}`, `{outputBase}`, `{kind}` placeholders.
`piModelPolicy` optionally maps exact Pi provider/model IDs to allowed thinking
levels; configured empty provider maps disable those providers. Claude catalogue
entries use exact native `claude-*` models and `backend: "claude"`.

Materialize `launch.sh` with the trusted Bash/state/flock/node paths and runner
`scope.mjs`. Six shared worker slots and one heavy-check lock bound cooperating
execution; Pueue session groups separately have three slots. No extra daemon or
watcher is started by loading this extension. Explicit publication/activation and
fresh Pi sessions are required to deploy changes.

An optional runtime `workerSlice` (for example `pi-delegates.slice`) explicitly
places attempt scopes in the operator's aggregate user resource slice. The default
omits `--slice`, preserving existing local scope placement. This is needed for
remote resource accounting: containing only the queue daemon does not contain
scopes subsequently launched through the user systemd manager. The operator must
verify actual scope membership/limits after deployment; scope argv tests alone do
not establish live containment. This does not move inference into that budget.

Installing this version does not rewrite or delete historical v1 manifests,
claims, archives, sessions or existing enrollment records. Old immutable workers
keep their original code/runtime. The new cleanup deliberately does not reinterpret
legacy lifecycle data as v2 disposable scratch. Inspect/reuse legacy source
through ordinary foreground tools; separately approved legacy cache cleanup must
preserve protected records and shared targets. No backwards-compatibility lifecycle
framework is retained in this package.

## Verification

Run `npm run check` at the package root (Node 24+, Linux/Git/Bash/flock). Tests use
synthetic repositories, fake worker/backend executables, kernel locks and Pi's
actual loader. They cover dirty snapshots, model routing, frozen checks, streaming,
orphan use, active/uncertain writers, one-step removal, shared-target/session
preservation, no-UI cleanup, handoff validation, stale-state fencing and interrupted
cleanup. No real model, daemon, retained task deletion, SDK bootstrap or system
activation is involved.
