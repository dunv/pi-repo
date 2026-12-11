// Source-only remote preparation contract. NOT a launcher, admission API, or
// permission to expose checked execution. Local version-1 approvals stay local.
import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, normalize, join } from 'node:path';
import { createHash } from 'node:crypto';
import { keys, validHost, sameHost } from './host-protocol.mjs';
import { preparedShape, seal, sealedJSON } from './prepared.mjs';
import { inertSourcePolicy } from './inert-source-policy.mjs';

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const absolute = value => typeof value === 'string' && value !== '/' && value.length <= 4096
  && isAbsolute(value) && !value.endsWith('/') && normalize(value) === value && !/[\x00-\x1f\x7f]/.test(value);
const fail = () => { throw new Error('Remote check preparation mismatch; retain evidence, re-prepare/approve explicitly outside workers'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function repository(value) {
  if (!keys(value, ['id', 'controllerPath']) || typeof value.id !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.id) || !absolute(value.controllerPath)) fail();
  // This is frozen CONTROLLER provenance, not a path to access on the host.
  return { id: value.id, controllerPath: value.controllerPath };
}
function descriptor(value) {
  const result = seal(value);
  if (!absolute(result.path)) fail();
  return result;
}
function checkPlan(value) {
  // Reuse the local strict data-only input/target grammar without borrowing any
  // local repository or policy approval. Reject duplicate plans as ambiguous.
  const plan = preparedShape({ version: 1, repository: '/shape-only', policySha256: '0'.repeat(64),
    sourceInputs: [{ path: 'shape-only', sha256: '0'.repeat(64) }], checks: value, operator: {} }).checks;
  const canonical = plan.map(check => ({ kind: check.kind, targets: [...check.targets] }));
  if (new Set(canonical.map(check => JSON.stringify(check))).size !== canonical.length) fail();
  return canonical;
}

export function remotePreparedTemplateShape(input) {
  const value = structuredClone(input);
  if (!keys(value, ['version', 'kind', 'repository', 'executionHost', 'policySha256', 'sourceInputs', 'checks', 'sourcePolicy', 'operator'])
    || value.version !== 2 || value.kind !== 'remote-prepared-check-template' || !validHost(value.executionHost)
    || !hash(value.policySha256)) fail();
  const origin = repository(value.repository), checks = checkPlan(value.checks);
  const shape = preparedShape({ version: 1, repository: origin.controllerPath, policySha256: value.policySha256,
    sourceInputs: value.sourceInputs, checks, operator: value.operator });
  for (const input of shape.sourceInputs) {
    // Agent-control files are never protected dependency/toolchain inputs.
    if (input.path.split('/').some(part => ['.git', '.pi', '.agents', '.claude', '.gitmodules'].includes(part.toLowerCase()))
      || /[\x7f]/.test(input.path) || Buffer.from(input.path).toString('utf8') !== input.path) fail();
  }
  if (!keys(value.operator, ['type', 'environment', 'vendor', 'executable']) || value.operator.type !== 'bazel-vendor-v1') fail();
  const operator = { type: 'bazel-vendor-v1', environment: descriptor(value.operator.environment),
    vendor: descriptor(value.operator.vendor), executable: descriptor(value.operator.executable) };
  if (new Set([operator.environment.path, operator.vendor.path, operator.executable.path]).size !== 3) fail();
  return { version: 2, kind: 'remote-prepared-check-template', repository: origin,
    executionHost: { version: value.executionHost.version, id: value.executionHost.id, machineIdSha256: value.executionHost.machineIdSha256 },
    policySha256: value.policySha256, sourceInputs: shape.sourceInputs.map(input => ({ ...input })), checks,
    sourcePolicy: inertSourcePolicy(value.sourcePolicy), operator };
}

const stamp = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
async function inputDigest(path) {
  if (await realpath(path) !== path) fail();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || before.nlink !== 1n
      || before.mode & 0o022n || before.size > 64n * 1024n * 1024n) fail();
    const data = Buffer.alloc(Number(before.size) + 1), { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== Number(before.size) || stamp(before) !== stamp(await file.stat({ bigint: true }))
      || stamp(before) !== stamp(await lstat(path, { bigint: true })) || await realpath(path) !== path) fail();
    return createHash('sha256').update(data.subarray(0, bytesRead)).digest('hex');
  } finally { await file.close(); }
}

// Expected identity MUST come from independently frozen controller/host bindings,
// never be learned from the manifest/result itself. The caller must separately
// validate the transported whole-source fingerprint, imported repository identity,
// current admission/attempt, operator policy and prepared dependency payload.
// The pure matcher validates approval data ONLY. The asynchronous validator
// below additionally verifies protected filesystem source inputs.
export function matchRemotePreparedTemplate(template, expected) {
  const request = structuredClone(expected);
  if (!keys(request, ['executionHost', 'policySha256', 'repository', 'checks', 'sourcePolicy'])
    || !validHost(request.executionHost) || !hash(request.policySha256)) fail();
  const origin = repository(request.repository), checks = checkPlan(request.checks), policy = inertSourcePolicy(request.sourcePolicy);
  const manifest = remotePreparedTemplateShape(template);
  if (!sameHost(manifest.executionHost, request.executionHost) || manifest.policySha256 !== request.policySha256
    || !same(manifest.repository, origin) || !same(manifest.sourcePolicy, policy)
    || !checks.every(check => manifest.checks.some(allowed => same(check, allowed)))) fail();
  return manifest;
}
export async function validateRemotePreparedTemplate(template, expected) {
  const request = structuredClone(expected), approved = descriptor(template);
  if (!keys(request, ['executionHost', 'policySha256', 'repository', 'checks', 'sourcePolicy', 'source']) || !absolute(request.source)) fail();
  const { source: _source, ...binding } = request;
  const manifest = matchRemotePreparedTemplate(await sealedJSON(approved), binding);
  const root = await lstat(request.source, { bigint: true });
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== BigInt(process.getuid()) || root.mode & 0o022n
    || await realpath(request.source) !== request.source) fail();
  for (const input of manifest.sourceInputs) {
    if (await inputDigest(join(request.source, input.path)) !== input.sha256) fail();
  }
  const after = await lstat(request.source, { bigint: true });
  if (root.dev !== after.dev || root.ino !== after.ino || root.mode !== after.mode || root.uid !== after.uid
    || await realpath(request.source) !== request.source) fail();
  return manifest;
}
