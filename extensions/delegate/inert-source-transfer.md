# Inert agent data in checked source snapshots

This is an INTERNAL checked-source allowance, not native remote payload-4
readiness. Native tools/SSH selection, runtime/policy/preparation activation and
live qualification remain disabled/separately gated. Default source transfer and
legacy no-check consumers remain strict. No source, policy, pin or credentials
are published or approved by these functions.

## Independent approval and version boundary

The existing source-policy grammar is exactly:

```json
{"version":1,"inertAgentFiles":[".agents/skills/gitea-ci/SKILL.md",".agents/skills/mailhub-analysis/SKILL.md",".agents/skills/mailhub-analysis/contract.json"]}
```

A sorted exact subset (including empty) is valid; duplicates, other paths, wildcard
allowances, wrong case and symlink modes are not. This is path approval, NOT skill
or instruction approval. The remote task/template/profile/policy and original
controller provenance must independently bind that same list. Never learn the
expected permission from source or result bytes.

Source snapshot versions are independent of payload protocol versions, environment
interface versions and prepared-template versions:

| Independently supplied `options.sourcePolicy` | Accepted/emitted source snapshot |
|---|---|
| Absent or empty | Existing version 1, byte-identical canonical fields/hashes |
| Nonempty exact approved list | Version 2 with matching policy, even if every approved file is absent |

A version-2 snapshot contains `sourcePolicy` after `version` and before
`objectFormat` in canonical field order. The entire policy is inside the source
fingerprint. Version 2 without independent expected policy refuses. Version 1 with
an expected nonempty policy refuses; a payload cannot downgrade by omitting agent
files or its policy field. Changed/missing policy never falls back to default
acceptance or silently upgrades a retained task.

## Explicit primitive interfaces

`source-transfer.mjs` accepts optional LAST `{sourcePolicy}` options on:

- `exportSourceSnapshot(repo, runtime, options)`;
- `validateSourceSnapshot(value, options)`;
- `sourceTrees(entries, options)`;
- `verifySourceBaseline(repo, runtime, validatedSource, head, options)`;
- `verifyCleanSourceHead(repo, runtime, head, options)`.

`remoteSourceBase(source, options)` shares the same explicit validator boundary.
No options keeps legacy behavior. Unknown selectors refuse; options are copied/
canonicalized before asynchronous source operations. Source export is data capture,
not host/disclosure approval: its trusted caller must choose permission explicitly.
Host preparation independently matches the checked plan against the sealed remote
approval template BEFORE any permanent preparation claim.

Low-level `sourcePath(path, {sourcePolicy, mode, directory})` permits an exact agent
FILE only with regular Git mode `100644|100755`. A mode-less call cannot grant that
exception. `directory:true` permits only necessary structural prefixes of approved
paths, never a directory serialized as a file. Filesystem readers separately check
actual type/mode, user ownership, single links and no-follow parents before reading.

All original source bounds, binary/new/deleted/executable fidelity, original HEAD,
semantic index/staging provenance, raw attributes, no-filter/no-hook Git calls,
UTF-8/traversal/type and symlink-graph rules remain. Public byte/entry limits do not
increase. Ordinary ignored-cache pruning remains; unsupported transferred/tracked
control source refuses rather than being redacted. Symlink TARGET validation NEVER
receives allowances: links into/through `.agents` or other control components still
refuse. `.git`, `.pi`, `.claude`, `.gitmodules`, nested/wrong-case agent paths and
other nonapproved controls remain unsupported.

## Per-task content freezing and namespace behavior

Approval pins paths. The original source snapshot pins exact bytes, Git mode and
presence for that task. Original HEAD and final dirty baseline may differ normally
before submission, including staged/unstaged/new/deleted agent data. Import creates
a private clean base containing the FINAL dirty baseline, not a reconstruction of
the controller's staging area.

`inert-source-lifecycle.mjs` derives options only from independently bound checked
task metadata. Before worker/check/collection operations, `assertTaskInertSource`
compares both current HEAD and working agent entries with that immutable imported
base. It checks SHA256 content as well as Git blob identity, mode and presence.
Ordinary implementation edits remain valid; inert-file edits/additions/deletions/
mode changes refuse. The host inspects the ENTIRE private `.agents` tree, including
Git-ignored entries, with no-follow descriptors and fixed structural/type/ownership/
mount guards. Unlisted or hidden agent data cannot bypass this check.

Fresh checked preparation creates a private empty `.agents` directory when the
nonempty policy's files are all absent. This is structural private state, not an
invented Git source entry. The existing raw checked namespace can therefore RO-bind
that root even for absent files, preventing later creation through the writable
source mount. SDK write guards still forbid agent/Git configuration writes.
Automatic skill/extension discovery remains disabled; the worker prompt explicitly
labels these files untrusted DATA rather than repository guidance or skill approval.
Raw executable bits are preserved for Git/source fidelity, NOT automatic execution
permission or a new OS no-exec guarantee. Review mirrors remain regular 0600 files
with executable modes only as metadata.

## Results, local review and remote cleanup

Checked INITIAL/FIRST collectors, source rechecks and role preparation/admission
use the independently frozen task policy. Pure INITIAL receiver validation requires
both its independently retained binding and the original controller source snapshot;
it compares inert data to the original DIRTY baseline. FIRST additionally requires
the independently retained exact INITIAL envelope and refuses changed inert data
against that predecessor. A syntactically valid, re-hashed source/result envelope
cannot authorize a changed inert file. Host retention validation alone is not
controller provenance, current liveness or integration approval.

Local checked mirrors validate those same independently supplied source/results
before materialization. Later LOCAL controller changes are reported as source drift,
not silently integrated or repaired. Local mirror cleanup reconstructs only the
validated inert data plan and retains its separate identity/content/closing guards.

Checked remote scratch cleanup validates the policy and each frozen inert entry
against its immutable pre-deletion inventory and independently retained current
result, including absence, Git executable mode and SHA256 bytes. This still works
after sealed deletion removes source/Git/task metadata; it never learns a new policy
or file set from remaining data. Permanent journals/fences and all existing current
scope/backend/approval gates survive and remain mandatory. No-check cleanup and
no-check result/mirror validators retain strict source-v1 refusal of this allowance.

## Verification boundaries

Source tests cover legacy byte identity, version/policy mismatch and downgrade
refusal, dirty HEAD/baseline/new/deleted/executable data, canonical hashes, mode-less
and malformed selectors, control/symlink attacks and caller-option capture.
Lifecycle fixtures cover checked INITIAL/FIRST, fresh checks, inert local mirrors,
remote/local disposal, hidden/unlisted/changed agent data and all-files-absent roots.
Re-sealed source mutation and sealed cleanup without source/task metadata are
separate regression cases. All use synthetic repositories and fake execution/scope
adapters: they do not establish native transport, actual model execution, resource
containment or remote live readiness. Publication/pins, independently reviewed
remote approvals/preparation and bounded live qualification remain separate gates.
