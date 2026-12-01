# Controller local inert-mirror cleanup transactions (internal)

**Source-only; no remote cleanup, transport, tool or installed runtime change.**
`controller-intent.mjs` now wraps the existing [local mirror cleanup API](mirror-cleanup.md)
with durable LOCAL intent/reply/completion bookkeeping. INITIAL and FIRST mirrors
have separate methods/records and independently retained envelopes. This is not
cleanup of a remote worker, manual implementation checkout, controller journal,
original source, shared cache or operational data.

## Explicit APIs and independent materialization identity

```text
cleanupControllerInitialReview(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   expectedIdentity: {device, inode, materialization}, disposition, summary},
  {...controllerOptions, sessionFiles?, guard?})

cleanupControllerRevisionReview(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint, expectedRevisionResultFingerprint,
   expectedIdentity: {device, inode, materialization}, disposition, summary},
  {...controllerOptions, sessionFiles?, guard?})
```

All original/candidate/predecessor/current hashes keep their independent meanings
from [INITIAL result retention](controller-result.md) and [FIRST result retention](controller-revision-result.md).
The expected materialization identity is REQUIRED, independently supplied by the
caller and must match the complete recorded local review handoff exactly. Do not
learn it from whatever now occupies the mirror pathname. A recreated same-result
mirror is not adopted, even with identical contents or reused inode numbers.

The main caller must already have used/discarded the result, retained needed
outcome/evidence outside the mirror and established current foreground readers/
writers idle. disposition is used/discarded and summary is nonempty <=2000 chars.
No path/command/source/runtime/nonce override is accepted. Optional sessionFiles
is an explicit bounded-path-shape array of current LOCAL session/foreground files;
paths within the mirror (including aliases) block deletion. It is not a PID scan
or proof that unknown readers/build servers are idle. No process is stopped.

Require complete unchanged original controller intent/source/prepare/admit/result,
and complete independently bound review/materialization. FIRST additionally needs
the complete candidate/preparation/admission/current result and exact retained
INITIAL predecessor. All envelopes are fully validated, not reconstructed from
mirror files. The original controller root/host/configuration and LOCAL source
repository identity must remain unchanged. Ordinary local content edits are
allowed and preserved; identity replacement refuses. Unknown/orphan cleanup data
blocks source evolution/dispatch rather than being ignored to create a fresh
candidate or send another operation.

## Durable local intent, current deletion guards

Hold the exclusive controller task lock, then let the existing local cleanup API
hold its own mirror-root task lock. This matches import's controller -> mirror
lock order. There is NO global admission reservation, remote send, new job nonce,
permanent disposal claim, backend query or model/provider action.

1. Validate expected hashes/materialization, complete retained data, root/origin,
   existing cleanup transaction if any, sessionFiles shape and pre-operation guard.
2. Exclusively fsync review-cleanup-intent.json (INITIAL) or
   revision-review-cleanup-intent.json (FIRST). It binds exact operation/task/
   attempt/JOB nonce/original intent/result fingerprint, validated collection and
   review-prefix commitments, expected identity, disposition/summary and time.
3. Call cleanupReviewMirror using independently derived original/candidate binding,
   original source/identity and, for FIRST, independently retained INITIAL result.
   Select only the deterministic local mirror under configured mirrorRoot; remote
   pathnames never become local deletion authority.
4. The existing engine revalidates exact current content, regular/private modes,
   inode/materialization, no-follow links, mounts, protected files and mirror lock.
   It writes its own closing plan BEFORE deletion, then removes only the bound
   local mirror through current guarded directory descriptors. Unknown files,
   operational journals, changed bytes, external links or recreated identities
   refuse rather than expanding removal scope. No chmod/shared-target traversal.
5. Revalidate unchanged controller context/root/origin and exact cleanup intent,
   then fsync <operation>-reply.json with the actual narrow local cleanup result,
   and <operation>-complete.json LAST. The actual result must name this exact local
   mirror, result fingerprint, disposition/summary, remoteCleanup=false/archived=false.

