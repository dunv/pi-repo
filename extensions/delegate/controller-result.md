# Controller INITIAL result retention and local review handoff (internal)

**Source-only; no installed transport, tool or remote execution selection.**
`controller-intent.mjs` now extends the [initial admission](controller-admission.md)
with ONE separately fenced initial collection and ONE explicit local inert review
materialization. It uses the existing [result validator/importer](result-transfer.md),
not a second result schema, queue implementation or pathname-based host adapter.
No SSH, worker, model, check, remote cleanup or integration is performed here.

## Explicit operations, independently retained identities

```text
dispatchControllerCollection({task, expectedHost, expectedFingerprint},
  {...controllerOptions, send})

readControllerInitialResult(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint},
  controllerOptions)

materializeControllerInitialReview(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint},
  controllerOptions)
```

Options retain the exact [controller root/configuration contract](controller-intent.md).
expectedFingerprint is the LOCAL original intent hash. expectedResultFingerprint
is a DIFFERENT hash: the independently retained initial result-envelope hash. No
API guesses newest task/result, accepts undefined fingerprints, selects another
host/nonce, learns expected provenance from a reply or rewrites original intent.
Only INITIAL, native no-check source-review/implementation tasks are supported.
Revisions, check-bearing results and repeated collection are not added by this slice.

The controller derives expected task/null attempt/admission JOB nonce/host/source
fingerprint/HEAD/baseline tree/deterministic base from its own complete original
intent and exact source.json. The response must match this binding and pass the
full existing result validator, including all files/blobs/artifacts and envelope
hash. Initial identity is never read out of a remote reply to create expectations.
The original local repository identity remains independently required; subsequent
content edits are allowed, but do not change frozen origin or source bytes.

## Collection ordering and disconnect semantics

Hold global admission lock THEN exclusive controller task lock. Require complete
unchanged local intent, prepare and admit records, root/configuration/host binding,
nonce reservations and original repository identity. Honor synchronous guard BEFORE
claiming. Reserve no new task/job nonce and perform no add/enqueue.

1. Exclusively fsync permanent `.locks/controller-collect-<task>.json`, binding
   intent/configuration and SHA256 of the entire validated admission prefix.
2. Exclusively fsync collect-send.json binding that fence and canonical request
   hash/size; release global lock, keeping the task lock across the callback.
3. Invoke the captured trusted send callback ONCE with operation=collect, immutable
   requestBytes/requestHash and frozen transport metadata. Exact request is
   `{task, expectedHost: FROZEN_HOST, expectedNonce: ORIGINAL_ADMISSION_JOB_NONCE}`.
   No source path, mutable remote binding, arbitrary command or provider selector
   is accepted. Response is `{requestHash, result: COMPLETE_INITIAL_ENVELOPE}`.
4. Validate/copy the complete envelope, then revalidate unchanged original intent,
   source, prepare/admit prefix, fence/send records, root and origin identity.
5. Exclusively fsync canonical collect-result.json, collect-reply.json with exact
   bytes/hash/result fingerprint/send binding, and collect-complete.json LAST.

The trusted callback is NOT authenticated transport. A future adapter must bind
request/host/reply independently over fixed-command authenticated SSH; echoing a
hash is not authentication. Read-only wire protocol 3 still cannot carry this
payload. No endpoint, operator root, lease or approval is provisioned here.

Result bytes are bounded by the existing RESULT_LIMITS.envelope (101 MiB) plus a
local trailing newline. Other controller records remain <=1 MiB. All existing
private 0600/single-link/no-follow/stable-read/0700 directory and root-disjointness
checks apply. Unknown bundle files refuse; no archive extraction or retention
sweeper is introduced. Data remains in the durable controller root OUTSIDE
Git, disposable worktrees and review mirrors. No result or predecessor lives
solely in disposable scratch.

Any failure after claim is DISPATCH_UNKNOWN. A subsequent collection always
refuses ALREADY_CLAIMED, including after corrupt/missing markers or whole bundle
loss. Even though collection is not worker admission, it is deliberately not
replayed: a second snapshot could replace the independently retained predecessor.
No marker repair, claim deletion, automatic reconnect or new nonce is supported.

## Read and local review are not remote authority

readControllerInitialResult requires complete unchanged collection records and
both expected hashes. It returns the validated result, independently derived
binding, original source and original local repository identity for later trusted
controller lifecycle work. It performs no network call and offers no current
worker/descendant/cleanup assertion. A result can contain EXITED with nonzero exit,
KILLED or ABSENT; none is silently converted to provider success, accepted output,
passed checks or a remote stopped-descendant proof.

