# Bounded source transfer and one-shot preparation (internal pilot)

**Not an available remote executor.** These are source APIs with model-free tests,
not an SSH upload/prepare endpoint. The separate [local controller intent pilot](controller-intent.md)
now persists original source/origin/host bindings before a one-shot preparation
callback, followed only explicitly by its separately fenced [initial admission
handoff](controller-admission.md). It installs no real transport. The [host protocol](host-protocol.md) still
version 3 accepts only six read-only operations and keeps `remoteExecution: false`.
No installed runtime opts in; no pin, policy approval, credential or service is
changed. Preparation never starts a worker, check, daemon or provider call.

## Source snapshot

`exportSourceSnapshot(canonicalRepoRoot, trustedRuntime)` in
`source-transfer.mjs` returns a version-1 canonical JSON-compatible manifest.
`validateSourceSnapshot(value)` validates and canonicalizes it before any import.
These default APIs remain source-v1/strict. An explicit independently approved
nonempty `{sourcePolicy}` selects the separate [inert checked source-v2
contract](inert-source-transfer.md); it never changes these defaults or enables
native checked transfer. Empty policy retains byte-identical version-1 hashes.
The Git object format is explicitly **SHA-1 only**, not silently converted.

The manifest contains:

- the original HEAD commit bytes/ID and its complete tree file manifest;
- the complete final working baseline, including staged/unstaged source and
  nonignored new files, tracked ignored additions, executable bits and symlinks;
- only the union of referenced blobs, with exact byte sizes, canonical base64,
  Git object IDs and SHA256 digests;
- `indexSha256`, hashing the expanded semantic stage/flag/index entries, so a
  staging-only change counts as source drift even if final working bytes match;
- `fingerprint`, SHA256 over canonical field/array order and the entire manifest
  content except the fingerprint itself.

The original index/staging layout is provenance, not a remote worker index. The
remote baseline is a clean commit containing the final working bytes. Staged
intermediate blob contents that are no longer final source are not transferred.
Inherited dirty changes therefore do not become worker changes on later review.

This fingerprint is a **different versioned identity from local `sourceSnapshot`**.
It binds both full trees, original commit, raw content and semantic index digest.
Future controller/result code must use this transport identity for remote tasks,
not substitute the local task fingerprint or pretend a remote repository inode
identifies the originating local checkout. The receiver verifies the payload; it
cannot independently attest the controller's original index digest or disclosure
approval. The controller must retain the originating repository mapping locally.

HEAD ancestors are not sent, nor are Git config, remotes, hooks, credentials,
alternates, reflogs, indexes, object packs or ignored caches. The HEAD commit does
include its original author/message/signature metadata and parent IDs: source
selection must be appropriate for disclosure to the explicitly approved host.
No extra blobs or unrelated history can be hidden in the payload.

Export uses read-only Git object/index queries and descriptor-based raw file
reads. It never calls add, checkout, filters, hooks, signing, Nix evaluation or
network commands. System/global Git configuration and fsmonitor are disabled.
Two captures must agree on HEAD, semantic index, discovered paths, content/modes
and file identity/timestamps. A changing source refuses rather than returning a
mixed snapshot or retrying automatically. This detects ordinary concurrent edits;
it is not atomic filesystem snapshotting or protection against a hostile owner
or compromised kernel/Git binary.

### Bounds and unsupported source

- 10,000 file entries **across both trees**; implicit tree nodes are also bounded
  to 10,000 per tree. A repeated blob still counts at every materialized path.
- 64 MiB total expanded HEAD + baseline bytes, including the original commit;
  the unique raw payload is bounded independently to 64 MiB too.
- 96 MiB serialized envelope; 1 MiB commit; 16 MiB Git metadata responses.
- UTF-8 relative paths, at most 1,024 bytes and 64 components. Invalid UTF-8,
  backslashes/control characters, duplicates, traversal and prefix collisions
  refuse, not normalize to some other filename. UTF-8 BOM characters are retained.
- Only ordinary user-owned, single-link files and internal symlinks. External or
  cyclic links, chained-link/dot-dot escapes, special files and special mode bits
  refuse. Import never follows a payload symlink when writing a file.
- Conflicted, sparse/skip-worktree, assume-unchanged, submodule and embedded-repo
  source refuses. A bounded nonignored directory walk also detects special files
  that Git's ordinary untracked listing silently omits; ignored caches are pruned.
- Git/agent control components `.git`, `.pi`, `.agents`, `.claude`, `.gitmodules`
  are unsupported (case-insensitively), including symlink targets. Root Git
  metadata is deliberately not source. **There is no silent exclusion of tracked
  guidance/control files**: repositories containing these source paths refuse.
  The separately versioned [inert checked-data allowance](inert-source-transfer.md)
  permits only three exact regular-file paths under independent checked approval,
  never symlink targets, guidance discovery or a global path relaxation.

