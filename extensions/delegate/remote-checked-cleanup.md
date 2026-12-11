# Internal checked remote scratch cleanup

`remote-checked-cleanup.mjs` provides separate raw checked INITIAL and ONE FIRST
cleanup APIs. **Native payload-4 tools/transport, site runtime, policy/preparation,
activation and live remote cleanup remain disabled/unqualified.** These APIs do
not authorize deployment, provider operations, publication, integration or merge.
Legacy no-check cleanup never becomes a fallback for checked tasks.

## Explicit APIs and independent retained evidence

```text
cleanupCheckedInitialWorkspace(runtimePath,
  {task, expectedHost, expectedNonce, expectedFingerprint, disposition, summary},
  {result, observe, observeScopes?, fs?, guard?, sessionFiles?})

cleanupCheckedFirstWorkspace(runtimePath,
  {task, attempt, expectedHost, expectedNonce, expectedFingerprint,
   disposition, summary},
  {result, previous, observe, observeScopes?, fs?, guard?, sessionFiles?})
```

`inspectCheckedInitialCleanup` / `inspectCheckedFirstCleanup` take the corresponding
request without disposition/summary. The same independently retained envelopes
are required to validate a retained cleanup plan. With NO_PLAN, inspection reports
only current path presence against permanent preparation/role claims; it makes no
historical completion or stopped-worker claim. INITIAL NO_PLAN validates the nonce
syntax only: preparation claims do not retain its admission JOB nonce after all
scratch disappears. FIRST additionally matches its surviving admission claim.
Presence-only inspection is never semantic nonce validation or deletion authority;
actual deletion requires the complete independently bound admitted result/plan.

`expectedFingerprint` is the complete latest CHECKED result-envelope fingerprint,
not the core verification hash, source snapshot hash or no-check envelope hash.
FIRST requires its exact attempt and JOB nonce; `previous` is the complete exact
INITIAL envelope retained separately, never a reply-selected predecessor. Results,
requests, session paths and callback references are captured before asynchronous
work. No model-selected backend, filesystem observer or command is accepted by a
native endpoint: there is no such endpoint for this slice. `observe` is a trusted
fixed host backend adapter; filesystem/scope injection supports model-free tests.

Before ANY cleanup, the caller must have reviewed/used or deliberately discarded
both complete results as applicable, retained all needed source/report/check logs
and provider-outcome evidence OUTSIDE remote scratch, and established foreground
and external build users idle. The raw API cannot certify that human review or
external retention happened. `used|discarded` plus a nonempty bounded summary bind
the cleanup intent, not test success. Local review-mirror disposal is independent
and is never performed or authorized by these APIs.

Complete independently retained result envelopes are supplied on EVERY explicit
continuation, including after source/task/check artifacts disappear. Compact
cleanup plans are not an archive and do not redundantly embed up to two 120 MiB
source/log envelopes. FIRST copied revision evidence is validated with the supplied
INITIAL envelope, including its previously frozen fingerprint/file digest/size.
Expected task/profile/runtime/source/policy/check/role bindings come from the
original validated task/preparation/admission proofs, never from envelope assertions
alone. The independently supplied expected result hash still must match.

## Outcomes and current safety gates

Passed, failed, STALE and NOT_RUN checks can be explicitly discarded or used after
all binding and current-idle gates pass. A failed command is not missing evidence.
INCOMPLETE outcomes refuse, even if current scopes appear idle. Incomplete or
uncertain preparation/admission/check-dispatch/startup always refuses. No marker,
receipt, scope or result is recreated to make a task eligible.

Under ONE exclusive task lock, beginning cleanup collects the full current checked
result twice and validates exact source/registered private repository/worktrees,
refs, unchanged original main checkout, controls, admission and approvals. Both
collectors require positive worker startup/slice proofs, not backend terminal state
or absence of a startup marker. Checked FIRST separately validates both roles and
retains the original source/predecessor semantics.

