// Independently pinned payload-4 catalog. Data only, never remote preparation.
import { isAbsolute, normalize } from 'node:path';
import { keys } from './host-protocol.mjs';
import { validateInput, verificationProfile } from './core.mjs';
import { seal } from './prepared.mjs';
import { inertSourcePolicy } from './inert-source-policy.mjs';
const fail = () => { throw new Error('Remote checked catalog missing/changed; no discovery approval, refresh or fallback'); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const absolute = p => typeof p === 'string' && p !== '/' && p.length <= 4096 && isAbsolute(p) && normalize(p) === p && !/[\x00-\x1f\x7f]/.test(p);
export function checkedCatalog(value, policySha256) {
  const v = structuredClone(value);
  if (Buffer.byteLength(JSON.stringify(v) ?? '') > 512 * 1024) fail();
  if (!keys(v, ['executionUid', 'runtimePath', 'policy', 'profiles']) || !Number.isInteger(v.executionUid) || v.executionUid < 0 || v.executionUid >= 4294967295
    || !absolute(v.runtimePath) || !Array.isArray(v.profiles) || !v.profiles.length || v.profiles.length > 32) fail();
  const policy = seal(v.policy); if (!absolute(policy.path) || policy.sha256 !== policySha256) fail();
  const ids = new Set();
  const profiles = v.profiles.map(p => {
    if (!keys(p, ['id', 'repository', 'verification', 'checks', 'sourcePolicy']) || typeof p.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(p.id) || ids.has(p.id)
      || !keys(p.repository, ['id', 'controllerPath']) || typeof p.repository.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(p.repository.id) || !absolute(p.repository.controllerPath)
      || !keys(p.verification, ['command', 'args', 'prepared']) || !Array.isArray(p.checks) || !p.checks.length
      || p.checks.some(c => !keys(c, ['kind', 'targets']))) fail();
    validateInput({ repo: '/catalog-shape', brief: 'data only', environment: 'implementation-checked', profile: p.id,
      backend: 'pi', model: 'fixture/model', thinking: 'medium', checks: p.checks });
    if (new Set(p.checks.map(c => JSON.stringify(c))).size !== p.checks.length || p.checks.some(c => new Set(c.targets).size !== c.targets.length)) fail();
    const verification = verificationProfile(p.verification);
    if (!absolute(verification.command) || !absolute(verification.prepared.path)) fail();
    ids.add(p.id);
    return { id: p.id, repository: { id: p.repository.id, controllerPath: p.repository.controllerPath }, verification,
      checks: p.checks.map(c => ({ kind: c.kind, targets: [...c.targets] })), sourcePolicy: inertSourcePolicy(p.sourcePolicy) };
  });
  if (!same(profiles.map(p => p.id), [...ids].sort())) fail();
  return { executionUid: v.executionUid, runtimePath: v.runtimePath, policy, profiles };
}
export function checkedProfile(contract, id) {
  if (contract?.protocol !== 4) fail();
  const profile = checkedCatalog(contract.checked, contract.policySha256).profiles.find(p => p.id === id);
  if (!profile) fail(); return profile;
}
export function validateCheckedPlan(plan, contract) {
  if (!keys(plan, ['environment', 'backend', 'model', 'thinking', 'brief', 'checks', 'profile', 'repository', 'sourcePolicy'])
    || plan.environment !== 'implementation-checked') fail();
  const p = checkedProfile(contract, plan.profile);
  if (!same(plan.checks, p.checks) || !same(plan.repository, p.repository) || !same(plan.sourcePolicy, p.sourcePolicy)) fail();
  validateInput({ ...plan, repo: '/catalog-shape' });
  return p;
}
