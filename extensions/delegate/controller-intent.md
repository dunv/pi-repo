# Durable local controller intent (internal initial-task slice)

The separate [INITIAL source-review workflow](remote-source-review.md) now wires
these APIs to an authenticated fixed-command SSH adapter and opt-in tools. It
installs no operator config/remote approval or endpoint. The APIs below remain
transport-independent; the broader implementation/revision/check workflow is not
exposed by that adapter.

**Source-only; NOT an installed SSH submission or remote execution feature.**
`controller-intent.mjs` retains the exact originating source and a one-shot
SOURCE-PREPARATION handoff, plus a separate [initial admission handoff](controller-admission.md)
requiring the complete recorded preparation prefix. No transport adapter, endpoint,
model tool, runtime pin, auth setup, approval or service is installed. No live
worker/check or remote cleanup operation is performed. The initial admission nonce is
preallocated/reserved locally; it is sent only through the explicit admission API,
never interpreted from reservation or historical acknowledgement as a current job.

This is an initial-task controller persistence slice, not a complete controller.
Separate [INITIAL result retention and explicit local review](controller-result.md)
now have one-shot handoffs and durable records. Separate [FIRST-revision intent
and preparation](controller-revision.md) now freezes one candidate against that
retained initial result. Separate [revision admission](controller-revision-admission.md)
now binds the preallocated JOB nonce to complete recorded preparation through its
own permanent fence. Separate [revision results/review](controller-revision-result.md)
now retains current evidence and the independent predecessor through distinct
fences. Separate [LOCAL mirror cleanup transactions](controller-mirror-cleanup.md)
now reuse current exact content/inode guards without remote authority or permanent
local disposal claims. Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md)
now retains independently bound INITIAL/FIRST one-shot send/reply records; lost
replies remain inspect-only and remote subset continuation is not exposed.
The existing read-only SSH
protocol 3 remains six operations with its 8 KiB/1 MiB bounds; it cannot carry this
source payload or execute prepare. Do not pass these bytes to requestHost.

## Operator-owned durable storage, not delegate scratch

```text
createControllerIntent(
  {task, preparationNonce, admissionNonce, expectedHost,
   plan: {environment, backend, model, thinking, brief, checks: []},
   owner: {session, name?}}, options)

inspectControllerIntent({task, expectedHost, expectedFingerprint?}, options)

dispatchControllerPreparation({task, expectedHost, expectedFingerprint},
  {...options, send})

dispatchControllerAdmission({task, expectedHost, expectedFingerprint},
  {...options, send})
```

Task and preparation/admission nonce IDs are preallocated full UUIDs, distinct
by role. No transaction IDs are generated, replaced or looked up by title.
`owner.session` is descriptive Pi session metadata, not one of those transaction
IDs: it accepts the documented Pi session-ID alphabet (ASCII letters/digits,
`-`, `_`, `.`; alphanumeric first/last), bounded to 256 characters. UUID owners
remain valid, as do Taskboard IDs such as `tb-815105884b414450a18ab39444cbdc98-explain`.
The optional name remains bounded to 80 characters without C0/DEL controls.
Owner metadata does not grant custody, replay or cleanup authority.

The operator supplies options:

- pre-existing canonical private `controllerRoot` and `mirrorRoot`;
- local `runtime` Git/flock/HOME/PATH settings, optional SSH/execution-host ID and
  local disposable `state` path;
- additional canonical user-owned local `protectedRoots` covering known disposable
  work/build/cache roots; these are LOCAL exclusions, not remote path mappings;
- fixed `transport: {ssh, target, runner, operatorConfig, home, path, expectedHost}`;
- canonical local `repo` for creation only, optional synchronous pre-claim guard;
- optional strict `executionContract` for the separate source-review adapter,
  binding source/runtime/policy pins, remote source/state roots and worker slice.
  When supplied it is frozen into configuration/configHash on every operation;
  changing it blocks old handles. Existing contexts without it are unchanged.

Only known non-secret local runtime fields are projected. The whole runtime,
credential stores, refresh/access tokens, process environment, SDK/auth config,
Git config/remotes/hooks/history and source caches are NOT copied automatically.
Brief/source/commit metadata are intentionally retained private data and must be
appropriate for disclosure to the explicitly selected host; no silent redaction
or unsupported guidance omission changes the frozen request.