Every planning, closing, inspection and removal checkpoint independently checks:

- actual execution host, exact runtime bytes/path and unchanged private parents;
- complete copied preparation/admission/role proofs against the independently
  retained results, current permanent claims and every nonce/attempt fence;
- current policy/template seals, profile/route/check/provenance bindings and the
  original protected source-input hashes in the immutable deletion inventory;
- both workers' CURRENT boot/cgroup liveness through `assertStoppedEvidence`,
  using the mandatory original containment bytes retained in their envelopes;
- complete current backend namespace/inventory, each job's exact receipt ID,
  creation time/task reference, no duplicate/foreign task labels and no active or
  uncertain task-related rows;
- WHOLE-host current check-journal/scope idle, plus exact full retained journals
  for every INITIAL/FIRST slot and no additional task slots/attempts;
- current root/mount identities, full or sealed-subset inventories and protected
  session/runtime/policy/template/dependency/control paths.

Before the closing seal, backend statuses must match the reviewed result exactly.
After sealing, known/receipted terminal-or-absent observations can permit deletion
continuation but never fabricate worker success, an exit code or replay permission.
Permanent bindings/approvals are rechecked after asynchronous backend/scope observers;
full inventories and control/manifest bytes follow cancellation callbacks. These
are repeated point observations, not an atomic filesystem transaction. Foreground
exclusivity remains the caller's independent responsibility.

After authorized removal of source, protected inputs are not re-created or
re-approved from absence. Their original inventory digests must match the still
independently sealed approved template. Shared environment/vendor/executable paths
are preserved, not re-prepared or refreshed by cleanup.

## Ownership, budgets and shared storage

Only the original three per-task roots are owned:

1. `<remoteSourceRoot>/<task>.worktrees`;
2. `<remoteSourceRoot>/<task>`;
3. `<state>/<task>`, including its shared INITIAL/FIRST `build-output`.

External broker runtime sockets/directories are not swept or adopted. Normal broker
shutdown owns its exact ephemeral listener directory; abnormal leftovers require
separate reconciliation. Permanent check registry/slot/claim/dispatch/startup data,
nonce/attempt/candidate/preparation fences, task locks, backend history/logs, shared
prepared dependencies, services, controller journals, local source and mirrors are
outside these deletion roots and remain untouched.

The shared no-follow descriptor-based inventory/removal engine now has an EXPLICIT
`checkedOutput: true` option, used only for the checked scratch root. Default
no-check callers keep their previous limits and behavior. Fixed checked limits:

| Data | Limit |
|---|---:|
| Combined inventoried entries across all three roots | 100,000 |
| Ordinary combined expanded file/link bytes | 256 MiB |
| Scratch-root `build-output/` descendant bytes only | 16 GiB |
| Compact cleanup-plan JSON | 64 MiB |
| Existing depth/path/type/ownership/inode/device constraints | unchanged |

A similarly named directory under source, Git or another scratch subdirectory gets
NO larger allowance. A symlink or file named `build-output` is not a traversable
output root. Oversize refuses without omission/truncation or automatic limit
increases. Permitted source/result envelopes can still be too large for these
combined cleanup bounds; eligibility is not cleanup capacity certification.

Regular files are hashed in fixed-size chunks through held no-follow descriptors;
symlinks are hashed/unlinked as target bytes and NEVER traversed. Hardlinks, special
files, foreign owners, changed/replaced data and mounted payloads refuse. Owner
access can be restored only on held original readonly child directories, not files,
symlinks or shared targets. Protected paths include missing leaves beneath existing
aliases; dangling symlink protection paths refuse rather than being assumed disjoint.
Linux mount-root coordinates additionally reject ancestor bind aliases of protected
session/dependency/control storage, including same-device aliases. The existing
pure mount-coordinate validator is reused with EXECUTION-host paths only.

## Immutable plan and explicit interruption continuation

