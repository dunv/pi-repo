# Controller FIRST-revision result and predecessor-aware review (internal)

The separately approved [payload-3 vertical workflow](remote-first-execution.md)
now exposes these FIRST collection/review operations. `readControllerRevisionReview`
returns only the fully validated retained handoff metadata, even after separately
acknowledged mirror cleanup; it never probes/recreates the mirror. No chaining or
deployment is inferred from this integration.

**Source-only; no installed transport, delegate tool, worker or endpoint.**
`controller-intent.mjs` now extends the [revision admission handoff](controller-revision-admission.md)
with ONE separately fenced current result collection and ONE explicit local review
materialization. It uses the existing version-2 [revision result validator/mirror](remote-revision-result.md),
not a new wire schema or a mutable latest-attempt pointer. INITIAL result/review
operations retain their separate bindings, fences and filenames.

## Explicit APIs and four independent hashes

```text
dispatchControllerRevisionCollection(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint}, {...controllerOptions, send})

readControllerRevisionResult(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint, expectedRevisionResultFingerprint},
  controllerOptions)

materializeControllerRevisionReview(
  {task, expectedHost, expectedFingerprint, expectedResultFingerprint,
   attempt, expectedRevisionFingerprint, expectedRevisionResultFingerprint},
  controllerOptions)
```

Expected hashes are REQUIRED and have distinct meanings:

- expectedFingerprint: ORIGINAL LOCAL controller intent;
- expectedResultFingerprint: independently retained INITIAL result envelope;
- expectedRevisionFingerprint: LOCAL first-candidate revision intent;
- expectedRevisionResultFingerprint: CURRENT FIRST-revision result envelope.

No API silently chooses newest task/result, substitutes a host core verification
hash, learns expected provenance from a callback, rewrites original identity or
accepts undefined hashes. Current result identity comes from the original frozen
source/host/task plus the permanent candidate's attempt, PREPARATION nonce,
preallocated admitted JOB nonce, previous JOB nonce and exact INITIAL envelope
fingerprint. The complete independently retained INITIAL envelope is REQUIRED
for version-2 validation. It is never reconstructed from the current reply, mirror,
current local checkout or a recursive chain.

Only the one fully prepared/admitted native no-check FIRST revision is supported.
No subsequent revision/chain/check-bearing lifecycle, migration, new source,
provider selection, credentials/SDK setup or model invocation is added here.

## Complete prefix and separately fenced collection

Use existing durable private controller storage, exact root/configuration/controller
host/execution host, original repository identity and global-admission THEN exclusive
task locks. Require the complete original intent/source/prepare/admit/collect prefix,
validated exact INITIAL predecessor, complete candidate intent/reservations and
complete recorded revision preparation AND revision admission acknowledgements.
Missing/uncertain admission or missing local markers refuses before a collection
fence; read-only host inspection does not repair local bookkeeping.

Honor guard BEFORE claim. Derive canonical request bytes solely from frozen IDs:

```text
{task, attempt: FIRST_ATTEMPT, expectedHost: ORIGINAL_EXECUTION_HOST,
 expectedNonce: ADMITTED_REVISION_JOB_NONCE}
```

1. Exclusively fsync permanent `.locks/controller-revision-collect-<task>.json`,
   binding original intent/configuration and the candidate plus exact validated
   revision admission fence/send/reply/complete prefix. Admission itself already
   binds the complete candidate/preparation prefix and independent predecessor.
2. Fsync revision-collect-send.json with fence/request hash/size; release global
   lock but retain the exclusive task lock across callback/bookkeeping.
3. Invoke the captured trusted callback ONCE with operation=revision-collect,
   immutable requestBytes/requestHash and frozen fixed transport metadata.
4. Require `{requestHash, result: COMPLETE_VERSION_2_ENVELOPE}` and fully validate/
   copy it against independently derived original/candidate binding and retained
   INITIAL envelope. Reject initial/stale/foreign/preparation-nonce identities,
   missing/forged predecessor, unsafe/bounded blobs/artifacts or acceptance claims.
5. Revalidate unchanged original context/source/result/root/origin and complete
   candidate/preparation/admission/new-send records. Fsync canonical
   revision-collect-result.json, revision-collect-reply.json with exact result
   bytes/hash/size/fingerprint/send binding, and revision-collect-complete.json LAST.

Initial and FIRST operations share bounded record mechanics, not authority:
separate operation names/permanent fences/files, and separate version-1 versus
version-2 expected bindings. Current result size remains RESULT_LIMITS.envelope
(101 MiB) plus a LOCAL trailing newline. Other controller records stay <=1 MiB;
no wire/source/result limit is widened. Complete data is retained in the durable
controller root OUTSIDE source/worktree/disposable/mirror roots. Compact prefix
commitments include validated envelope fingerprints and exact reply byte hash/size,
not repeated serialization of large payloads; every read validates actual bytes.

The callback is NOT authenticated transport. A separately implemented fixed-command
adapter must authenticate host/request/reply, preserve these literal bytes/bounds,
and invoke the authoritative host collector with current task lock/runtime/source/
artifact/scope/backend checks. Hash echo is not authentication. Read-only wire
protocol 3 still cannot carry these payloads or execute collection. No real
transport/operator root/approval, source pin, lease, service or endpoint is installed.