The root must be outside Git discovery ancestry, the originating checkout/main/
common-Git/worktree roots, mirrors and configured local disposable roots, with no
symlink alias or payload mount. Bounded Linux mount-root coordinates also reject
ancestor bind aliases of protected subdirectories, which lexical realpath/Git
ancestry alone cannot detect. Filesystem device/root coordinates and prefix
containment are checked in both directions; malformed/ambiguous selected mount
coordinates refuse. Unrelated pseudo-filesystem roots such as nsfs net:[ID] do
not block ordinary storage, but selecting one as a storage coordinate refuses. No source/cache tree scan or mount mutation is performed. It is not
created or enrolled automatically.
Canonical roots must already exist and be appropriately owned/private. Controller
root path/device/inode, actual LOCAL controller host, exact operator configuration
and independent EXECUTION host are frozen separately. Endpoint selection never
comes from the model provider/backend, source pathname or remote response.
Changed/missing roots/configuration, relocated journals or foreign controller
identity block rather than automatically migrate or reconstruct context.

This is durable operational state OUTSIDE disposable workspaces. No controller
retention/delete/archive API or sweeper is provided. Ordinary delegate/remote/
mirror cleanup does not own it. Keep irreplaceable evidence here or elsewhere
approved, never in disposable worker scratch.

## Creation ordering and exact provenance

Creation first captures source/origin read-only, then uses local global-admission
THEN exclusive task locks for the durable transaction:

1. Capture/validate the bounded exact raw source snapshot and independently bind
   original local repository/common-Git/device/inode identity. Validate native
   route/effort and explicit no-check source-review/implementation plan.
2. Recheck origin identity/source and root, then honor cancellation BEFORE claim.
3. Exclusively fsync permanent `<controllerRoot>/.locks/controller-<task>.json`,
   binding task/nonces/local+execution hosts/root/config/intent/request hashes,
   source fingerprint and deterministic prepared base. Reserve both permanent
   zero-content nonce fences. A collision burns this local task even if payload
   never becomes ready; fence presence is not ownership or permission.
4. Create/fsync `<controllerRoot>/<task>`, write intent.json, release global lock
   while retaining the exclusive task lock, then write exact source.json.
5. Recheck source/origin/root and exclusively fsync intent-complete.json LAST.

Files are private 0600/single-link/no-follow data; task directories are 0700.
Unsafe/unknown bundle entries refuse. Large file reads are bounded and checked
against held FD/current inode/size/mode/timestamps. Source envelope stays at its
existing 96 MiB bound (+ newline locally); local metadata records are at most
1 MiB. The canonical future preparation request is at most 97 MiB, accounting for
source plus bounded plan/owner metadata. This is a local bound, not a wire protocol
limit increase or upload approval.

intent.json records only explicit projected operator configuration, local origin
identity, exact plan/owner, source digest/size/fingerprint, deterministic remote
base and canonical request hash/byte size. It does NOT pretend local inodes are
remote workspace identities. The actual original snapshot, including inherited
staged/unstaged/index provenance and binary/new/deleted/mode/link content, lives
in source.json. All existing source-transfer limits/control-path refusals apply.

Creation returns localIntent=READY, remoteState=UNVERIFIED, accepted=false. READY
means the complete LOCAL immutable intent, not current remote preparation/model/
auth/resource readiness or current origin-source equality. Concurrent/duplicate
creation never overwrites a bundle. Partial writes retain claims and never replay
creation. Source drift DURING creation prevents the complete marker; normal origin
edits AFTER creation do not replace the independently retained frozen snapshot.
Dispatch still requires the original repository identity to exist unchanged.
Fresh source reconciliation remains mandatory before eventual explicit integration.

## One-shot preparation handoff, no installed transport

The trusted operator's future `send` callback receives exactly:

```text
{operation: "prepare", requestBytes: IMMUTABLE_CANONICAL_JSON_STRING,
 requestHash: SHA256_OF_THOSE_BYTES, transport: FROZEN_FIXED_METADATA}
```

No callback is selected by request/source data. Its reference and all input bytes/
endpoint fields are captured before asynchronous work. Payload never enters argv
or shell interpolation. The existing SSH invocation planner validates the fixed
metadata/known-host/no-agent policy WITHOUT executing SSH here. This metadata
check is NOT a capability handshake, host-key enrollment, auth lease, deployed
source/runtime approval or proof that any endpoint exists.

A future separately approved fixed-command authenticated adapter must enforce
request/host/protocol compatibility and bounds and send these literal bytes ONCE.
It must return `{requestHash, result}` with the digest independently bound to the
received request, not merely trust an unverified echo. Hash agreement alone is
not authentication. It must not choose another provider/host/runtime, bootstrap,
refresh credentials, perform admission, retry or re-enter this same controller
transaction. Source code here installs no such adapter and calls no SSH itself.

