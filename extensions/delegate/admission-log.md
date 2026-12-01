# Read-only admission inspection and logs (protocol 3)

**Source-only; NOT an installed remote execution workflow.** The fixed SSH
[host protocol](host-protocol.md) now deliberately advances to **3**, adding only
`inspect-revision-admission` and `admission-log`. Protocols 1/2 and old operator
configs refuse; there is no version downgrade, automatic config/pin migration or
fallback. Matching client, runner and private operator metadata must be published
and deliberately pinned together later. No endpoint, credentials, source pin,
approval, deployment or model-facing remote selector is installed here.

The limits remain **8 KiB request / 1 MiB response / 16 KiB log byte slice**.
Source/result envelopes MUST NOT pass through this read-only protocol. Discovery
still says remoteExecution=false and readinessVerified=false. Read-only host
inspection/logging is not authentication preparation or v2 isolation approval.

## Exact first-revision inspection

```text
{protocol: 3, requestId, operation: "inspect-revision-admission",
 expectedHost, task, attempt, nonce?}
```

Task/attempt/request IDs are full UUIDs, host independently pinned. Attempt is
explicit and cannot be null; this is the FIRST candidate only. `nonce` is the
separate revision JOB admission nonce, never initial or preparation identity.
Omitting it recovers that job nonce from the permanent admission claim after a
lost reply. A candidate with no admission claim has no job to inspect and refuses;
preparation inspection remains a different internal API.

The runner invokes the existing shared `inspectRemoteRevisionAdmission`, under
its host-local shared task lock. It returns only validated path-free fields:

- task, exact attempt/job nonce and executionHost;
- CONFIRMED/UNCERTAIN admission, independently observed backend phase/ID/exit;
- CLAIM_RECORDED, INTENT_RECORDED, RECEIPT_RECORDED or ADMISSION_RECORDED;
- submissionBound, receiptVerified, runtimeMatches;
- accepted=false and recovery=INSPECT_ONLY.

The initial manifest is immutable, so no synthetic manifestBound/current-task
pointer is invented. Claim-only evidence has runtimeMatches=null, no submission
or receipt verification, phase ADMISSION_UNKNOWN and admission UNCERTAIN. It
remains inspectable after mutable task scratch loss; this does not prove whether
an unrecorded queue action happened. Once an intent exists, runtimeMatches is an
actual byte/path comparison; false remains false, not approval/readiness.

A receipt must match current label/task reference/numeric ID/creation time before
receiptVerified=true. Complete means ADMISSION transaction only, not worker
completion. Missing row plus complete is ABSENT with no exit; missing row plus
incomplete is ADMISSION_UNKNOWN. UNKNOWN/KILLED/LOCKED and unavailable backend
never authorize add/enqueue replay, provider action, repair or cleanup. Only
observed EXITED can carry an exit code. Contradictory schema/records refuse.

The older `inspect-admission` still explicitly addresses INITIAL work. Ordinary
`status`/`log` continue to refuse admission-managed tasks; they cannot silently
strip uncertainty or choose the latest attempt.

## Receipt-bound logs, including interrupted enqueue

```text
{protocol: 3, requestId, operation: "admission-log", expectedHost,
 task, attempt: null|FIRST_ATTEMPT_UUID, nonce, offset?, limit?}
```

The attempt and job nonce are REQUIRED. Null selects the initial historical job;
a UUID selects that exact first revision. Even with a pending revision, an
explicit null/initial-nonce request returns only the initial job, never labels it
current revision output. Wrong/foreign/preparation handles, extra paths, argv,
backend selectors or recovery fields refuse.

The host calls `readAdmissionLog(runtimePath, input, {backend})` in
`admission-log.mjs`. It copies/validates input, seals the CURRENT runtime bytes and
holds a shared host task lock across two existing admission inspections and the
log read. Compatible nested shared inspector locks do not upgrade to exclusive.
Workers may run and write source/reports while queries execute; logs/status do not
need source-idle checks or source freshness and do not claim stopped descendants.

Before reading, a valid durable receipt must match a CURRENT backend row. Claim-
and intent-only evidence cannot authorize reading a numeric log file even when
an unreceipted stashed row is visible. A receipt without completion marker CAN
read logs: enqueue may have succeeded before its reply/controller was lost. This
never repairs the marker or completes/repeats enqueue.

The path comes solely from the trusted backend's receipted numeric ID, never a
request path. The shared no-follow/nonblocking regular-file log reader refuses
leaf symlinks, FIFOs and missing logs. Returned data is only `{status, log}`:
status is the FULL initial/revision inspection projection, not an ordinary phase
that hides incomplete admission. The remote pathname is stripped. Position/size
are original byte bounds; UTF-8 replacement is bounded to three encoded bytes per
source byte. Default tail is 4096 bytes; requested limit is 1..16384. Full logs
remain backend-owned, never truncated/deleted by queries.

After reading, inspection repeats and revalidates the receipt ID AND creation
time, namespace/task/nonce and current presence. Phase may progress from running
to exited while reading; admission stage and runtime comparison cannot silently
change. Current runtime bytes must remain identical throughout the query, even
if the original sealed runtime already differs. Stable historical mismatch is
readable with runtimeMatches=false; it never grants launch/config/seal approval.
Absent/replaced/duplicate rows, changed namespace/runtime or contradictory records
fail without returning log text. Backend failures and arbitrary diagnostics are
sanitized to fixed codes; disconnected SSH is never automatically retried.

Log bytes are untrusted and may contain secrets, terminal controls or instructions.
They are never model/provider success, stopped-descendant, publication, acceptance,
integration or cleanup authority. Redaction/presentation remain the caller's duty.

## Verification and remaining boundary

`test/admission-log.test.mjs` uses real temporary Git/locks/private files and fake
Pueue/SSH executables. It covers discovery/version refusal and unchanged limits,
all admission stages, nonce recovery, active/unknown/killed/absent evidence,
initial versus revision logs, receipt-only enqueue uncertainty, lost scratch,
phase progress versus receipt-ID/time replacement, wrong namespace/host/attempt,
corrupt records, source edits while running, runtime drift, bounds/UTF-8/symlink/
FIFO refusal, strict response schemas, fixed CLI/bootstrap/SSH round trips and
single-attempt disconnect behavior. Queue add/enqueue counts never change during
queries. No live worker, daemon, model, auth, service or systemd is invoked.

The separate [first-revision remote cleanup API](remote-revision-cleanup.md) now
validates original/current proof and scopes through sealed subset removal. Still
required: subsequent same-host revisions, durable controller intent storage and
bounded authenticated mutation/source/result/cleanup transport/tools. Remote v2 operator evidence views/auth/check profiles,
compatible source publication/pins, activation/deployment and bounded live tests
remain separate approvals. Do not enable merely because read-only fake SSH works.
