# Native payload-4 checked execution candidate

This is source wiring, not a deployed/approved remote environment. Compatible
publication/pins, independently prepared and approved REMOTE v2 templates and
policy, activation on both hosts and bounded live qualification remain separate
operator gates. No local v1 seal, discovery response or green model-free suite
substitutes for those gates. Hosted-model/auth expansion is not part of this
candidate; preserve the explicitly configured Pi/Qwen medium route.

## Independent selection and frozen provenance

Payload 4 adds `checked` to the exact execution contract. Its data-only catalog
has `executionUid`, `runtimePath`, `policy={path,sha256}` and a sorted unique list
of at most 32 profiles. Each profile has:

- `id` and original `repository={id,controllerPath}`;
- `verification={command,args,prepared={path,sha256}}` sealing a REMOTE version-2
  template, not local preparation or a provisioning request;
- the exact ordered nonempty `checks` plan;
- `sourcePolicy={version:1,inertAgentFiles}` with the existing exact inert paths.

The catalog is separately pinned in controller and host configuration, bounded
to 512 KiB, and frozen with the execution contract into durable controller intent.
Discovery can only advertise matching profile IDs/plans; it cannot approve paths,
commands, source allowances, templates or credentials. The model selects a host,
checked environment and profile plus its exact checks, never remote preparation
paths. Repository identity/provenance is independently validated before source
export. Approved linked checkouts are not source migration or clones.

The payload-4 endpoint advertises `implementation-checked` only. Its raw runtime
retains the three environment descriptors required by the existing v2 operator;
that is not permission to submit no-check tasks through payload 4. Payloads 1/2/3
retain their own unchanged schemas, limits, policies and runtime approvals.

## Native tools and evidence

The existing six delegate tools are extended, not replaced. Remote discovery
exposes approved verification plans. Submission requires an exact profile/plan.
Review distinguishes worker state, per-check historical/derived outcomes,
evidence completeness and current liveness. `delegate_review` with `logs=true`
reads the worker log; adding `checkIndex` selects a bounded exact-attempt check
log. Status/log observations allocate no check slots, retry nothing and never
prove acceptance or stopped descendants from a worker exit code.

Complete INITIAL/FIRST checked envelopes are retained in durable local controller
storage before inert mirror handoff. FIRST binds the separately retained INITIAL
predecessor, inherits host/workspace/profile/checks/source policy and is limited
to ONE follow-up. No INITIAL check pass is inherited. Complete evidence does not
mean passed tests: failed, STALE and NOT_RUN outcomes are distinct from INCOMPLETE.
Pure local receivers and review projections always leave current liveness
UNVERIFIED and acceptance false. Source integration remains explicit.

## Versioned whole-message framing

Fixed-command authenticated SSH carries bounded JSON objects, not archives,
remote shell commands, chunked streams or resumable transfers. Source envelopes
keep the 96 MiB cap; each checked result keeps its distinct 120 MiB cap. Payload-4
operation-specific bounds add at most 1 MiB control overhead:

- preparation carries one source envelope;
- FIRST preparation and INITIAL cleanup/inspection carry one retained result;
- FIRST cleanup/inspection carry the full current result and independent INITIAL
  predecessor (at most 241 MiB total);
- collection returns one complete checked result plus bounded framing;
- ordinary control/status/log messages stay at most 1 MiB.

Each embedded envelope is independently bounded/validated; oversized/incomplete
messages refuse, never truncate or omit evidence. Old payload limits are unchanged.

## One-shot recovery and separate cleanup guards

Controller preparation, admission, collection, review and remote cleanup retain
separate durable fences and exact request/reply records. Authenticated admission
metadata is retained before collection; collection cannot supply its own approval.
SSH exit is not worker/check completion. Lost replies, UNKNOWN, KILLED and absent
jobs never authorize replay, repair, another nonce/candidate, provider changes or
local fallback. Existing handles remain bound to the exact host/configuration.

Remote cleanup requires reviewed, independently retained complete results,
current host worker/check idle proofs, original runtime/policy/template bindings
and exact original roots. Full retained envelopes accompany checked cleanup and
inspection; hashes alone are insufficient after scratch loss. Native remote
cleanup is one-shot. Its interrupted transactions remain inspect-only; internal
raw subset-continuation APIs are NOT exposed by this candidate.

Local inert-mirror disposal has its own identity/content/session guards and
requires all four acknowledgement fields: device, inode, materialization and
reviewSha256. INITIAL and FIRST mirrors remain separately accounted for. Complete
results and controller journals remain outside disposable mirrors and remote
scratch. Neither cleanup path integrates source, accepts work, refreshes auth,
prepares dependencies, signals workers or sweeps unknown data.
