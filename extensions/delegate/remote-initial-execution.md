# INITIAL remote no-check execution (payload protocol 2)

This source slice connects the existing writable INITIAL lifecycle to the remote
tools. It is not a deployment, policy approval or live writable-execution claim.
The separately provisioned [protocol-1 source-review workflow](remote-source-review.md)
remains read-only. Existing handles/configurations keep their exact frozen version,
source/runtime/policy hashes and endpoint; there is no version negotiation fallback.

## Explicit capability boundary

Payload protocol **2** has the same fixed SSH operations and byte limits as payload
protocol 1. Its contract and outer request/response must all name version 2. This
is not read-only host protocol 3 or environment interface v1. Configuring a version
without its separately approved runtime refuses before source disclosure/admission.

The remote runtime must explicitly declare:

```json
{
  "remoteExecutionProtocol": 2,
  "environmentProtocol": 2,
  "environmentPurposes": ["source-review", "implementation"],
  "profiles": {}
}
```

Both exact environment entries must be provided, with existing v2 isolation,
launchers, exact model/effort routes and the same independently approved policy
seal. Source-review retains read-only capabilities; implementation adds edit/write
but no shell, commit, delegation, publication or checks. Unknown purposes, checked
profiles and nonempty check plans refuse. Ordinary non-narrowed v1/v2 runtimes
retain their existing three-environment contract.

Protocol-2 `describe` returns exact per-environment capabilities, isolation,
verificationProfiles (empty) and model routes. Tools select from the requested
remote environment, never the local registry or another environment's routes.
Discovery has `checks: false`, `revisions: false`, `readinessVerified: false`.
Discovery is not model/auth/filesystem/resource readiness certification.

The no-auth Python operator requires the distinct
`nixos-remote-no-check-v2` policy operator name alongside the runtime opt-in. Merely
adding a runtime flag cannot reinterpret `nixos-remote-source-review-v1` approval.
It uses a writable source bind ONLY for a frozen implementation task. Private Git,
control files and the sandbox stage stay read-only; real HOME, original source Git,
backend state, global claims and other tasks are absent. The route remains Pi,
`evo-x2/qwen3.8:27b`, medium thinking, existing no-auth loopback Ollama. Hosted
models/auth expansion is separate work. Worker host networking is not an egress
allowlist. Supervision and task locks remain outside the worker namespace.

## Lifecycle and review

Use the existing tools, with explicit executionHost and
`environment: "implementation"`, `checks: []`, no profile. The historical
`remote-review:<UUID>` handle prefix remains an identity format, not a read-only
capability assertion. It continues to route inspection, result collection and
cleanup to the owning host and exact retained controller contract.

The same durable intent/preparation/admission send fences precede single SSH
sends. Lost prepare/admit/collect/cleanup replies retain uncertainty and never
trigger resend, new identities, local workers, provider fallback or marker repair.
Host policy/route validation is independent of controller discovery. Admission,
collection and cleanup refuse tasks outside the endpoint's supported purposes.

Existing INITIAL result and cleanup APIs already support writable no-check tasks;
this slice reuses them rather than creating a parallel writable lifecycle. Complete
bounded source/artifact envelopes include binary, new, deleted, mode and link
results. Inherited dirty source is the baseline. Local mirrors remain inert files,
not worktrees, and collection is not acceptance or integration. The main agent
reviews all changes before explicit integration or discard. Remote/local cleanup
have separate current guards and retain durable controller evidence.

## Qualification and remaining gates

Model-free fixtures cover both protocol versions, exact explicit purpose narrowing,
old-policy refusal, read-only and writable mount plans, the native Pi tool path,
binary/new/deleted result collection and lost replies at every mutating stage.
The opted-in namespace probe uses a public immutable synthetic executable, not a
model, and tests both read-only and writable source while control/HOME/Git bounds
remain enforced. No dependencies or SDKs are provisioned by those tests.

Before enabling protocol 2, the owning Nix repositories still need a separately
reviewed candidate/site policy, compatible published source and controller pins,
explicit activation, and a bounded live writable smoke with actual cgroup/resource
and unrelated-service checks. Preserve matching old configuration/runtime evidence
for old/uncertain handles; never restart/reset the backend to upgrade tasks.

Protocol 2 still has no revisions or check-bearing collection. A separately
approved [payload protocol 3](remote-first-execution.md) exposes ONE FIRST same-host
follow-up, with its own immutable runtime/policy from INITIAL creation. It cannot
upgrade protocol-2 tasks. Arbitrary chaining remains unsupported; the internal
first-revision APIs do NOT establish arbitrary chaining. Checked
execution additionally needs exact prepared profiles, host-bound source provenance,
complete validated check evidence, offline credential-free namespaces and the
aggregate heavy-check lock. Do not advertise either capability until its complete
transport/operator/result/cleanup lifecycle exists and is qualified.