Control records retain the existing <=1 MiB private 0600/single-link/no-follow
bounds in the 0700 durable controller bundle. Full INITIAL/current envelopes and
all original/candidate/admission/review records remain untouched outside the mirror.
No controller journal deletion/archive/sweeper is introduced. No filesystem walk
of source/worktrees/caches or remote task deletion is performed. Local cleanup
does not close remote execution: a future explicitly approved same-host revision
can still use the independently retained predecessor after an initial mirror is gone.

## Interruption: explicit exact-subset completion, never blind replay

Local filesystem cleanup is distinct from one-shot remote/provider submission.
An incomplete intent does NOT automatically retry. Inspection is passive.
A later EXPLICIT identical cleanup request may continue only if the existing
mirror still passes the engine's exact current identity/content/closing-subset
guards. Intent, expected identity, disposition, summary and all result bindings
must match; the original intent bytes/time are not rewritten. Reestablish current
foreground/session/lock guards on every explicit call. Missing/changed expected
files are permitted only through the existing valid mirror closing plan, never
because an earlier call failed.

Post-intent failure is CLEANUP_UNKNOWN. Lost replies/disconnects/absence alone
never authorize replay or imply completion. In particular:

- Missing target: refuse; never fabricate a successful historical deletion.
- Recreated target: refuse; never adopt a new materialization or delete it by title.
- Reply recorded but completion marker missing: inspect-only; do not repair the
  marker or invoke deletion again. Missing intent plus later records also refuses.
- Complete transaction: ALREADY_ACKNOWLEDGED, no new deletion.
- Corrupt/unsafe/mismatched retained prefix: refuse; do not reset records.

The underlying engine's explicit closing-subset validation is reused, not replaced
with a second permissive deletion inventory. No automatic continuation, permanent
local one-shot disposal lock or alternative cleanup authority is added. Ordinary
local delegate cleanup behaviour and remote one-shot send fences are unchanged.

## Inspection and authority boundaries

inspectControllerIntent adds reviewCleanup for INITIAL and firstRevision.reviewCleanup
for FIRST: NO_RECORDS, REQUEST_RECORDED, REPLY_RECORDED or ACKNOWLEDGED. Records are
validated against retained envelopes and exact review/materialization identity.
NO_RECORDS means those LOCAL files are absent, NOT proof cleanup never happened
or permission to recreate context after bundle loss. ACKNOWLEDGED is historical
bookkeeping, not current mirror existence, stopped remote descendants, provider
success, integration, publication or merge authority. Inspection never deletes,
repairs, walks/recreates a mirror or queries a remote backend.

Success returns the narrow actual local result plus cleanup=ACKNOWLEDGED,
remoteState=UNVERIFIED, accepted=false. remoteCleanup is always false. No session
credential, source pin, policy seal, host activation, network endpoint or tool
selection is changed. The active manual implementation worktree is NOT scratch.

## Verification and next boundary

`test/controller-mirror-cleanup.test.mjs` uses real temporary journals, inert
mirrors/Git/fsync/locks only. INITIAL/FIRST coverage includes exact removal with
all durable source/results/locks preserved; wrong independent hashes/identities;
concurrency/cancellation; explicit interrupted closing-subset completion with
unchanged intent; lost markers and absent/recreated targets; current mirror locks/
protected sessions; unknown journals/changed bytes/external links; source content
versus identity drift; malformed/orphan control records; captured caller data;
and independent initial/current cleanup without closing remote execution. No
live retained task/mirror, remote send, worker, model, daemon, systemd or check is
run/deleted. These are source regression tests, not power-loss/rollback certification.

Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md) now
records independently bound INITIAL/FIRST one-shot sends and historical replies;
it does not expose remote subset continuation or alter these LOCAL mechanics.
Next: complete fixed-command authenticated payload/cleanup transport and tools,
explicit remote continuation if supported, supported subsequent revisions,
and dedicated remote v2 evidence/policy/auth/check preparation. Publication/pins/approvals, activation/deployment and bounded live
verification retain separate authorization gates. End-to-end remote execution
is still unavailable.