To keep existing launch guards effective immediately, the new API uses the already
recognized `remote-cleanup.json` / `remote-cleanup-closing.json` names for INITIAL,
and `remote-revision-cleanup.json` / `remote-revision-cleanup-closing.json` for FIRST.
It NEVER adopts their legacy formats. Plans use `version:1` with distinct
`kind:"remote-checked-cleanup"` and an explicit INITIAL/FIRST selector; strict
schema/role validation prevents automatic format detection or downgrade. Existing
no-check validators refuse these kinds/checked tasks. Mixed controls refuse.

Ordering:

1. Validate/collect current results, registrations/source, complete evidence,
   current external gates and exact inventories; honor cancellation and recheck.
2. Exclusively fsync the compact plan and its directory. It binds original task,
   roles/proofs, expected result/predecessor hashes, runtime/parents, fixed limits,
   exact disposition/summary and immutable root/entry inventories.
3. Revalidate FULL original data/gates; atomically persist/sync the ORIGINAL task
   as `closing:true`, without changing nonce/model/plan.
4. Revalidate FULL original data/gates again, then exclusively fsync the distinct
   closing seal binding task/attempt/JOB nonce and exact plan fingerprint.
5. Only then remove worktrees -> main private repository -> scratch payload.
   Recheck current gates/inventories/protections between roots. Keep manifest,
   plan and closing seal until last; sync removals and the parent directory.

No collector is invoked against a retained PLANNED marker: checked collectors
correctly refuse cleanup state. Instead, PLANNED continuation requires the exact
original immutable inventories plus independently validated results, registration
provenance and fresh external bindings/statuses. A changed byte, inode, protected
input or extra file refuses, even if a later source tree looks equivalent.

| Retained state | Explicit behavior |
|---|---|
| Plan only, original task not closing | All original data must remain exact |
| Closing flag but no seal | All original data must remain exact before sealing |
| Durable closing seal, some expected files/roots missing | Validate remaining subset and fresh current external gates |
| Task/Git/check artifact files gone, seal intact | Use copied validated bindings + externally retained complete envelopes; never reconstruct scratch |
| Different intent/result/role, changed files, missing permanent fence, corrupt proof or active/unknown scope | Refuse and retain remaining evidence |
| No plan / last-unlink or lost-reply ambiguity | Current presence only, never fabricate historical completion or ACK |

The plan hash and closing seal detect corruption; they are NOT authentication
against a malicious compromised host owner. No permanent disposal claim, external
completion archive, sweeper, reaper, auto-resume or worker/check retry is added.
A successful response names the three removed roots and says
`localMirrorCleanup:false, archived:false`; it does not prove physical disk
reclamation, accepted code, passed checks, readiness, integration or publication.

## Model-free verification and remaining native boundary

`test/check-runner.test.mjs` exercises actual temporary Git/preparation/admission,
fsync/locks/journals and fake backend/scopes. Checked cleanup cases cover both roles,
full retained logs/journals, failed/stale/not-run eligibility, incomplete refusal,
PLANNED/closing/sealed interruptions, missing task/source data, role/nonce/proof drift,
extra data, protected/dangling aliases, captured inputs and late guard changes.
Synthetic final-unlink fixtures also cover a lone surviving plan after seal loss,
then an empty root without a witness: neither can fabricate completion or ACK.
INITIAL NO_PLAN's syntactic-only nonce handling is tested alongside actual deletion
refusal with a mismatched JOB nonce.
`test/cleanup-tree.test.mjs` covers explicit output-budget isolation, virtual upper
bounds, real sparse output above 256 MiB with streaming capture/removal and unchanged
legacy refusal. It does NOT allocate or hash a full 16 GiB tree as a stress test.

These are not live service deletion, power-cut certification or native remote
systemd/model/Bazel qualification. Native controller/SSH/tool wiring, versioned
inert-source transfer allowances, deliberate publication/pins/policy approvals,
independent remote preparation/activation and bounded live checked qualification
remain separate work and authorization gates.