These conservative limits mean not every repository is supported yet. Do not
loosen them or omit source just to make a preparation succeed.

## Dedicated remote preparation

`prepareRemoteSource(runtimePath, input, {namespace, guard?})` in
`remote-preparation.mjs` is an internal trusted-host API. `namespace` is supplied
by the configured host backend, never chosen from task source or request text.

Input has exactly `{task, nonce, expectedHost, source, plan, owner}`:

- task/nonce are full, preallocated UUIDs. This is a **preparation nonce**, not
  the later admission nonce. A controller must persist its intended identity and
  snapshot before sending a future mutating request.
- expectedHost must match actual execution-host identity; SSH host verification
  remains a separate future transport prerequisite.
- source is the complete validated snapshot above, copied into canonical internal
  data before asynchronous operations.
- plan is exactly `{environment, backend, model, thinking, brief, checks}`;
  source-review/implementation only, checks empty, no profile. Exact runtime route,
  effort and policy validation still apply. No free-form command/path is accepted.
- owner is `{session, name?}`. The session is descriptive Pi metadata: 1–256
  ASCII letters/digits/`-`/`_`/`.` with alphanumeric first/last characters, not
  necessarily a UUID (Taskboard uses named sessions). The optional name is at most
  80 characters without C0/DEL controls. The local main-session path is not a
  remote path and is never copied into the remote task manifest. This does not
  relax UUID requirements for tasks/nonces/namespaces or grant lifecycle authority.

Explicit runtime opt-ins are `remotePreparationProtocol: 1`,
`remoteAdmissionProtocol: 1`, environment v2, containment/disposable protocols and
`workerSlice`. `remoteSourceRoot` and `state` must already be canonical private
user-owned operator roots, disjoint from each other. This is dedicated mutable
control/source storage, not the existing chat/Ollama/CI state. Configuring a path
or slice name is not v2 preparation approval, model readiness or resource-limit
verification. Authentication and check profiles are outside this pilot.

### Replay fence and durable ordering

1. Validate/canonicalize the entire bounded payload, exact route/policy/host and
   roots. Acquire global admission lock then exclusive task lock (fail busy, no
   polling). Refuse any existing claim, task directory, private repository or
   associated worktree directory.
2. Sync root/lock directory entries and check cancellation before claiming.
   Exclusively create/fsync `.locks/prepare-<task>.json`, binding task, nonce,
   host and request hash. Reserve/fsync the permanent zero-content nonce fence.
3. Exclusively create the task directory and fsync `preparation-intent.json`,
   binding the claim, exact runtime path/byte hash, source fingerprint, original
   HEAD and baseline tree. Release the global lock, retaining the task lock.
4. Create a private repository at `<remoteSourceRoot>/<task>` with no templates,
   remotes or copied configuration. Write verified blobs/trees/HEAD directly as
   Git objects; mark original HEAD shallow. A deterministic internal snapshot
   commit parents HEAD if the final baseline differs. No ancestor objects arrive.
5. Materialize the original HEAD in the private main checkout. Persist the v2
   task/brief with actual remote repository identity, frozen host/environment/route
   and separate source provenance **before** creating its `--no-checkout` worktree
   at the normal `.worktrees` sibling. Write final baseline bytes/modes through
   held no-follow descriptors; build the index with read-tree, never add/checkout.
   Highest-precedence private attributes disable all clean/smudge, text, ident and
   working-tree encoding conversions, preserving raw bytes even with a transported
   `.gitattributes` file. A future approved v2 private Git view must preserve or
   equivalently enforce this raw-attribute override too; an unchanged local Git-view
   preparer/seal is not evidence of remote compatibility or approval.
6. Read back the whole worktree under the same raw-byte bounds; check branch/base and clean Git
   status. Recheck runtime bytes, sync the private Git/worktree/task trees, then
   exclusively fsync `preparation-complete.json`, binding intent and task hashes.
7. Return a compact `PREPARED`, `accepted: false`, `admissionRequired: true` handle.
   No queue action follows. A later explicit initial admission needs its own fresh
   nonce and the current worker-baseline fingerprint.

The two lock scopes are host-local. Filesystem durability assumes fsync is honored;
fixtures are not power-cut/storage certification. Trusted operator paths, Git and
runtime remain trusted; this preparer is not an OS sandbox for operator code.

The permanent task claim stores only IDs, host, request hash and timestamp, never
source/brief/report/credential bytes. It and nonce fences remain outside disposable
scratch after any future authorized cleanup. **Never prune/remove them to reuse
an ID or nonce.** A collision can burn a new task without preparing source.

