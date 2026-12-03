// Real temporary source/host lifecycle through fake SSH; queue/model/scope are
// fixtures only. No live SSH, Pueue daemon, model/auth, worker or deployment.
import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { resultFixture } from './result-transfer-fixture.mjs';
import { setupController } from './controller-fixture.mjs';
import { remoteReviewConfiguration } from '../remote-review.mjs';
import { digest } from '../core.mjs';

export const reviewFixture = (fn, { protocol = 1, configureRuntime = () => {}, prepareRuntime = async () => {} } = {}) => resultFixture(async remote => {
  if (protocol >= 2) {
    remote.runtime.remoteExecutionProtocol = protocol;
    remote.runtime.environmentPurposes = ['source-review', 'implementation'];
    remote.runtime.environments = Object.fromEntries(remote.runtime.environmentPurposes.map(id => [id, remote.runtime.environments[id]]));
    remote.runtime.profiles = {};
    await writeFile(remote.runtimePath, JSON.stringify(remote.runtime));
  }
  if (protocol === 3) Object.assign(remote.runtime, { revisionProtocol: 1, remoteRevisionPreparationProtocol: 1, remoteRevisionAdmissionProtocol: 1 });
  configureRuntime(remote.runtime);
  await writeFile(remote.runtimePath, JSON.stringify(remote.runtime));
  await prepareRuntime(remote);
  const local = await setupController({ ...remote, repo: remote.repo, runtime: { ...remote.options.runtime, home: remote.dir, path: process.env.PATH } });
  const expectedHost = remote.task.executionHost, ssh = join(remote.dir, 'fake-review-ssh.mjs'), records = join(remote.dir, 'wire.jsonl');
  const rowsPath = join(remote.dir, 'review-queue.json'), modePath = join(remote.dir, 'wire-mode');
  await writeFile(rowsPath, '[]', { mode: 0o600 }); await writeFile(modePath, '', { mode: 0o600 });
  const contract = { protocol, sourceRevision: 'a'.repeat(40), runtimeSha256: digest(await readFile(remote.runtimePath)),
    policySha256: remote.runtime.environments['source-review'].policy.sha256, sourceRoot: remote.runtime.remoteSourceRoot,
    stateRoot: remote.runtime.state, workerSlice: remote.runtime.workerSlice };
  const hostModule = new URL('../remote-review-host.mjs', import.meta.url).href;
  await writeFile(ssh, `#!${process.execPath}
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {handleRemoteReviewInput} from ${JSON.stringify(hostModule)};
const text=readFileSync(0,'utf8'), request=JSON.parse(text), mode=readFileSync(${JSON.stringify(modePath)},'utf8');
appendFileSync(${JSON.stringify(records)},JSON.stringify({operation:request.operation,task:request.payload.task,args:process.argv.slice(2),env:process.env,bytes:Buffer.byteLength(text)})+'\\n');
const rows=()=>JSON.parse(readFileSync(${JSON.stringify(rowsPath)},'utf8'));
const save=v=>writeFileSync(${JSON.stringify(rowsPath)},JSON.stringify(v),{mode:0o600});
const backend={config:${JSON.stringify({ namespace: remote.task.namespace, home: remote.runtime.home })},check:async()=>{},delegateGroup:async()=>{},tasks:async()=>rows(),
add:async(argv,cwd,label)=>{const all=rows(),id=100+all.length;all.push({id,created:new Date().toISOString(),phase:'STASHED',references:[argv[2]],label});save(all);return id;},
enqueue:async id=>{const all=rows();all.find(r=>r.id===id).phase='QUEUED';save(all);},
logPath:id=>${JSON.stringify(join(remote.dir, 'job-'))}+id+'.log'};
const ctx={runtime:${JSON.stringify(remote.runtime)},runtimePath:${JSON.stringify(remote.runtimePath)},backend,contract:${JSON.stringify(contract)},sessionFiles:[]};
let reply=JSON.parse(await handleRemoteReviewInput(text,async()=>ctx));
if(mode==='disconnect-'+request.operation){console.error('PRIVATE_TRANSPORT_ERROR');process.exit(255);}
if(mode==='wrong-host')reply.host.id='foreign';
if(mode==='wrong-contract')reply.contract.policySha256='0'.repeat(64);
if(mode==='wrong-request')reply.requestId='bad';
if(mode==='wrong-request-hash')reply.requestHash='0'.repeat(64);
if(mode==='wrong-protocol')reply.protocol=99;
if(mode==='bad-ro-capability')reply.result.environments[0].capabilities.source='writable-worktree';
if(mode==='bad-checked-capability')reply.result.environments[1].capabilities.checks=true;
if(mode==='bad-purpose')reply.result.environments[1].id='implementation-checked';
if(mode==='bad-profiles')reply.result.environments[1].verificationProfiles=['injected'];
if(mode==='bad-revision-limit')reply.result.revisionLimit=2;
if(mode==='bad-revision-operations')reply.result.operations=reply.result.operations.filter(op=>op!=='revision-collect');
if(mode==='invalid-json'){console.log('PRIVATE_INVALID_RESPONSE');process.exit(0);}
if(mode==='oversize'){await new Promise(resolve=>process.stdout.write('PRIVATE'.repeat(180000),resolve));process.exit(0);}
console.log(JSON.stringify(reply));
`, { mode: 0o700 });
  const configPath = join(remote.dir, 'remote-review-controller.json');
  const config = { version: 1, enabled: true, controllerRoot: local.controllerRoot, mirrorRoot: local.mirrorRoot, protectedRoots: local.options.protectedRoots,
    transport: { ssh, target: 'fixture-only', runner: '/immutable/fixed-review-runner', operatorConfig: '/private/remote-review-operator.json',
      home: remote.dir, path: process.env.PATH, expectedHost }, executionContract: contract };
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const options = await remoteReviewConfiguration(configPath, local.options.runtime);
  const input = { repo: remote.repo, executionHost: expectedHost.id, brief: 'Inspect fixture source only; do not edit.',
    model: 'fixture/model', thinking: 'low', environment: 'source-review', checks: [] };
  const owner = { session: local.input.owner.session, name: 'remote review fixture', file: '/never-transferred/session.jsonl' };
  await fn({ ...remote, local, options, config, configPath, input, owner, records, rowsPath, modePath,
    frames: async () => { try { return (await readFile(records, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } },
    finish: async (handle, phase = 'EXITED', attempt) => {
      const task = handle.slice('remote-review:'.length), rows = JSON.parse(await readFile(rowsPath));
      const row = rows.filter(row => row.references.includes(task)).at(attempt ? -1 : 0); row.phase = phase; if (phase === 'EXITED') row.exitCode = 0;
      await writeFile(rowsPath, JSON.stringify(rows));
      await writeFile(join(remote.runtime.state, task, ...(attempt ? ['revisions', attempt] : []), 'report.md'), 'UNTRUSTED fixture report; no model executed.', { mode: 0o600 });
      await writeFile(join(remote.dir, 'job-' + row.id + '.log'), 'UNTRUSTED log bytes', { mode: 0o600 });
    } });
});
