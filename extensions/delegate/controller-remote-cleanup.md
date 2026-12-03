# Controller remote cleanup dispatch (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now adds FIRST cleanup dispatch alongside INITIAL. The historical accessor
`readControllerRevisionRemoteCleanup` requires the full retained candidate/result/
review/cleanup chain and returns only an acknowledged reply. It never resends,
repairs a marker or derives success from missing scratch.

The separate [INITIAL source-review vertical adapter](remote-source-review.md)
now supplies an authenticated fixed-command SSH callback and opt-in tool workflow
for the INITIAL operation. It retains this one-shot contract, does not expose
FIRST cleanup or remote subset continuation, and installs no endpoint/runtime
approval. The APIs below remain transport-independent.

**Transport-independent callbacks; no endpoint/runtime approval or live remote
execution is installed by these APIs.** INITIAL and FIRST
cleanup have separate controller APIs and permanent send fences. They call the
host's separately guarded [initial](remote-cleanup.md) or
[first-revision](remote-revision-cleanup.md) API, never the controller's
[local inert-mirror cleanup](controller-mirror-cleanup.md).

## Explicit request and independent identities

```text
dispatchControllerInitialRemoteCleanup(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   expectedRemoved: [remoteWorktrees, remoteRepository, remoteScratch],
   disposition, summary}, {...controllerOptions, send, guard?})

dispatchControllerRevisionRemoteCleanup(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint, expectedRevisionResultFingerprint,
   expectedRemoved: [remoteWorktrees, remoteRepository, remoteScratch],
   disposition, summary}, {...controllerOptions, send, guard?})
```

All four fingerprints retain their distinct meanings: ORIGINAL local intent,
INITIAL remote result, FIRST local candidate intent and FIRST remote result.
INITIAL cleanup refuses ANY local revision candidate, including an incomplete
permanent candidate whose mutable files disappeared. FIRST cleanup requires the
complete independently retained original/candidate/preparation/admission/current
result chain and exact attempt/JOB nonce. There is no latest-attempt guessing,
initial-nonce fallback, new nonce allocation, host migration or provider action.

The caller must already have reviewed/used or deliberately discarded the exact
result, retained necessary source/reports/outcome evidence outside remote scratch,
and established remote foreground/build users idle. Complete controller review
handoff is required, not just collection. A handoff is not acceptance, current
mirror existence or a substitute for the caller's actual review. Earlier LOCAL
mirror cleanup is allowed because independent full envelopes remain retained.

`expectedRemoved` is REQUIRED independent remote pathname evidence from the
trusted operator/controller caller, not learned from the cleanup response. All
three paths must be bounded canonical absolute lexical paths, disjoint, with
repository and scratch basenames equal to the exact task UUID; worktrees must be
repository + `.worktrees`. The host's own configured roots remain its deletion
authority. These expectations only constrain the reply: they are never probed,
realpathed, mounted, walked or deleted on the controller, nor sent as host deletion
path overrides. Future installed integration must obtain them from reviewed host
configuration, not model-selected paths or an unverified response. This API
provisions no configuration/descriptor for that purpose.

`disposition` is used/discarded and `summary` is nonempty <=2000 characters.
No remote sessions, backend command, runtime path, source override or local inode
is accepted in the request. The trusted remote adapter must independently supply
its current protected session paths and backend observer; controller-local
session paths and mirror identities cannot substitute for host guards.

## Durable one-shot transaction

Hold the controller admission lock, then its exclusive per-task lock:

1. Validate the complete retained source/origin, host/configuration, preparation,
   admission, result and review prefix. Validate both lifecycle tails, rejecting
   malformed/orphan later-stage and cleanup records. Require exact expected
   result(s), same original source repository identity and unchanged private
   durable controller root outside Git/disposable/mirror/cache roots. Unrelated
   local source content edits remain independent and are preserved.
2. Exclusively write/fsync the permanent `.locks/controller-remote-cleanup-TASK.json`
   fence (INITIAL) or `controller-revision-remote-cleanup-TASK.json` (FIRST). It
   binds original intent/configuration, exact result/review-prefix commitment,
   independently supplied expected roots and exact request/hash. This file
   survives bundle/scratch loss; it is a send fence, NOT a disposal receipt.
3. Exclusively fsync `remote-cleanup-send.json` or
   `revision-remote-cleanup-send.json` in the durable bundle, binding the fence and
   request hash/byte size. Release only the admission lock; retain the task lock
   across the single callback and local response journaling.
4. Invoke the captured trusted `send` callback ONCE with operation
   `remote-cleanup` or `revision-remote-cleanup`, immutable JSON STRING
   `requestBytes`, `requestHash` and the frozen SSH endpoint projection.
   The host request has task, optional exact FIRST attempt, frozen expectedHost,
   current JOB expectedNonce, current result-envelope expectedFingerprint and
   disposition/summary. It has no controller paths or deletion-root override.
