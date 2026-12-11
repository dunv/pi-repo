// Real filesystem, digests and Git. Only immutable-tool location checks, the
// trusted context subprocess and bwrap execution are mocked. No namespace/live
// execution certification, model, systemd, setup, network or credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const source = fileURLToPath(new URL('../extensions/delegate/remote-check-sandbox.py', import.meta.url));

test('offline check operator: real seal/Git/vendor tests and mocked namespace execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-check-python-'));
  try {
    const script = join(root, 'test_operator.py');
    await writeFile(script, String.raw`
import copy, hashlib, importlib.util, json, os, pathlib, shutil, stat, subprocess, tempfile, types, unittest
from unittest import mock
spec = importlib.util.spec_from_file_location('operator_under_test', ${JSON.stringify(source)})
s = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)
REAL_RUN = subprocess.run
TASK = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
NONCE = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
ATTEMPT = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
FP = 'd' * 64

def digest(data): return hashlib.sha256(data).hexdigest()
def write(path, data, mode=0o600):
    path.write_bytes(data.encode() if isinstance(data, str) else data); path.chmod(mode)
def document(path, data):
    write(path, json.dumps(data)); return {'path': str(path), 'sha256': digest(path.read_bytes())}
def reference_vendor(root):
    # Independent existing bazel-vendor-v1 contract, INCLUDING directories.
    h = hashlib.sha256()
    for path in sorted(root.rglob('*')):
        rel = str(path.relative_to(root))
        if rel == 'bazel-external': continue
        st = path.lstat(); h.update(json.dumps([rel, st.st_mode, st.st_size]).encode())
        if path.is_symlink(): h.update(os.readlink(path).encode())
        elif path.is_file(): h.update(path.read_bytes())
    return h.hexdigest()

class OperatorTests(unittest.TestCase):
    def setUp(self):
        os.umask(0o077)
        self.temp = tempfile.TemporaryDirectory(); self.root = pathlib.Path(self.temp.name)
        self.previous = pathlib.Path.cwd()
        self.git = shutil.which('git'); self.assertTrue(self.git)
        self.env = {'HOME': str(self.root), 'PATH': os.environ['PATH'], 'LANG': 'C.UTF-8',
                    'GIT_CONFIG_SYSTEM': '/dev/null', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_TERMINAL_PROMPT': '0'}
        self.state = self.root / 'state'; self.state.mkdir(mode=0o700)
        self.task = self.state / TASK; self.task.mkdir(mode=0o700)
        self.output = self.task / 'build-output'; self.output.mkdir(mode=0o700)
        self.sources = self.root / 'sources'; self.sources.mkdir(mode=0o700)
        self.repo = self.sources / TASK
        self.g('init', '-q', str(self.repo), cwd=self.root)
        write(self.repo / 'old-secret', 'old history only')
        self.g('add', '.'); self.g('commit', '-qm', 'ancestor')
        self.ancestor = self.g('rev-parse', 'HEAD').stdout.strip()
        self.g('rm', '-q', 'old-secret'); write(self.repo / 'MODULE.bazel', 'dep\n'); self.g('add', '.'); self.g('commit', '-qm', 'head')
        self.head = self.g('rev-parse', 'HEAD').stdout.strip()
        parent = self.sources / (TASK + '.worktrees'); parent.mkdir(mode=0o700)
        self.worktree = parent / ('delegate-fixture-' + TASK)
        self.g('worktree', 'add', '-q', '-b', 'delegate/' + TASK, str(self.worktree)); self.worktree.chmod(0o700)
        self.vendor = self.root / 'vendor'; self.vendor.mkdir(mode=0o700)
        write(self.vendor / 'data', 'dependency')
        (self.vendor / '_registries').mkdir(mode=0o700); write(self.vendor / '_registries' / 'index.json', '{}')
        self.binary = self.root / 'bazel'; write(self.binary, 'public synthetic executable bytes', 0o700)
        self.environment = {'variables': {'PATH': {'type': 'exported', 'value': '/nix/store/approved-tools/bin'},
                                        'CC': {'type': 'exported', 'value': '/nix/store/approved-cc/bin/cc'}}}
        self.env_path = self.root / 'environment.json'; self.template_path = self.root / 'template.json'
        self.policy_path = self.root / 'policy.json'; self.runtime_path = self.root / 'runtime.json'
        self.host = {'version': 1, 'id': 'fixture-host', 'machineIdSha256': digest(pathlib.Path('/etc/machine-id').read_bytes().strip())}
        self.repository = {'id': 'fixture', 'controllerPath': '/controller/repository'}
        self.source_policy = {'version': 1, 'inertAgentFiles': []}
        self.check = {'kind': 'test', 'targets': ['//tools/devshell:bazel_action_env_test']}
        self.settings = {key: '/nix/store/approved-' + key for key in s.SETTINGS_KEYS - {'checkMounts'}}
        self.settings['git'] = self.git
        self.settings['checkMounts'] = [{'source': '/nix/store/runtime-alias-' + str(i), 'destination': dest}
                                       for i, dest in enumerate(sorted(s.ALLOWED_MOUNT_DESTINATIONS))]
        self.policy = {'version': 1, 'operator': 'nixos-remote-checked-v4', 'settings': self.settings}
        self.nonce = NONCE; self.attempt = '-'; self.calls = []; self.rc = 0; self.mutate = None
        self.refresh()
        os.chdir(self.worktree)
    def tearDown(self):
        os.chdir(self.previous); self.temp.cleanup()
    def g(self, *args, cwd=None):
        return REAL_RUN([self.git, '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', '-c', 'commit.gpgSign=false', *args],
                        cwd=str(cwd or self.repo), env=self.env, check=True, capture_output=True, text=True)
    def refresh(self):
        env_seal = document(self.env_path, self.environment)
        policy_seal = document(self.policy_path, self.policy)
        self.template = {'version': 2, 'kind': 'remote-prepared-check-template', 'repository': self.repository,
                         'executionHost': self.host, 'policySha256': policy_seal['sha256'],
                         'sourceInputs': [{'path': 'MODULE.bazel', 'sha256': digest(b'dep\n')}], 'checks': [self.check],
                         'sourcePolicy': self.source_policy, 'operator': {'type': 'bazel-vendor-v1', 'environment': env_seal,
                         'vendor': {'path': str(self.vendor), 'sha256': reference_vendor(self.vendor)},
                         'executable': {'path': str(self.binary), 'sha256': digest(self.binary.read_bytes())}}}
        template_seal = document(self.template_path, self.template)
        entry = {'policy': policy_seal, 'capabilities': {'source': 'writable-worktree', 'checks': True},
                 'verificationProfiles': ['private'], 'checkLauncher': self.settings['checkEntrypoint']}
        self.runtime = {'remoteExecutionProtocol': 4, 'remoteCheckProtocol': 1, 'environmentProtocol': 2,
                        'workerSlice': 'pi-delegates.slice', 'executionHostId': self.host['id'], 'path': '/nix/store/approved-tools/bin',
                        'state': str(self.state), 'remoteSourceRoot': str(self.sources), 'environments': {'implementation-checked': entry},
                        'profiles': {'private': {'prepared': template_seal}}, **{key: self.settings[key] for key in ('node', 'git', 'pi')}}
        runtime_seal = document(self.runtime_path, self.runtime)
        attemptdir = self.task if self.attempt == '-' else self.task / 'revisions' / self.attempt
        if not attemptdir.exists(): attemptdir.mkdir(parents=True, mode=0o700)
        self.context = {'version': 1, 'kind': 'remote-check-context',
                        'binding': {'version': 1, 'task': TASK, 'attempt': None if self.attempt == '-' else self.attempt,
                                    'index': 0, 'nonce': self.nonce, 'executionHost': self.host},
                        'claimFingerprint': FP, 'runtime': runtime_seal, 'policy': policy_seal,
                        'taskDirectory': str(self.task), 'attemptDirectory': str(attemptdir), 'worktree': str(self.worktree),
                        'output': str(self.output), 'base': self.head, 'branch': 'delegate/' + TASK, 'profile': 'private',
                        'prepared': template_seal, 'repository': self.repository, 'sourcePolicy': self.source_policy, 'check': self.check}
    def fake_run(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        if cmd[0] == self.settings['node']:
            self.assertEqual(cmd[2:], [str(self.runtime_path), TASK, self.attempt, '0', self.nonce, FP])
            self.assertEqual(kwargs['env'], {'HOME': '/nonexistent', 'PATH': self.runtime['path'], 'LANG': 'C.UTF-8'})
            return types.SimpleNamespace(returncode=0, stdout=json.dumps(self.context))
        if cmd[0] == self.settings['bwrap']:
            if self.mutate: self.mutate()
            return types.SimpleNamespace(returncode=self.rc)
        return REAL_RUN(cmd, **kwargs)  # cached BEFORE mock, never recurse
    def run_operator(self, args=None):
        args = [str(self.runtime_path), TASK, self.attempt, '0', self.nonce, FP] if args is None else args
        with mock.patch.object(s, 'store', side_effect=lambda path: pathlib.Path(path)), mock.patch.object(s.subprocess, 'run', side_effect=self.fake_run):
            return s.main(args)
    def test_namespace_argv_exact_and_no_controls_or_credentials_mounted(self):
        self.assertEqual(self.run_operator(), 0)
        bubble, options = next(call for call in self.calls if call[0][0] == self.settings['bwrap'])
        self.assertIn('--unshare-all', bubble); self.assertNotIn('--share-net', bubble); self.assertIn('--clearenv', bubble)
        self.assertEqual(options['env'], {'PATH': str(pathlib.Path(self.settings['bwrap']).parent), 'LANG': 'C.UTF-8'})
        triples = [bubble[i:i+3] for i in range(len(bubble)-2)]
        self.assertIn(['--ro-bind', str(self.worktree), '/workspace'], triples)
        self.assertIn(['--bind', str(self.output), '/output'], triples)
        self.assertIn(['--tmpfs', '/home/check'], [bubble[i:i+2] for i in range(len(bubble)-1)])
        self.assertFalse(any(value in bubble for value in [str(self.task), str(self.state), str(self.root)]))
        env = {bubble[i+1]: bubble[i+2] for i, value in enumerate(bubble) if value == '--setenv'}
        self.assertEqual(env['HOME'], '/home/check'); self.assertEqual(env['NIX_LD_LIBRARY_PATH'], s.CHECK_LIBRARIES)
        self.assertEqual(env['NIX_LD'], self.settings['checkLoader']); self.assertEqual(env['CI'], 'azure')
        self.assertNotIn('SSH_AUTH_SOCK', env); self.assertNotIn('LD_LIBRARY_PATH', env)
        expected = ['/toolchain/bazel', '--nosystem_rc', '--nohome_rc', '--batch', '--output_user_root=/output/user',
                    '--output_base=/output/bazel', 'test', '--vendor_dir=/deps/vendor', '--lockfile_mode=error',
                    '--repository_cache=/output/repository-cache', '--disk_cache=/output/disk-cache', '--repository_disable_download',
                    '--remote_cache=', '--remote_executor=', '--symlink_prefix=/output/links/', '--test_output=errors', *self.check['targets']]
        self.assertEqual(bubble[bubble.index('/toolchain/bazel', bubble.index('--chdir')):], expected)
        with self.assertRaises(FileExistsError): self.run_operator()
    def test_vendor_digest_matches_existing_directory_inclusive_contract(self):
        (self.vendor / 'adir').mkdir(mode=0o700); write(self.vendor / 'adir' / 'child', 'nested')
        write(self.vendor / 'adir-sibling', 'path-component ordering matters')
        self.refresh()
        self.assertEqual(s.vendor_digest(self.vendor), reference_vendor(self.vendor))
        (self.vendor / 'bazel-external').symlink_to('/output/generated')
        self.assertEqual(s.vendor_digest(self.vendor), reference_vendor(self.vendor))
        self.assertEqual(s.vendor_digest(self.vendor), self.template['operator']['vendor']['sha256'])
        (self.vendor / 'empty-directory').mkdir(mode=0o700)
        self.assertNotEqual(s.vendor_digest(self.vendor), self.template['operator']['vendor']['sha256'])
    def test_vendor_relative_escape_absolute_escape_and_cycles_refuse(self):
        link = self.vendor / 'alias'
        for target in ['../outside', '../../home/check', '/home/check', '/output', '/workspace', '/tmp', '/usr/lib',
                       '/nix/store/a/../../home', 'missing', '.', 'alias']:
            with self.subTest(target=target):
                link.symlink_to(target)
                with self.assertRaises((RuntimeError, FileNotFoundError)): s.validate_vendor_links(self.vendor)
                link.unlink()
        # Filesystem-order resolution, not lexical normpath: dir alias points
        # outside and must not be hidden by a following '..'.
        (self.vendor / 'a').mkdir(mode=0o700); (self.vendor / 'a' / 'b').mkdir(mode=0o700); (self.vendor / 'a' / 'c').mkdir(mode=0o700)
        (self.vendor / 'a' / 'b' / 'inner').symlink_to('../c')
        link.symlink_to('a/b/inner/../../../data')
        write(self.root / 'data', 'synthetic outside data must not be a dependency')
        with self.assertRaises(RuntimeError): s.validate_vendor_links(self.vendor)
    def test_vendor_top_symlink_is_metadata_not_host_bind_source(self):
        (self.vendor / 'alias').symlink_to('data'); self.refresh()
        s.validate_vendor_links(self.vendor); self.assertEqual(self.run_operator(), 0)
        bubble = next(cmd for cmd, _ in self.calls if cmd[0] == self.settings['bwrap'])
        triples = [bubble[i:i+3] for i in range(len(bubble)-2)]
        self.assertNotIn(['--ro-bind', str(self.vendor / 'alias'), '/deps/vendor/alias'], triples)
        copied = pathlib.Path(self.context['attemptDirectory']) / 'check-sandboxes' / self.nonce / 'vendor' / 'alias'
        self.assertTrue(copied.is_symlink()); self.assertEqual(os.readlink(copied), 'data')
    def test_vendor_file_and_executable_changes_during_execution_refuse(self):
        for mutate in [lambda: write(self.vendor / 'data', 'changed'), lambda: write(self.binary, 'changed', 0o700)]:
            with self.subTest(mutation=mutate):
                self.mutate = mutate
                with self.assertRaises(RuntimeError): self.run_operator()
                self.nonce = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'; self.refresh()
    def test_protected_inputs_links_or_changed_bytes_refuse(self):
        path = self.worktree / 'MODULE.bazel'
        write(path, 'changed')
        with self.assertRaises(RuntimeError): s.validate_template(self.template, self.context)
        path.unlink(); path.symlink_to(self.repo / 'MODULE.bazel')
        with self.assertRaises(RuntimeError): s.validate_template(self.template, self.context)
    def test_template_exact_shape_and_local_approval_never_reused(self):
        for change in [lambda t: t.update(version=1), lambda t: t.update(extra=True), lambda t: t.update(policySha256='0'*64),
                       lambda t: t.update(repository={'id':'other','controllerPath':'/other'}), lambda t: t['executionHost'].update(id='other'),
                       lambda t: t['checks'][0].update(targets=['--flag']), lambda t: t['sourceInputs'][0].update(path='.AgEnTs/SKILL.md')]:
            template = copy.deepcopy(self.template); change(template)
            with self.assertRaises(RuntimeError): s.validate_template(template, self.context)
    def test_context_host_nonce_profile_path_and_extra_fields_refuse(self):
        for change in [lambda c: c['binding'].update(nonce='f'*36), lambda c: c['binding']['executionHost'].update(machineIdSha256='0'*64),
                       lambda c: c.update(profile='not-approved'), lambda c: c.update(output='/outside'),
                       lambda c: c.update(worktree=str(self.worktree.parent / 'nested' / self.worktree.name)),
                       lambda c: c.update(extra=True), lambda c: c['binding'].update(index=True)]:
            context = copy.deepcopy(self.context); change(context)
            with self.assertRaises(RuntimeError): s.validate_context(context, str(self.runtime_path), TASK, '-', 0, self.nonce, FP, self.runtime)
    def test_environment_no_credentials_empty_path_or_path_aliases(self):
        for name in ['OPENAI_API_KEY', 'SSH_AUTH_SOCK', 'DB_PASSWORD', 'COOKIE', 'TOKEN']:
            self.environment['variables'][name] = {'type':'exported','value':'not-an-actual-secret'}
            seal = document(self.env_path, self.environment)
            with self.assertRaises(RuntimeError): s.load_prepared_environment(seal)
            del self.environment['variables'][name]
        for path in ['', '/nix/store/tools/bin:', ':/nix/store/tools/bin', '/nix/store/a/../b', '/usr/bin']:
            self.environment['variables']['PATH']['value'] = path
            with self.assertRaises(RuntimeError): s.load_prepared_environment(document(self.env_path, self.environment))
    def test_environment_export_only_and_private_overrides(self):
        self.environment['variables'].update({'shellHook': {'type':'var','value':'NEVER EVALUATED'},
            'HOME': {'type':'exported','value':'/host/home'}, 'LD_PRELOAD': {'type':'exported','value':'/host/injection'},
            'LD_LIBRARY_PATH': {'type':'exported','value':'/nix/store/approved/lib'}})
        env = s.load_prepared_environment(document(self.env_path, self.environment))
        self.assertNotIn('HOME', env); self.assertNotIn('LD_PRELOAD', env); self.assertNotIn('shellHook', env)
        self.assertEqual(env['LD_LIBRARY_PATH'], '/nix/store/approved/lib')
    def test_private_git_only_selected_objects_no_original_config_or_history(self):
        self.g('config', 'remote.origin.url', 'ssh://private.invalid/not-copied')
        stage = self.root / 'git-stage'; stage.mkdir(mode=0o700)
        view, pointer = s.private_check_git(self.settings, self.worktree, self.head, 'delegate/' + TASK, stage)
        config = (view / 'config').read_text(); self.assertIn('worktree = /workspace', config); self.assertNotIn('private.invalid', config)
        self.assertEqual(pointer.read_text(), 'gitdir: /check-git\n')
        self.assertIn('-working-tree-encoding', (view / 'info' / 'attributes').read_text())
        result = REAL_RUN([self.git, '--git-dir=' + str(view), 'cat-file', '-e', self.ancestor], env=self.env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
    def test_exit_codes_and_first_attempt_share_only_task_output(self):
        self.rc = 42; self.assertEqual(self.run_operator(), 42)
        self.nonce = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'; self.attempt = ATTEMPT; self.rc = -9; self.refresh()
        self.assertEqual(self.run_operator(), 137)
        self.assertEqual(self.context['output'], str(self.output))
        self.assertTrue((pathlib.Path(self.context['attemptDirectory']) / 'check-sandboxes' / self.nonce).exists())
    def test_build_kind_exact_subcommand(self):
        self.check['kind'] = 'build'; self.refresh(); self.assertEqual(self.run_operator(), 0)
        bubble = next(cmd for cmd, _ in self.calls if cmd[0] == self.settings['bwrap'])
        command = bubble[bubble.index('/toolchain/bazel', bubble.index('--chdir')):]
        self.assertEqual(command[6], 'build')
    def test_cli_and_mount_preflight_refuse_before_helper(self):
        for args in [[], ['x']*7, [str(self.runtime_path), TASK, '-', '8', self.nonce, FP],
                     [str(self.runtime_path), TASK, '-', '0', TASK, FP]]:
            with self.assertRaises(RuntimeError): self.run_operator(args)
        self.settings['checkMounts'].append({'source':'/nix/store/anything','destination':'/home/real-user'})
        self.refresh()
        with self.assertRaises(RuntimeError): self.run_operator()
        self.assertFalse(self.calls)
    def test_seal_hash_mode_and_noncanonical_paths_fail(self):
        seal = self.template['operator']['environment']; write(self.env_path, '{}')
        with self.assertRaises(RuntimeError): s.sealed_document(seal)
        link = self.root / 'alias'; link.symlink_to(self.env_path)
        with self.assertRaises(RuntimeError): s.read_bytes(link)
        self.env_path.chmod(0o666)
        with self.assertRaises(RuntimeError): s.read_bytes(self.env_path)
        with self.assertRaises(RuntimeError): s.store('/outside/not-store')

if __name__ == '__main__': unittest.main(verbosity=2)
`, { mode: 0o600 });
    const result = await exec('python3', ['-B', script], { cwd: root, timeout: 60000,
      env: { PATH: process.env.PATH, HOME: '/nonexistent', LANG: 'C.UTF-8' }, maxBuffer: 128 * 1024 });
    assert.match(result.stderr, /Ran 15 tests/);
    assert.match(result.stderr, /\nOK\n/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
