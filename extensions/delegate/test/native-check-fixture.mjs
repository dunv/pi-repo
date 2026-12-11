// Real trusted check runner/control IO with SYNTHETIC scope/launcher evidence.
// NO real systemd, namespaces, Bazel, worker/model, daemon or network execution.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const launchModule = new URL('../check-launch.mjs', import.meta.url).href;
const contextModule = new URL('../check-context.mjs', import.meta.url).href;
const scopeModule = new URL('../check-scope.mjs', import.meta.url).href;
export const syntheticCheckLauncher = home => join(home, 'native-synthetic-check-launcher.mjs');
export const syntheticSystemd = home => join(home, 'native-synthetic-systemd.mjs');
export const syntheticMode = f => join(f.dir, 'native-synthetic-mode.json');
export async function prepareSyntheticChecks(f) {
  const mode = syntheticMode(f);
  await writeFile(mode, JSON.stringify({ char: 'I', code: 0 }), { mode: 0o600 });
  const fakeFs = `const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const group='/user.slice/user-'+process.getuid()+'.slice/user@'+process.getuid()+'.service/pi.slice/pi-delegates.slice/'+scope;
const fs={readFile:async p=>p==='/proc/self/cgroup'?'0::'+group+'\\n':p==='/proc/sys/kernel/random/boot_id'?boot+'\\n':'populated 1\\nfrozen 0\\n',
realpath:async p=>p,lstat:async()=>({ino:999,dev:42,isDirectory:()=>true,isSymbolicLink:()=>false})};`;
  await writeFile(syntheticCheckLauncher(f.runtime.home), `#!${process.execPath}
import {readFileSync} from 'node:fs';
import {resolveCheckLaunch} from ${JSON.stringify(launchModule)};
import {checkContext} from ${JSON.stringify(contextModule)};
const selected=await resolveCheckLaunch(process.argv.slice(2));
const [runtime,task,attempt,index,nonce,fingerprint]=selected.args;
const scope='pi-delegate-check-'+task+'-'+nonce+'.scope';
${fakeFs}
await checkContext(runtime,{task,attempt:attempt==='-'?null:attempt,index:Number(index),nonce},fingerprint,{fs});
const mode=JSON.parse(readFileSync(${JSON.stringify(mode)},'utf8'));
process.stdout.write(mode.char.repeat(1024*1024));process.exitCode=mode.code;
`, { mode: 0o700 });
  await writeFile(syntheticSystemd(f.runtime.home), `#!${process.execPath}
import {readFileSync} from 'node:fs';
import {insideCheckScope} from ${JSON.stringify(scopeModule)};
const args=process.argv.slice(2), scope=args[args.indexOf('--unit')+1];
const [node,script,runtime,task,attempt,index,nonce,fingerprint]=args.slice(args.indexOf('--')+1);
${fakeFs}
process.exitCode=await insideCheckScope(runtime,{task,attempt:attempt==='-'?null:attempt,index:Number(index),nonce},fingerprint,{fs});
`, { mode: 0o700 });
}