Review is a SEPARATE explicit operation; collection never materializes a mirror.
After checking the complete result and expected hashes, root and original repo
identity, honor guard, then fsync permanent `.locks/controller-review-<task>.json`
binding the validated collection prefix (result fingerprint and reply's exact
byte hash/size, not another serialization of the large envelope). Every read still
validates the full retained envelope. Release global lock, retain the
controller task lock and call the existing importer under its own mirror-root
lock. It creates private inert baseline/current files, exact origin/result and
only actually present current artifacts, with fresh materialization UUID. Symlink
targets are regular bytes and executable modes metadata; no Git repo, apply,
execution, implicit report, acceptance or migration is introduced.

After import, revalidate unchanged controller context/root/origin and write a
bounded review-reply.json containing only exact result fingerprint, deterministic
mirror path, device/inode/materialization identity and sourceState. Write
review-complete.json LAST. Large change projections remain in the mirror rather
than an unbounded controller control record. Normal origin edits are flagged as
DRIFTED, never overwritten; identity replacement refuses. Existing/partial mirrors
are not overwritten or adopted. Post-claim failure is REVIEW_UNKNOWN, never a
reason to retry import. Claim and partial mirror are retained for inspection.

Inspection adds collectionDispatch (NOT_CLAIMED, CLAIM_RECORDED, SEND_RECORDED,
RESULT_RECORDED, REPLY_RECORDED, ACKNOWLEDGED) and reviewHandoff (NOT_CLAIMED,
CLAIM_RECORDED, REPLY_RECORDED, ACKNOWLEDGED). A complete collection additionally
exposes initialResultFingerprint. Claim-only evidence survives whole bundle loss;
invalid retained prefixes refuse rather than fabricate completeness. All reads
validate result bytes, not just cached metadata hashes.

ACKNOWLEDGED is a HISTORICAL local handoff, never current remote liveness or even
proof the local mirror still exists/has unchanged contents. Inspection does not
walk, recreate or repair mirrors. Separate [mirror cleanup](mirror-cleanup.md)
requires retained envelope, independent origin and current exact materialization
validation; controller acknowledgement is not cleanup authority. Remote cleanup
is separate again. Separate [controller LOCAL cleanup transactions](controller-mirror-cleanup.md)
now bind exact retained result/review/materialization with current guards and
explicit same-intent closing-subset completion. No journal deletion API is added.

## Historical handoff accessor

`readControllerInitialReview` takes the same independently supplied original/result
hashes as result reads, requires the complete validated result/review prefix and
unchanged controller root/origin identity, and returns only the retained mirror
path/identity/sourceState/result hash with remoteState=UNVERIFIED and accepted=false.
It neither probes/recreates the mirror nor authorizes cleanup. The separate
[source-review tool adapter](remote-source-review.md) uses it to present bounded
inert-file handoff metadata and to supply the independent original identity to
LOCAL cleanup; it checks local cleanup milestones separately and withholds cleaned
mirror file paths. No new record, repair or collection is performed.

## Verification and next boundary

`test/controller-result.test.mjs` uses real temporary Git/locks/fsync/storage and
fake trusted callbacks, plus a model-free actual host prepare/admit/collect chain.
Coverage includes canonical independent binding, unchanged original records,
binary/new/deleted/mode/link content, missing reports, absent/nonzero/killed
outcomes, concurrent calls, cancellation, wrong hashes/identities/acceptance,
lost replies/markers/bundles, corrupt or unsafe data, prefix drift, origin content
and identity drift, partial/existing mirrors and separately fenced review. No
live SSH, model, daemon, service or installed policy is exercised. Filesystem
fixtures are not power-loss/rollback certification. Shared initial-result tests
also reject source/report/admission drift in the final backend observer. Nonprivate
artifact fixtures explicitly chmod only their own temporary files to 0644 and
assert that mode, so restrictive caller umasks cannot accidentally turn the
negative case into a valid private file. Artifact policy is not weakened.

Separate [FIRST-revision controller intent/preparation](controller-revision.md)
now binds preallocated distinct revision preparation/JOB IDs and the exact
independently retained INITIAL result before a one-shot preparation callback.
Separate [revision admission](controller-revision-admission.md) now requires
complete recorded revision preparation and sends only the reserved JOB nonce.
Separate [revision result/predecessor-aware review](controller-revision-result.md)
now retains current evidence and materializes distinct inert mirrors.
Controller LOCAL mirror cleanup now has separate current-state guarded transactions;
see controller-mirror-cleanup.md. Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md)
now retains independently bound INITIAL/FIRST one-shot send/reply records; it does
not expose remote subset continuation. Subsequent revision chaining, supported
check results, authenticated bounded
payload transport/tool dispatch and dedicated remote v2 evidence/auth/check
preparation are still missing. Compatible publication/pins/policy approvals,
deployment and bounded live tests retain separate authorization gates. This is
not end-to-end remote execution readiness.
