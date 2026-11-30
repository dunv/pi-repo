# Internal remote result and inert review-mirror pilot

**Not an available remote executor or SSH collect endpoint.** `result-transfer.mjs`
adds source APIs and model-free fixtures only. No model-facing host selection,
source pin, service, authentication, isolation approval or installed protocol is
changed. The read-only SSH protocol remains at its existing 8 KiB request / 1 MiB
response limits. These payloads must not be sent over it implicitly.

## Supported lifecycle

Only the current initial v2, remote-prepared and fully admission-recorded task,
with no checks/profile or revisions, is supported. Existing preparation/admission
bindings, runtime bytes, host affinity, registered worktree identity, task locks,
current backend and scope idle gates remain authoritative on the execution host.
Incomplete transactions block collection, even if a queue row is terminal/absent.
No marker repair, repeat admission, workload retry or fallback is introduced.
A [pending first-revision preparation claim](remote-revision.md) also blocks this
initial-result path, even if its payload directory was removed. It must not be
misrepresented as another initial attempt's completion or ignored to collect stale
initial reports; revision result support is still a separate gate.

`exportRemoteResult(runtimePath, {task, expectedHost, expectedNonce}, {observe,
guard?})` holds the exclusive host task lock through export and revalidation.
The observer is the trusted host backend adapter, never request-selected code.
It must return the complete current namespace/task inventory. Duplicate matching
labels, a changed backend ID or missing task reference refuse. Active/uncertain
jobs and missing stopped-scope evidence refuse through existing lifecycle gates.
Current ABSENT/KILLED are evidence states, not fabricated exit codes or proof of
historical success. External foreground/build users still need to be established
idle by the caller; this API does not terminate them or scan unrelated processes.

Collection includes:

- task, null initial attempt, admission nonce and frozen execution-host identity;
- original transport fingerprint/HEAD/baseline tree and deterministic prepared base;
- the current original-byte source snapshot: current HEAD commit/tree plus final
  tracked/nonignored-new files, including binary/deleted/mode/symlink results;
- a separately named core `verificationFingerprint`, never relabelled as a source
  transport identity or local repository identity;
- current projected backend status, with an exit code only for observed EXITED;
- full `report.md`, `result.json`, `claude-result.json` bytes, individually absent
  as JSON null when missing; a canonical SHA256 seal over the complete envelope.

Reports are never tailed/truncated. Each artifact is bounded to 1 MiB, total 3 MiB;
unsafe, hardlinked, nonprivate, oversized or concurrently changing files refuse.
Raw base64 and SHA256 preserve non-UTF8 bytes. Artifact content, including a worker's
own `accepted` field or claimed checks, is **untrusted report data**, not acceptance.
Worker stream logs, session files, raw backend commands, credentials and arbitrary
scratch files are not included. They are not implicitly result source dependencies.
A future managed-task log endpoint remains separate.

Source and artifacts are recaptured and compared, the current manifest and runtime
are rechecked, and current idle/registration gates rerun before returning. This
protects cooperating writers and detects ordinary concurrent changes, not a hostile
host owner, compromised kernel or changes after the lock is released. Backend
status records the observed query, not an irrevocable terminal history assertion.

All [source-transfer limits and control-path refusals](source-transfer.md) apply.
In particular HEAD+final trees count toward the combined 10,000-entry/64 MiB limits;
a large valid preparation may therefore still be too large to export after HEAD
changes. Refuse rather than silently omit source or broaden limits. Result-envelope
limit is 101 MiB (96 MiB source envelope plus 5 MiB for base64 artifacts/metadata).
Committed final content and current HEAD identity are included, but intermediate
commit ancestry is not: this is content review, not a history-preserving merge.

Checks/revisions are intentionally unsupported until their remote admission and
lifecycle contracts exist. Any `check-*` or `revisions` entry refuses, rather than
exporting a partial check set. No check success is inferred from reports. This
pilot cannot collect implementation-checked tasks or claim full future lifecycle
coverage.

## Controller validation and origin mapping

