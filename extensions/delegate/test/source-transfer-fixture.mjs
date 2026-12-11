import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, symlink, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportSourceSnapshot } from '../source-transfer.mjs';

export const executable = name => execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
export async function sourceFixture(fn, { sourcePolicy, prepareSource } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'delegate-transfer-')), repo = join(dir, 'source');
  const runtime = { git: executable('git'), home: dir, path: process.env.PATH };
  const git = (...args) => execFileSync(runtime.git, ['-C', repo, '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', ...args], { encoding: 'utf8' });
  try {
    await mkdir(repo); git('init', '-q', repo);
    await writeFile(join(repo, 'old-secret'), 'old history, not part of source transport'); git('add', '.'); git('commit', '-qm', 'old');
    const ancestor = git('rev-parse', 'HEAD').trim();
    git('rm', '-q', 'old-secret');
    await writeFile(join(repo, 'source.txt'), 'head\n');
    await writeFile(join(repo, 'deleted'), 'delete me\n');
    await writeFile(join(repo, 'binary'), Buffer.from([0, 255, 1]));
    await writeFile(join(repo, '.gitignore'), 'cache/\nignored-*\n');
    await writeFile(join(repo, '.gitattributes'), '*.txt filter=trap text eol=lf\n');
    await mkdir(join(repo, 'nested')); await writeFile(join(repo, 'nested', 'file'), 'nested\n');
    await symlink('source.txt', join(repo, 'internal-link'));
    git('add', '.'); git('commit', '-qm', 'head');
    await writeFile(join(repo, 'source.txt'), 'staged\n'); git('add', 'source.txt');
    await writeFile(join(repo, 'source.txt'), 'working\r\n');
    await writeFile(join(repo, 'binary'), Buffer.from([0, 255, 5, 0]));
    await rm(join(repo, 'deleted'));
    await writeFile(join(repo, 'ignored-tracked'), 'staged ignored new\n'); git('add', '-f', 'ignored-tracked');
    await writeFile(join(repo, 'new.txt'), 'new\n');
    await chmod(join(repo, 'nested', 'file'), 0o755);
    await mkdir(join(repo, 'cache')); await writeFile(join(repo, 'cache', 'secret'), 'ignored, never sent');
    const trap = join(dir, 'FILTER_RAN');
    git('config', 'filter.trap.clean', `touch ${trap}; cat`); git('config', 'filter.trap.smudge', `touch ${trap}; cat`);
    await writeFile(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${trap}\n`, { mode: 0o700 });
    if (prepareSource) await prepareSource({ dir, repo, runtime, git });
    const source = await exportSourceSnapshot(repo, runtime, sourcePolicy === undefined ? {} : { sourcePolicy });
    await fn({ dir, repo, runtime, git, source, ancestor, trap });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
