# Remote FIRST same-host follow-up (payload protocol 3)

This source slice connects ONE existing internal first-revision lifecycle through
fixed authenticated SSH and the native delegate tools. It is not arbitrary
revision chaining, check execution, deployment or live-readiness proof. INITIAL
protocols [1](remote-source-review.md) and [2](remote-initial-execution.md) retain
exactly their earlier capabilities and cannot upgrade retained tasks.

## Explicit capability and approval

Payload **3** is separate from the older six-operation read-only **host protocol
3**: distinct fixed endpoint, schemas and operations, with no negotiation fallback.
The contract, outer request/response and private operator config must match.

A runtime prepared FROM INITIAL creation must explicitly contain:

```json
{
  "remoteExecutionProtocol": 3,
  "revisionProtocol": 1,
  "remoteRevisionPreparationProtocol": 1,
  "remoteRevisionAdmissionProtocol": 1,
  "environmentProtocol": 2,
  "environmentPurposes": ["source-review", "implementation"],
  "profiles": {}
}
```

Both environments retain their exact no-check v2 descriptors, supported native
routes and independently approved policy seal. The dedicated Pi/no-auth operator
requires the distinct `nixos-remote-first-revision-v3` policy. A protocol-2 seal,
local prepared profile or newly added flag cannot approve a remote upgrade.
Missing/changed policy/runtime/source/host blocks, never falls back.

Discovery advertises `revisions=true`, **revisionLimit=1**, `checks=false` and
`readinessVerified=false`. One FIRST candidate, including an incomplete candidate,
consumes this limit. No second revision, abandonment, task migration, newest-job
selection or repair is exposed. Broader chaining needs its own complete contract.

## Native tool lifecycle

Submit/review INITIAL as usual with explicit host/model/thinking/environment and
checks[]. After actual main-agent review, call `delegate_revise` with the SAME
handle, the INITIAL admission nonce and exact retained INITIAL result-envelope
fingerprint (not the core verification hash), explicit model/thinking and brief.
The original environment, host, worktree, branch and build-output remain frozen.
No environment/profile/check/source/runtime/host override fields are accepted.
The explicit route must be approved for that original environment, not merely
appear elsewhere in an aggregated model catalogue.

The controller allocates one attempt, independent preparation nonce and separate
job nonce, persists the exact intent and appends the main-session intent entry
BEFORE dispatch. Existing controller/host APIs retain their own fsynced claims,
source/result/role bindings and one-shot sends:

- `revision-prepare`, `revision-admit`;
- `revision-preparation-status`, `revision-status`, `revision-log`;
- `revision-collect`, `revision-inspect-cleanup`, `revision-remote-cleanup`.

The brief-only preparation request is bounded to the existing 1 MiB control bound;
other control requests remain <=8 KiB. Revision collection uses the existing
101 MiB result plus framing bound, not a wider payload or unrestricted archive.
Read-only logs stay <=16 KiB per slice. The old host protocol's limits/operations
are unchanged.

Lost replies, incomplete local acknowledgement and missing/contradictory markers
remain inspect-only. Status can describe remote progress but cannot repair a
missing local acknowledgement or authorize another preparation/admission. Initial
or restored KILLED/ABSENT/UNKNOWN evidence never means a new worker succeeded.
No automatic resends, new candidate identities, provider changes, credential
refresh, SDK setup or local worker fallback are introduced.

## Trusted host and actual namespace boundary

The host reuses existing revision preparation/admission/result/cleanup guards,
not a rewritten mutable task manifest. Original task records remain immutable;
original/current attempt roles, receipts and current scopes are validated
separately. SSH exit and historical receipts do not substitute for current liveness.

Before the Python operator launches the child, immutable
`remote-worker-context.mjs` reuses `assertRemoteRevisionLaunch` under the task lock
and independently projects the selected route plus eight exact claim/fence paths.
It invokes no queue, model, authentication, deployment or recovery action. Python
checks exact attempt/plan/worker argv and independently verifies the approved
no-auth route. No controller-selected executable or arbitrary evidence root is
accepted.

In the FIRST namespace:

- original and current control-directory roots are read-only, including ABSENT
  markers (a worker cannot create its own completion/cleanup evidence);
- only current `worker-output/`, `sessions/` and the existing shared build-output
  location are writable, not the current attempt's parent;
- current control/plan/admission/started/containment inputs and stage are read-only;
- only exact task preparation/candidate/admission claims, attempt reservation and
  four nonce fences appear in a private read-only shadow, not global host locks,
  backend state or another task;
- source is writable ONLY for the frozen implementation environment;
- private Git contains only selected base/current commits and trees/blobs, with
  raw attributes and no original config/hooks/alternates/unrelated history;
- private no-auth HOME and host model networking remain unchanged. This is not an
  egress allowlist, hosted auth support, or offline check namespace.

Payload-3 INITIAL workers use the same closed output layout. Pi worker metrics
and invalid-tool evidence go under `worker-output/`; the trusted outer adapter
writes report/result/admission files outside the namespace. Guard artifacts are
bounded, no-follow, single-link regular files; unreadable/malformed evidence fails
closed. Older runtime layouts stay unchanged. These child outputs do not become
controller completion markers or new result-envelope authority.

The outer worker's existing task lock, one-shot started claim and attempt scope
still own execution. The operator preserves that scope, including the trusted
helper, never starts a proxy queue job or detaches/retries workers.

## Results and independent cleanup

Collection uses the existing version-2 result envelope with an independently
retained INITIAL predecessor and original source provenance. Mirrors compare
FIRST changes against INITIAL result bytes, so inherited initial changes do not
masquerade as revision work. Full binary/new/deleted/mode/link results remain
bounded and locally inert. Current missing artifacts stay missing; an initial
report is not substituted. No automatic apply/acceptance/integration occurs.

Cleanup requires current result/review handoff and explicit used/discarded summary.
The host independently guards BOTH attempts and deletes only the three original
owned roots. Only its exact acknowledgement permits local removal; INITIAL and
FIRST mirrors each retain their own materialization/content/closing-subset guards.
Both are accounted for. A later identical explicit request may finish independently
guarded local cleanup after an acknowledged remote deletion, never resend remote
cleanup or repair its missing marker. Lost remote cleanup replies retain both
mirrors/evidence. Durable controller envelopes and journals survive scratch removal.

## Verification and rollout

Model-free real-journal/fake-SSH/backend fixtures cover named-session native tools,
one-candidate concurrency, stale role/result/route refusal, immutable initial
records, complete predecessor-aware review, independent two-mirror cleanup,
historical cleaned review and lost replies at every revision mutation stage.
The opted-in REAL LOCAL namespace probe uses a public immutable synthetic
executable, actual host revision guards and both source purposes; it checks
private HOME/Git, exact read-only claims/controls (including absent-marker creation), current output/session writes
and the absence of other task/host credential/socket views. It starts no model,
daemon or real systemd scope. It is not live remote/resource qualification.

Nix exposes default-off `sourceReview.allowFirstRevision`, requiring
`allowImplementation`. It derives a distinct candidate seal and explicit payload-3
metadata; controller compatibility does not move production pins or approve it.
Compatible published source, independently reviewed exact REMOTE policy, pins,
activation and bounded live revision/resource/service-preservation tests remain
separate approval gates. Remote arbitrary chaining and checked builds/tests remain
unfinished; do not advertise them from this first-follow-up milestone.