5. Validate `{requestHash, result}` strictly. The actual host response must match
   exact task/attempt/host, disposition/summary and independently expected removed
   roots, with localMirrorCleanup=false and archived=false. Unknown fields,
   NO_PLAN/path-absence observations or a transport exit code cannot become a
   successful cleanup response.
6. Revalidate complete unchanged retained context, both tails and this exact
   fence/send pair AFTER the callback. Exclusively fsync the operation's
   `-reply.json` with the narrow response, then `-complete.json` LAST.

Existing private 0600/single-link/no-follow/1 MiB control-record bounds apply.
No controller/source/result/mirror/lock record is removed or archived. Local
mirror cleanup remains separately explicit, both before and after remote cleanup.
INITIAL cleanup's permanent fence blocks creating any revision candidate even if
its response or whole bundle is lost. A candidate in turn blocks INITIAL cleanup;
FIRST never borrows INITIAL cleanup authority. Ordinary local delegates are
unchanged.

## Uncertainty, inspection and deliberate limitation

Any post-fence failure is DISPATCH_UNKNOWN. Another call to either cleanup API
refuses ALREADY_CLAIMED BEFORE reading mutable bundle data, including after a lost
reply, missing send/reply/completion marker or entire bundle loss. There is no
automatic or explicit same-API resend, marker repair, re-plan, fallback or workload
replay. A valid reply with missing completion remains historical REPLY_RECORDED;
it is not repaired into ACKNOWLEDGED. Retain all available evidence.

`inspectControllerIntent` passively validates these records and adds
`remoteCleanupDispatch` on INITIAL and `firstRevision.remoteCleanupDispatch` on
FIRST: NOT_CLAIMED, CLAIM_RECORDED, SEND_RECORDED, REPLY_RECORDED or ACKNOWLEDGED.
A fence alone can survive missing bundle data. Mutable send/reply/complete records
require the complete validated result/review prefix. Orphans/corruption refuse;
known filenames are not permission to ignore an invalid lifecycle.

These are historical LOCAL transaction milestones, never live remote existence,
worker completion, accepted integration or a permanent disposal assertion.
Return values retain remoteState=UNVERIFIED and accepted=false. Inspection does
not contact the backend, continue deletion, recreate records or touch mirrors.
A request-hash echo is not host authentication.

The host APIs already permit explicitly guarded completion of exact sealed
remaining subsets. **This controller slice deliberately does NOT expose that
continuation.** After a disconnect, inspect the same remote attempt with a
separately approved read-only adapter; NO_PLAN/absent paths/lost final reply never
establish historical completion. Any future controller continuation needs its own
reviewed explicit transaction/evidence contract and current host guards, not a
second initial dispatch, a new UUID, deleted fence or reused response. Protocol 3
still has only its six existing read-only operations; it carries no cleanup or
payload request.

## Historical INITIAL cleanup accessor

`readControllerInitialRemoteCleanup` requires independently supplied original and
INITIAL result hashes, the complete retained source/admission/result/review/cleanup
chain and unchanged root/origin identity. It returns the actual retained successful
remote response with dispatch=ACKNOWLEDGED, remoteState=UNVERIFIED and accepted=false.
It neither contacts the host nor fabricates completion from an absent path, repairs
markers or reissues cleanup. The separate INITIAL source-review adapter uses it
ONLY when remote cleanup is already acknowledged, so a later identical explicit
request can finish independently guarded LOCAL cleanup without another remote
send. Disposition/summary must match the retained remote transaction exactly.

## Verification and next boundary

`test/controller-remote-cleanup.test.mjs` uses real temporary local journals,
Git/fsync/locks/inert mirrors and fake host callbacks. It covers both operation
identities, prefix/independent-path binding, pre-send cancellation, one-shot
concurrency, malformed replies, uncertain dispatch, whole-bundle and marker loss,
caller mutation, unchanged local data and candidate/cleanup exclusion.

`test/controller-remote-cleanup-host.test.mjs` bridges actual temporary host
source preparation/admission/result/revision/cleanup APIs through callbacks, with
a fake queue and synthetic absent scopes. Both INITIAL/FIRST cover exact removal,
success with lost reply, sealed interruption and active backend refusal. Remote
permanent claims/history, unrelated task, local source/mirrors/full envelopes
survive; no callback is resent and add/enqueue counts never increase for cleanup.
These are model-free fixtures, not power-loss, authenticated transport, remote
isolation/auth, live resource containment or production-readiness certification.

Next boundaries remain separately versioned authenticated bounded payload/cleanup
transport and tool integration, explicit remote-cleanup continuation if supported,
subsequent same-host revisions/chaining, approved remote v2 evidence/auth/check
views and profiles, publication/pins/policy preparation, activation/deployment and
approved bounded live verification. Remote execution remains unavailable.
