# Paperclip concepts relevant to remote delegates

This is a focused architecture comparison, not adoption of Paperclip as a runtime,
an instruction to install it, or evidence that our execution target is ready.

## Sources inspected

- Paperclip commit `7851c2d1e34944d0eb3cc26da48e620bb8f30c63`:
  [runner architecture and correctness boundaries](https://github.com/paperclipai/paperclip/blob/7851c2d1e34944d0eb3cc26da48e620bb8f30c63/.agents/skills/create-external-bot-integration/references/runner-architecture.md).
- Same commit:
  [native-backend-factory.ts](https://github.com/paperclipai/paperclip/blob/7851c2d1e34944d0eb3cc26da48e620bb8f30c63/packages/paperclip-runner/src/backends/native-backend-factory.ts).
- Public [Runner setup/providers](https://docs.paperclip.ing/reference/adapters/paperclip-runner/)
  and [adapter UI parser contract](https://docs.paperclip.ing/reference/adapters/adapter-ui-parser/),
  consulted 2026-12-02; these live docs are not pinned source attestations.

The architecture document itself labels some implementation anchors historical;
only the current backend factory above was independently inspected here. Do not
assume every illustrative recovery rule has been verified in current executable
code. No full checkout, install or Paperclip execution was required.

## Concepts to preserve or adopt

| Concept | Application here |
| --- | --- |
| Separate controller, execution target, workspace and model/provider identities | Keep executionHost independent of model/backend; perform locks, process/scope observation and filesystem effects on the owning host, not a local proxy. Already fundamental to our contracts. |
| Distinct durable facts, not one connected/done boolean | Keep intent, admission receipt, current backend/scope evidence, result collection, main-agent acceptance and cleanup acknowledgements separate. An SSH ACK is never workload completion. Already implemented; preserve through revisions/checks. |
| Identity plus argument digest for side effects | Keep frozen UUIDs, request hashes and pre-send fences. Conflicting arguments refuse. A possible effect with a lost result remains unknown; do not generate a new identity. Our stricter policy does not resend mutations, even when a foreign system offers receipt-based idempotent replay. |
| Capability contracts only expose shipped implementations | The inspected backend factory explicitly refuses unavailable provider implementations despite persisted future-provider contracts. Likewise, advertise only the complete lifecycle: initial no-check execution must not imply revisions/checks. Use an explicit new wire contract and runtime/policy approval for writable execution. |
| Actual-target readiness, separate from model access | Discovery/evaluation can validate configuration, but live host namespace/scope/toolchain and model access need their own approved qualification. No catalogue or local preparation seal certifies remote readiness. |
| Structured transcript events | A useful later observability improvement is a bounded versioned event stream with tool-call/result correlation IDs, errors and durations, retaining plain-text fallback. Existing textual progress is useful, but not a structured receipt/result API. Keep UI parsing separate from authoritative lifecycle state and redact secret-bearing arguments. Not implemented by the initial writable slice. |
| Follow-up scheduling cannot race completion | When adding revision chaining/notifications, bind the explicit predecessor attempt/result and fence the candidate before admission. A notification is only a hint to query current evidence; it must not create another attempt. Our workflow has no autonomous comment/wake scheduler to import. |

## What not to copy

- No Rust rewrite or company/task orchestration server is needed for our fixed SSH
  runner. A language split is not itself a correctness or isolation improvement.
- No automatic fresh-session replacement, retry, credential refresh, SDK/runtime
  bootstrap, provider switching or permissive fallback. Paperclip's broader
  provider/lifecycle policies are not our authorization contract.
- No warm-session reuse or controller takeover based only on a reachable process.
  Frozen host/runtime/source identities and actual scope/task locks still decide
  what can run or be removed. Missing evidence remains a blocker.
- No callback listener or web-facing control plane merely for progress updates.
  Any future completion notifications need authenticated bounded references and
  fresh host queries; they cannot authorize replay, acceptance or deletion.
- No claim that a private working directory confines processes. Keep the actual
  OS boundary, descendant supervision, private credentials and offline checks.

The immediate value is preserving clear identity/evidence/capability boundaries
while connecting existing lifecycle code, not importing a new orchestration stack.