Before submitting preparation, retain the exact `exportSourceSnapshot` payload
and a controller-local `resultOriginIdentity(repo, runtime)` result. The latter
binds the local checkout device/inode and canonical common-Git/main identities.
Persist the task/nonce/host and prepared-base handle separately, before later
mutating requests. This pilot does not yet implement controller persistence or
submission; callers must not reconstruct those trusted expectations from a result.

`validateRemoteResult(envelope, {binding, origin})` is pure. Binding is exactly
`{task, attempt: null, nonce, host, sourceFingerprint, sourceHead, sourceTree, base}`.
It verifies this independently retained binding, exact original transport snapshot,
deterministic prepared base, source/object/path/link bounds, artifact digests,
canonical envelope seal and terminal/absent status projection. Unexpected keys,
wrong attempts/hosts/nonces, missing fields and tampering refuse. The hash is an
integrity/binding check, not a substitute for authenticated transport or trusted
host-side lifecycle checks. Validation alone grants no integration/cleanup authority.

## Inert local mirror

`importRemoteResult(envelope, {binding, origin, repo, originIdentity, runtime,
mirrorRoot})` validates and copies all input data before materialization. The
operator supplies a pre-existing canonical private mirror root, outside repository,
worktree, state and configured remote-source roots. It rejects Git-discovery
ancestry, symlink roots and payload mounts. No remote pathname selects local
storage. Import and [local mirror cleanup](mirror-cleanup.md) share an exclusive
per-task kernel lock under `<mirrorRoot>/.locks`; trusted local runtime must
include the absolute `flock` executable. The original controller-local repository
identity is checked before and after import; ordinary source drift is reported
explicitly, not overwritten.

Each import creates `<mirrorRoot>/<task>-<result-fingerprint>` exclusively:

- `result.json` and `origin.json`: canonical envelope and original source snapshot;
- `baseline/` and `current/`: original final baseline and result final bytes;
- `artifact-*`: exact supported report artifacts when present;
- `review.json`: written last, listing exact added/modified/deleted/mode/link
  changes relative to the inherited dirty baseline, origin mapping, source drift
  and a fresh local materialization UUID.

Import returns `mirrorIdentity: {device, inode, materialization}` for that exact
local materialization. Retain it independently with the controller handle; the
UUID prevents a later same-result import or reused inode accepting an old cleanup
request. The mirror is never a remote execution identity.

Writes use held no-follow directory descriptors and exclusive private files.
**No Git repository, worker runtime or executable bits are installed.** Symlinks
are regular files containing their target bytes; executable/link modes remain in
manifests. Thus review must use manifests for mode/link interpretation. Files are
0600 and directories 0700. This is inert review storage, not an OS prohibition
against a user deliberately invoking an interpreter on its content. Do not execute,
evaluate, install dependencies from, or register a mirror as a worker workspace.

Mirror creation never modifies the originating checkout/index/objects/branch. A
DRIFTED origin still permits isolated review, but explicit integration must freshly
reconcile its current identity/source; an old UNCHANGED observation is not merge
permission. Results always retain `accepted: false` and require review/integration.
A raw worker report cannot override this.

Same-result import refuses if its directory already exists, including an incomplete
prior import. Errors leave partial mirrors for inspection; absence of `review.json`
means no completed review materialization. No overwrite, import-resume, sweep or
remote cleanup is added. [Explicit local mirror cleanup](mirror-cleanup.md) now
validates exact retained content and the independent local identity; it does not
handle incomplete imports or imply remote deletion. The separate [remote cleanup
pilot](remote-cleanup.md) revalidates the host-owned initial workspace and current
idle state independently; import success cannot authorize deleting remote evidence.
Revisions, check-bearing lifecycle and authenticated controller transport remain
implementation gates.

## Verification

`test/result-transfer.test.mjs` uses real temporary repositories, file sync and
locks with a fake backend. It covers committed and dirty results, inherited dirty
baselines, binary/new/deleted/mode/link files, full reports, missing artifacts,
origin drift/identity mismatch, hostile payload/binding failures, busy/uncertain
workers, incomplete admission/runtime drift, source/report instability, and guarded
mirror placement/duplicate partial imports. No live worker, SSH, model, daemon,
Nix/bootstrap or deployment is involved. Run the package `npm run check` with Node
24 to include these tests and the existing lifecycle regression suite.