Any post-fence error is DISPATCH_UNKNOWN, including apparently pre-collection host
errors, a lost successful export reply, wrong response, local disk failure and
metadata drift. Subsequent collection refuses ALREADY_CLAIMED, including after
whole bundle/marker loss. A second snapshot must not silently replace retained
current evidence. Preparation/admission also refuse while current collection/review
fences exist, even if an earlier operation fence was lost. Orphan current records
without matching candidate/fences refuse; they cannot be ignored to start a new
candidate. No automatic replay, marker repair, new IDs, fallback or journal deletion.

## Read and explicit predecessor-aware local review

readControllerRevisionResult requires all four expected hashes and complete current
collection. It returns validated current envelope/binding, independent original
source/local repository identity and exact retained INITIAL envelope as previous.
It does no network query. KILLED/ABSENT/nonzero EXITED remain exactly that; no exit
is invented and no provider success, passed checks, readiness or cleanup permission
is inferred. Initial read remains version 1 and never becomes the current attempt.

Review is a SEPARATE explicit operation; collection never materializes a mirror.
After validating complete context/current result, root/origin and expected hashes,
honor guard, then fsync permanent `.locks/controller-revision-review-<task>.json`
binding the complete validated current collection prefix. Release global lock,
retain controller task lock and use the existing importer under the mirror-root
lock. It writes:

- original origin.json, independent previous.json and current result.json;
- baseline/ = INITIAL worker's final content, NOT original inherited source;
- current/ = FIRST-revision final content;
- ONLY current attempt artifacts, with missing current report staying missing;
- fresh materialization UUID and changesRelativeTo=previous-result metadata.

Inherited initial-worker work is not attributed to this revision. Symlinks are
inert regular target bytes; executable modes are metadata. No Git/worker/check
workspace, auto-apply, source overwrite, report substitution or acceptance is
introduced. Normal origin edits are flagged DRIFTED; identity replacement refuses.
Existing/partial mirrors are not overwritten or adopted. Initial and current
mirrors have independently bound result-based names and may coexist.

After import, revalidate unchanged controller context and fsync a small
revision-review-reply.json with exact result fingerprint, deterministic mirror
path, device/inode/materialization identity and sourceState, then
revision-review-complete.json LAST. Large change projections remain in the mirror.
Post-fence failure is REVIEW_UNKNOWN, never permission to reimport. Current result
and independent predecessor remain durable even when mirrors are removed.

Inspection adds firstRevision.collectionDispatch (NOT_CLAIMED, CLAIM_RECORDED,
SEND_RECORDED, RESULT_RECORDED, REPLY_RECORDED, ACKNOWLEDGED), reviewHandoff
(NOT_CLAIMED, CLAIM_RECORDED, REPLY_RECORDED, ACKNOWLEDGED) and resultFingerprint
only for complete current collection. Whole bundle loss can preserve candidate
and separate current operation claims without fabricating source/result/receipt
or completion. Invalid retained prefixes refuse rather than become absence.

All acknowledgements are HISTORICAL LOCAL bookkeeping, not current worker liveness
or proof that a mirror still exists/has unchanged contents. remoteState stays
UNVERIFIED/accepted=false/recovery=INSPECT_ONLY; inspection does not walk/recreate
mirrors or expose cached queue phase/exit as current authority. Separate local
mirror cleanup still requires the retained exact envelopes/origin/materialization
and current filesystem guards; remote cleanup is separate again. Separate
[controller LOCAL cleanup transactions](controller-mirror-cleanup.md) now preserve
that authority split and explicit exact-subset continuation. Result collection/review
alone grants no cleanup, acceptance, integration, publication or merge authority.

## Verification and next boundary

`test/controller-revision-result.test.mjs` uses real temporary journals/Git/fsync/
locks with fake callbacks/queues and model-free actual host initial and FIRST
prepare/admit/collect APIs. Coverage includes canonical independent bindings,
unchanged original/candidate/admission records, complete prerequisites, missing/
wrong hashes, malformed/foreign/stale/current result data, bounded/no-follow files,
concurrency/cancellation, captured inputs, metadata drift, lost replies/markers/
bundles, unknown/orphan records, partial mirrors and distinct initial/current review.
Actual host cases include full binary/new/deleted/link/mode review, inherited initial
changes excluded from revision changes, missing current report despite an initial
report, unchanged local source/task/workspace and a lost successful export reply.
No live model/SSH/daemon/systemd/check runs. Fixtures are not filesystem rollback
or power-loss certification and do not establish remote readiness.

LOCAL mirror cleanup now has separately guarded controller transactions; see
controller-mirror-cleanup.md. Separate [controller REMOTE cleanup dispatch](controller-remote-cleanup.md)
now retains independently bound INITIAL/FIRST one-shot send/reply records; it does
not expose remote subset continuation. Next: supported subsequent same-host revisions,
authenticated bounded payload/cleanup transport/tool integration and dedicated remote v2 evidence/policy/auth/check
preparation. Compatible publication/pins/policy approvals, activation/deployment
and bounded live tests retain separate authorization gates. End-to-end remote
execution remains unavailable.