## Inspection and incomplete transactions

`inspectPreparation(runtimePath, {task, expectedHost, nonce?})` is read-only apart
from the normal zero-content task-lock metadata. It recovers the nonce from the
claim and reports durable milestones separately from certainty:

| Durable evidence | Report | Permitted action |
|---|---|---|
| Claim only, including before nonce reservation | CLAIM_RECORDED / UNCERTAIN | Inspect/retain; no repeat prepare |
| Intent, partial objects/repository/worktree/manifest | INTENT_RECORDED / UNCERTAIN | Inspect/retain; no resume/recreate |
| Bound complete marker, task and nonce fence | PREPARATION_RECORDED / PREPARED | Historical preparation evidence only |
| Missing/corrupt/contradictory records | Error, not fabricated completion | Retain/investigate |

`nonceReserved` reports presence of the nonce fence, **not ownership or permission**
(e.g. a collision can leave an unrelated prior reservation). `runtimeMatches` is
null before intent and otherwise compares the exact current runtime path/bytes.
PREPARED does not prove source is still unchanged after a worker edits it, nor
worker completion, stopped descendants or readiness. Responses always retain
`accepted: false`, `recovery: "INSPECT_ONLY"`.

Every repeated prepare request is refused even with identical data. Reconnect by
inspection using the same host/task and recovered nonce, not mutation replay.
Absent state, lost replies, deleted scratch, reboot or unavailable storage never
authorize task recreation, nonce replacement, local fallback or record repair.
There is intentionally no resume/reconciliation mutation API.

Trusted host load/idle/worker/admission guards validate preparation records,
including the permanent claim even if the manifest annotation was removed.
Worktree validation additionally checks annotated prepared tasks within tool
adapters; ordinary worker views need no host preparation/lock metadata.
Admission/launch additionally require the frozen preparation runtime. A future
approved v2 worker view must expose the exact task's preparation receipts and
matching claim/nonce fence read-only where tool adapters need them (including
Claude MCP's worktree validator), never the general host state/lock directory.
The existing local operator does not provision that new view; absent evidence
fails closed. Neither its existing seal nor the fixtures approve remote execution. Prepared
source cannot launch without explicit one-shot admission. Existing local revision
helpers refuse these tasks. Ordinary disposable cleanup also refuses: it does not
own the new per-task main repository and must not remove just a worktree/manifest
while leaving source/control data behind. Dedicated [initial remote cleanup](remote-cleanup.md),
[first-revision remote cleanup](remote-revision-cleanup.md) and separate
[local review-mirror cleanup](mirror-cleanup.md) now have explicit internal guards;
none enables the transport/tools or live runtime.

## Verification and next boundary

Model-free fixtures cover exact dirty/binary/new/deleted/mode/symlink content,
source/index immutability, absent history/config/hooks/filters, malformed/bounded
payloads, symlink graph attacks, unstable source, concurrent duplicate preparation,
interrupted import, permanent ID/nonce fences, wrong host/routes/runtime, changed
records and integration with fake one-shot Pueue admission. No live SSH/provider,
model, Nix/toolchain setup or service action is involved.

An [internal result-transfer pilot](result-transfer.md) now exports initial,
fully admitted no-check tasks and materializes inert local review mirrors. It
retains transport/core/local-inode identities separately and refuses unsupported
checks/revisions rather than exporting partial evidence. It is not an SSH endpoint.
Initial no-check tasks also have separately guarded [local mirror
cleanup](mirror-cleanup.md) and [remote repository/task cleanup](remote-cleanup.md).
The latter retains verified closing bindings while querying current host-local
liveness; it never repairs incomplete preparation/admission. Its raw unchanged-main
check `verifyCleanSourceHead` verifies HEAD/index/file trees without doubling a
large original HEAD into a transport payload. Public transfer limits are unchanged.
A separately fenced [first-revision preparation pilot](remote-revision.md) now
preserves the sealed initial task/workspace without submitting work. Its pending
claim blocks old launch/handoff/cleanup; it is not revision execution support.
Separate internal [first-revision admission](remote-revision-admission.md) and
[result APIs](remote-revision-result.md) now retain original bindings and support
exact-attempt workers and predecessor-aware local review. The separate
[first-revision cleanup API](remote-revision-cleanup.md) now accounts for both
attempts and permanent/current evidence through explicit sealed subset removal.
Next: subsequent same-host revisions and check-bearing lifecycle/results; only
then expose a
separately bounded authenticated upload/preparation/submission/collection/cleanup
protocol and model tools.
The existing 8 KiB read-only protocol must not be repurposed to accept this payload
implicitly. Remote v2 provisioning/approval, source publication/pins, activation
and bounded live smoke tests keep their separate authorization gates.