The controller holds global admission THEN exclusive task lock, validates complete
intent/source/fences/current origin identity and exact context, and honors guard
only BEFORE the send claim. It then exclusively fsyncs permanent
`.locks/controller-prepare-<task>.json` BEFORE prepare-send.json. After the send
intent is durable, release global lock but retain the task lock across the single
callback and acknowledgement records. A disconnect/cancel cannot interrupt this
bookkeeping into a second send.

Reply requires exact task, PREPARATION nonce, execution host, source fingerprint,
deterministic base, PREPARED, accepted=false and admissionRequired=true. The request
digest must match. Other fields/identities/acceptance claims refuse. Revalidate the
whole local source/intent/claims/root/origin after callback, then fsync
prepare-reply.json and prepare-complete.json. No queue/admission action follows automatically. The separately invoked admission
API uses its OWN permanent fence, exact job nonce/request hash and complete
preparation-prefix binding; see controller-admission.md. The returned ACKNOWLEDGED describes this historical callback/record transaction;
remoteState remains UNVERIFIED, never a current worker-admitted/completed claim.

Once permanently claimed, failures are DISPATCH_UNKNOWN. Every later dispatch
call refuses ALREADY_CLAIMED, including after a lost reply, valid recorded reply
without completion marker, bundle loss or malformed fence. Never infer that a
request was not sent, invent a fresh nonce, repair a marker, change endpoint or
re-export current source to retry. Local creation failures after claiming are
LOCAL_INTENT_UNKNOWN. Filesystem rollback/lost permanent storage is an operator
investigation, not implicit fresh-task/admission authority.

## Read-only reconnect evidence

Inspection holds the local task lock and returns only safe IDs/hashes/hosts:

- localIntent READY, INCOMPLETE (missing bundle) or UNVERIFIED (partial/invalid
  source/intent/fence evidence in an otherwise safe bundle);
- separate preparationDispatch and admissionDispatch milestones: NOT_CLAIMED,
  CLAIM_RECORDED, SEND_RECORDED, REPLY_RECORDED or ACKNOWLEDGED, based on currently
  valid retained evidence, never automatic permission for another step;
- collectionDispatch, reviewHandoff and, only for complete initial collection,
  initialResultFingerprint; see controller-result.md for their additional stages;
- remoteState=UNVERIFIED, accepted=false and recovery=INSPECT_ONLY.

NOT_CLAIMED means the permanent send file is actually absent, not permission to
send without all other gates. Partial/invalid payload evidence is UNVERIFIED,
never absence or dispatch permission. Corrupt permanent claims, unsafe bundles,
contradictory dispatch chains or wrong context fail the query. Lost bundle
leaves permanent task/nonces/send claim and only historical uncertainty; even a
previously successful remote request cannot be retried or reconstructed locally.
No raw source, prompt, transport/config paths or cached job phase/exit is exposed
by inspection. Query the pinned execution host separately for current authority;
inspection performs no network, model, queue mutation or repair.

## Verification and next boundary

`test/controller-intent.test.mjs` uses real temporary source/locks/fsync/journals,
fake transport callbacks and one actual model-free remote-preparation helper in a
separate temporary root. It tests original index/HEAD/content preservation, exact
snapshot/origin/endpoint binding, bind-alias/subvolume placement fixtures,
privacy/projection, claim/fence/send ordering,
concurrent/duplicate calls, nonce collision, cancellation, lost replies/markers/
bundles, corrupt/unsafe/bounded data, wrong host/config/origin, caller mutation and
source drift. The preparation callback never invokes SSH, admission, a model,
check, daemon or service. Fixtures are not power-cut/storage certification.

The separate initial admission API now freezes the job nonce/request bytes and
complete preparation prefix before one callback, with authoritative host raw-source
verification and no replay after lost add/enqueue replies. FIRST-revision local
intent/preparation now retains independent predecessor/IDs through separate fences;
see controller-revision.md. Separately fenced revision admission now requires that
complete preparation prefix; see controller-revision-admission.md. Separate
[controller REMOTE cleanup dispatch](controller-remote-cleanup.md) now records
one INITIAL/FIRST send/reply without exposing subset continuation. Next: separately
versioned authenticated bounded mutation/source/result/cleanup transport. INITIAL collection and
local review handoff now have durable one-shot records; see controller-result.md.
FIRST-revision result/review now preserves independent predecessor/current records
and inert materialization; see controller-revision-result.md. Then complete same-host revision chaining/tool integration and dedicated remote
v2 approval/auth/check profiles, compatible publication/pins and bounded live tests.
All production access, activation/deployment, publication and provider actions
retain their separate approval gates. This slice does not make live testing ready.
