"""Synthetic context/mount-plan + real temporary raw-Git tests. No namespace,
worker/model/auth/service launch. Store boundaries are mocked ONLY in fixtures.
"""
import contextlib
import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location('remote_review_operator', pathlib.Path(__file__).parent.parent / 'remote-review-sandbox.py')
operator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(operator)
ID = '12345678-1234-1234-1234-123456789abc'


def write(path, value):
    path.write_text(json.dumps(value) if not isinstance(value, str) else value)
    path.chmod(0o600)


@contextlib.contextmanager
def fixture():
    with tempfile.TemporaryDirectory(prefix='remote-review-operator-') as name:
        root = pathlib.Path(name)
        state = root / 'state'; state.mkdir(mode=0o700)
        directory = state / ID; directory.mkdir(mode=0o700)
        sources = root / 'sources'; sources.mkdir(mode=0o700)
        repo = sources / ID; repo.mkdir(mode=0o700)
        worktrees = pathlib.Path(str(repo) + '.worktrees'); worktrees.mkdir(mode=0o700)
        worktree = worktrees / ('delegate-fixture-' + ID); worktree.mkdir(mode=0o700)
        models = root / 'models.json'
        write(models, {'providers': {'evo-x2': {'api': 'openai-completions', 'baseUrl': 'http://127.0.0.1:11434/v1', 'apiKey': 'local-no-auth', 'models': [{'id': 'qwen3.8:27b'}]}}})
        settings = {'entrypoint': '/nix/store/fixture-entrypoint', 'bwrap': '/nix/store/fixture-bwrap', 'node': '/nix/store/fixture-node',
                    'git': shutil.which('git'), 'pi': '/nix/store/fixture-pi', 'sourceRoot': '/nix/store/fixture-source', 'localPiModels': str(models), 'caFile': '/nix/store/fixture-ca'}
        policy = root / 'policy.json'; write(policy, {'version': 1, 'operator': 'nixos-remote-source-review-v1', 'settings': settings})
        entry = {'capabilities': {'source': 'read-only', 'checks': False}, 'verificationProfiles': [], 'launcher': settings['entrypoint'], 'checkLauncher': None,
                 'path': '/nix/store/fixture-bin', 'isolation': {'filesystem': 'operator-allowlist', 'network': 'worker-host/check-none', 'credentials': 'access-lease-or-none'},
                 'policy': {'path': str(policy), 'sha256': hashlib.sha256(policy.read_bytes()).hexdigest()}, 'routes': {'pi': ['evo-x2/qwen3.8:27b'], 'claude': []}}
        runtime = {'environmentProtocol': 2, 'environmentPurposes': ['source-review'], 'environments': {'source-review': entry}, 'profiles': {},
                   'state': str(state), 'remoteSourceRoot': str(sources), 'remotePreparationProtocol': 1, 'remoteAdmissionProtocol': 1, 'containmentProtocol': 1, 'disposableProtocol': 1,
                   'workerSlice': 'pi-delegates.slice', 'executionHostId': 'fixture', **{k: settings[k] for k in ('node', 'git', 'pi')}}
        runtime_path = root / 'runtime.json'; write(runtime_path, runtime)
        task = {'version': 2, 'id': ID, 'directory': str(directory), 'branch': 'delegate/' + ID, 'repo': str(repo), 'worktree': str(worktree), 'base': 'a' * 40,
                'backend': 'pi', 'environment': 'source-review', 'checks': [], 'remotePreparation': 1, 'remoteAdmission': 1,
                'executionHost': {'version': 1, 'id': 'fixture', 'machineIdSha256': hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes().strip()).hexdigest()},
                'model': 'evo-x2/qwen3.8:27b', 'thinking': 'medium', 'execution': {'interfaceVersion': 2, 'id': 'source-review', **entry}}
        for control in operator.CONTROLS:
            write(directory / control, {})
        write(directory / 'task.json', task)
        command = settings['pi']; args = ['--print', '--no-extensions', '--no-mcp', '@' + str(directory / 'brief.md')]
        write(directory / 'worker-launch.json', {'task': ID, 'attempt': '-', 'backend': 'pi', 'model': task['model'], 'thinking': task['thinking'], 'command': command, 'args': args})
        argv = ['2', 'worker', str(runtime_path), ID, '-', '-', command, *args]
        original = operator.read_bytes
        previous = pathlib.Path.cwd(); os.chdir(worktree)
        try:
            with mock.patch.object(operator, 'store', side_effect=lambda p: pathlib.Path(p)), mock.patch.object(operator, 'read_bytes', side_effect=lambda p, private=False: original(p, True)):
                yield root, directory, runtime_path, runtime, task, settings, argv
        finally:
            os.chdir(previous)


def approve_no_check(runtime_path, runtime, task, directory, environment='implementation'):
    """Synthetic independent policy/runtime opt-in; never production approval."""
    entry = runtime['environments']['source-review']
    policy_path = pathlib.Path(entry['policy']['path'])
    policy = json.loads(policy_path.read_text())
    policy['operator'] = 'nixos-remote-no-check-v2'
    write(policy_path, policy)
    entry['policy']['sha256'] = hashlib.sha256(policy_path.read_bytes()).hexdigest()
    implementation = json.loads(json.dumps(entry))
    implementation['capabilities']['source'] = 'writable-worktree'
    runtime['environments']['implementation'] = implementation
    runtime['environmentPurposes'] = ['source-review', 'implementation']
    runtime['remoteExecutionProtocol'] = 2
    write(runtime_path, runtime)
    task['environment'] = environment
    task['execution'] = {'interfaceVersion': 2, 'id': environment, **runtime['environments'][environment]}
    write(directory / 'task.json', task)


class OperatorTests(unittest.TestCase):
    def test_context_is_exact_and_no_checked_approval_is_invented(self):
        with fixture() as (root, directory, runtime_path, runtime, task, settings, argv):
            self.assertEqual(operator.context(argv)[2], task)
            for changed in [argv[:1] + ['check'] + argv[2:], argv[:4] + [ID] + argv[5:], argv[:-1] + ['different']]:
                with self.assertRaises(RuntimeError): operator.context(changed)
            for patch in [{'backend': 'claude'}, {'checks': [{'kind': 'test', 'targets': ['anything']}]}, {'attempt': ID}, {'closing': True}, {'environment': 'implementation'}]:
                write(directory / 'task.json', {**task, **patch})
                with self.assertRaises(RuntimeError): operator.context(argv)
            write(directory / 'task.json', task)
            write(directory / 'remote-cleanup.json', {})
            with self.assertRaises(RuntimeError): operator.context(argv)
            (directory / 'remote-cleanup.json').unlink()
            (directory / 'admission-receipt.json').unlink()
            with self.assertRaises(FileNotFoundError): operator.context(argv)

    def test_changed_policy_or_runtime_purpose_refuses(self):
        with fixture() as (root, directory, runtime_path, runtime, task, settings, argv):
            write(runtime_path, {**runtime, 'environmentPurposes': ['source-review', 'implementation']})
            with self.assertRaises(RuntimeError): operator.context(argv)
            write(runtime_path, {**runtime, 'remoteExecutionProtocol': 3})
            with self.assertRaises(RuntimeError): operator.context(argv)
            write(runtime_path, runtime)
            write(root / 'policy.json', {})
            with self.assertRaises(RuntimeError): operator.context(argv)

    def test_mount_plan_hides_home_backend_and_claims_and_never_touches_auth_or_runs_a_model(self):
        with fixture() as (root, directory, runtime_path, runtime, task, settings, argv):
            def private_git(_settings, _task, stage):
                pointer = stage / 'git-pointer'; pointer.write_text('fixture only'); return pointer
            with mock.patch.object(operator, 'private_git', side_effect=private_git), mock.patch.object(operator.subprocess, 'run') as run:
                run.return_value.returncode = 0
                self.assertEqual(operator.main(argv), 0)
                bubble = run.call_args.args[0]
                self.assertIn('--unshare-all', bubble); self.assertIn('--share-net', bubble); self.assertIn('--clearenv', bubble)
                self.assertIn(['--ro-bind', task['worktree'], task['worktree']], [bubble[i:i+3] for i in range(len(bubble))])
                for name in operator.CONTROLS:
                    path = str(directory / name)
                    self.assertIn(['--ro-bind', path, path], [bubble[i:i+3] for i in range(len(bubble))])
                self.assertNotIn('SSH_AUTH_SOCK', bubble); self.assertNotIn('CLAUDE_CODE_OAUTH_TOKEN', bubble)
                self.assertNotIn('/home/daniel/.claude', ' '.join(bubble)); self.assertNotIn('/run/user', ' '.join(bubble))
                self.assertEqual(set(run.call_args.kwargs['env']), {'PATH', 'LANG'})
                self.assertTrue(run.call_args.kwargs['close_fds'])
                self.assertEqual(json.loads((directory / 'sandbox/home/.pi/agent/settings.json').read_text()), {'retry': {'enabled': False}})
                with self.assertRaises(FileExistsError): operator.main(argv)
                self.assertEqual(run.call_count, 1)

    def test_writable_source_requires_new_runtime_policy_and_exact_frozen_purpose(self):
        for environment in ['source-review', 'implementation']:
            with fixture() as (root, directory, runtime_path, runtime, task, settings, argv):
                approve_no_check(runtime_path, runtime, task, directory, environment)
                self.assertEqual(operator.context(argv)[2]['environment'], environment)
                def private_git(_settings, _task, stage):
                    p = stage / 'git-pointer'; p.write_text('fixture'); return p
                with mock.patch.object(operator, 'private_git', side_effect=private_git), mock.patch.object(operator.subprocess, 'run') as run:
                    run.return_value.returncode = 0
                    self.assertEqual(operator.main(argv), 0)
                    bubble = run.call_args.args[0]
                    mode = '--bind' if environment == 'implementation' else '--ro-bind'
                    self.assertIn([mode, task['worktree'], task['worktree']], [bubble[i:i+3] for i in range(len(bubble))])
                    for name in operator.CONTROLS:
                        path = str(directory / name)
                        self.assertIn(['--ro-bind', path, path], [bubble[i:i+3] for i in range(len(bubble))])
                # A new runtime flag cannot reinterpret an old policy approval.
                policy_path = root / 'policy.json'; policy = json.loads(policy_path.read_text())
                policy['operator'] = 'nixos-remote-source-review-v1'; write(policy_path, policy)
                entry = runtime['environments'][environment]
                entry['policy']['sha256'] = hashlib.sha256(policy_path.read_bytes()).hexdigest()
                task['execution'] = {'interfaceVersion': 2, 'id': environment, **entry}
                write(runtime_path, runtime); write(directory / 'task.json', task)
                with self.assertRaises(RuntimeError): operator.context(argv)

    def test_nonlocal_metadata_and_other_effort_refuse_without_exec(self):
        for mutation in ['url', 'effort', 'headers']:
            with fixture() as (root, directory, runtime_path, runtime, task, settings, argv):
                models_path = pathlib.Path(settings['localPiModels']); models = json.loads(models_path.read_text())
                if mutation == 'url': models['providers']['evo-x2']['baseUrl'] = 'https://other.invalid/v1'
                if mutation == 'headers': models['providers']['evo-x2']['headers'] = {'Authorization': 'forbidden'}
                if mutation == 'effort':
                    task['thinking'] = 'low'; write(directory / 'task.json', task)
                    launch = json.loads((directory / 'worker-launch.json').read_text()); launch['thinking'] = 'low'; write(directory / 'worker-launch.json', launch)
                write(models_path, models)
                def private_git(_settings, _task, stage):
                    p = stage / 'git-pointer'; p.write_text('fixture'); return p
                with mock.patch.object(operator, 'private_git', side_effect=private_git), mock.patch.object(operator.subprocess, 'run') as run:
                    with self.assertRaises(RuntimeError): operator.main(argv)
                    run.assert_not_called()

    def test_private_control_reader_refuses_symlinks_hardlinks_and_oversize(self):
        with tempfile.TemporaryDirectory() as name:
            root = pathlib.Path(name); path = root / 'control'; write(path, {})
            os.link(path, root / 'alias')
            with self.assertRaises(RuntimeError): operator.read_bytes(path, True)
            (root / 'alias').unlink(); (root / 'link').symlink_to(path)
            with self.assertRaises(RuntimeError): operator.read_bytes(root / 'link', True)
            with path.open('wb') as out: out.truncate(1024 * 1024 + 1)
            with self.assertRaises(RuntimeError): operator.read_bytes(path, True)

    def test_private_git_preserves_raw_attributes_without_history_or_config(self):
        with tempfile.TemporaryDirectory() as name:
            root = pathlib.Path(name); repo = root / 'repo'; stage = root / 'stage'; stage.mkdir(mode=0o700)
            tool = shutil.which('git'); settings = {'git': tool}
            def git(*args, check=True):
                return subprocess.run([tool, '-C', str(repo), '-c', 'commit.gpgSign=false', '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', *args],
                                      check=check, capture_output=True, text=True, env={**os.environ, 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_SYSTEM': '/dev/null'})
            subprocess.run([tool, 'init', '-q', str(repo)], check=True)
            (repo / 'source.txt').write_bytes(b'original\r\n')
            (repo / '.gitattributes').write_text('source.txt text filter=unsafe\n')
            (repo / '.git/info/attributes').write_text('* -text -filter -ident -working-tree-encoding\n')
            git('config', 'filter.unsafe.clean', 'echo MUST_NOT_EXECUTE'); git('config', 'remote.origin.url', 'ssh://private.invalid/repo')
            git('add', '.'); git('commit', '-qm', 'parent'); parent = git('rev-parse', 'HEAD').stdout.strip()
            (repo / 'source.txt').write_bytes(b'current\r\n'); git('add', '.'); git('commit', '-qm', 'selected')
            head = git('rev-parse', 'HEAD').stdout.strip(); branch = 'delegate/' + ID; git('branch', '-m', branch)
            task = {'worktree': str(repo), 'base': head, 'branch': branch}
            pointer = operator.private_git(settings, task, stage); view = stage / 'git'
            self.assertEqual(pointer.read_text(), 'gitdir: ' + str(view) + '\n')
            status = operator.git(settings, ['--git-dir=' + str(view), '--work-tree=' + str(repo), 'status', '--porcelain'], capture_output=True, text=True).stdout
            self.assertEqual(status, ''); self.assertEqual((repo / 'source.txt').read_bytes(), b'current\r\n')
            self.assertNotIn('private.invalid', (view / 'config').read_text()); self.assertNotIn('MUST_NOT_EXECUTE', (view / 'config').read_text())
            self.assertEqual((view / 'info/attributes').read_text(), '* -text -filter -ident -working-tree-encoding\n')
            self.assertNotEqual(subprocess.run([tool, '--git-dir=' + str(view), 'cat-file', '-e', parent], capture_output=True).returncode, 0)
            (repo / 'source.txt').write_bytes(b'later\\r\\n'); git('add', '.'); git('commit', '-qm', 'later')
            later = git('rev-parse', 'HEAD').stdout.strip()
            revision_stage = root / 'revision-stage'; revision_stage.mkdir(mode=0o700)
            operator.private_git(settings, task, revision_stage, revision=True)
            revision_view = revision_stage / 'git'
            for selected in [head, later]:
                self.assertEqual(subprocess.run([tool, '--git-dir=' + str(revision_view), 'cat-file', '-e', selected], capture_output=True).returncode, 0)
            self.assertNotEqual(subprocess.run([tool, '--git-dir=' + str(revision_view), 'cat-file', '-e', parent], capture_output=True).returncode, 0)
            self.assertNotIn('private.invalid', (revision_view / 'config').read_text())


@contextlib.contextmanager
def first_fixture():
    with fixture() as values:
        root, directory, runtime_path, runtime, task, settings, argv = values
        approve_no_check(runtime_path, runtime, task, directory)
        attempt = '87654321-4321-4321-4321-cba987654321'
        nonces = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222',
                  '33333333-3333-3333-3333-333333333333', '44444444-4444-4444-4444-444444444444']
        policy_path = root / 'policy.json'; policy = json.loads(policy_path.read_text())
        policy['operator'] = 'nixos-remote-first-revision-v3'; write(policy_path, policy)
        for entry in runtime['environments'].values(): entry['policy']['sha256'] = hashlib.sha256(policy_path.read_bytes()).hexdigest()
        runtime.update(remoteExecutionProtocol=3, revisionProtocol=1, remoteRevisionPreparationProtocol=1, remoteRevisionAdmissionProtocol=1,
                       path=runtime['environments']['implementation']['path'])
        write(runtime_path, runtime)
        task['execution'] = {'interfaceVersion': 2, 'id': 'implementation', **runtime['environments']['implementation']}
        task['nonce'] = nonces[1]; write(directory / 'task.json', task)
        revisions = directory / 'revisions'; revisions.mkdir(mode=0o700)
        current = revisions / attempt; current.mkdir(mode=0o700)
        for name in operator.REVISION_CONTROLS: write(current / name, {})
        plan = {'task': task['id'], 'attempt': attempt, 'backend': 'pi', 'model': task['model'], 'thinking': task['thinking']}
        write(current / 'attempt.json', plan)
        args = ['--print', '@' + str(current / 'brief.md')]
        write(current / 'worker-launch.json', {'task': task['id'], 'attempt': attempt, 'backend': 'pi', 'model': plan['model'],
              'thinking': plan['thinking'], 'command': settings['pi'], 'args': args})
        locks = pathlib.Path(runtime['state']) / '.locks'; locks.mkdir(mode=0o700)
        claims = locks / ('revisions-' + task['id']); claims.mkdir(mode=0o700)
        files = [locks / ('prepare-' + task['id'] + '.json'), claims / (attempt + '.json'),
                 locks / ('revision-admission-' + attempt + '.json'), locks / ('revision-attempt-' + attempt),
                 *[locks / ('nonce-' + nonce) for nonce in nonces]]
        for path in files: write(path, {})
        evidence = {'version': 1, 'task': task['id'], 'attempt': attempt, 'nonce': nonces[3],
                    'plan': {k: plan[k] for k in ('backend', 'model', 'thinking')}, 'controlFiles': list(map(str, files))}
        yield (*values, current, evidence, ['2', 'worker', str(runtime_path), task['id'], attempt, '-', settings['pi'], *args])


class FirstRevisionOperatorTests(unittest.TestCase):
    def test_exact_attempt_mounts_and_private_evidence_view(self):
        with first_fixture() as (*_, current, evidence, argv):
            task = json.loads((current.parent.parent / 'task.json').read_text())
            def private_git(_settings, _task, stage, revision=False):
                self.assertTrue(revision)
                pointer = stage / 'git-pointer'; pointer.write_text('fixture'); return pointer
            with mock.patch.object(operator.subprocess, 'run') as run, mock.patch.object(operator, 'private_git', side_effect=private_git):
                run.return_value.stdout = json.dumps(evidence); run.return_value.returncode = 0
                self.assertEqual(operator.main(argv), 0)
                self.assertEqual(run.call_count, 2)  # trusted helper + one worker, no model/retry
                bubble = run.call_args.args[0]; triples = [bubble[i:i+3] for i in range(len(bubble))]
                self.assertIn(['--ro-bind', task['directory'], task['directory']], triples)
                self.assertIn(['--ro-bind', str(current), str(current)], triples)
                for name in ['sessions', 'worker-output']:
                    path = str(current / name); self.assertIn(['--bind', path, path], triples)
                self.assertIn(['--bind', task['worktree'], task['worktree']], triples)
                self.assertIn(['--setenv', 'PI_DELEGATE_ATTEMPT', current.name], triples)
                for name in operator.REVISION_CONTROLS:
                    path = str(current / name); self.assertIn(['--ro-bind', path, path], triples)
                for path in evidence['controlFiles']: self.assertIn(['--ro-bind', path, path], triples)
                self.assertNotIn('SSH_AUTH_SOCK', bubble); self.assertNotIn('CLAUDE_CODE_OAUTH_TOKEN', bubble)
                self.assertIn(['--ro-bind', str(current / 'sandbox'), str(current / 'sandbox')], triples)

    def test_wrong_role_evidence_and_helper_failure_never_exec_worker(self):
        for mutation in ['task', 'attempt', 'nonce', 'route', 'foreign-file', 'helper-error']:
            with first_fixture() as (*_, current, evidence, argv):
                if mutation in ['task', 'attempt']: evidence[mutation] = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
                if mutation == 'nonce': evidence['nonce'] = 'not-a-uuid'
                if mutation == 'route': evidence['plan']['model'] = 'unapproved/model'
                if mutation == 'foreign-file':
                    foreign = current.parent.parent / 'task.json'; evidence['controlFiles'][0] = str(foreign)
                with mock.patch.object(operator.subprocess, 'run') as run:
                    run.return_value.stdout = json.dumps(evidence)
                    if mutation == 'helper-error': run.side_effect = subprocess.CalledProcessError(77, ['trusted-helper'])
                    with self.assertRaises((RuntimeError, ValueError, subprocess.CalledProcessError)): operator.main(argv)
                    self.assertEqual(run.call_count, 1)
                    self.assertFalse((current / 'sandbox').exists())


class NamespaceTests(unittest.TestCase):
    """Explicitly opted-in local kernel probe, immutable synthetic Pi executable.
    No daemon, model, authentication, network request or live task is invoked.
    """
    environment = 'source-review'

    def test_real_namespace_with_public_store_fixtures(self):
        self.assertEqual(os.environ.get('PI_TEST_REMOTE_REVIEW_NAMESPACE'), '1', 'Explicit namespace-test opt-in required')
        with fixture() as (root, directory, runtime_path, runtime, task, settings, argv):
            if self.environment == 'implementation':
                approve_no_check(runtime_path, runtime, task, directory)
            bwrap = shutil.which('bwrap'); self.assertTrue(bwrap, 'Bubblewrap must already be installed; no bootstrap')
            node = shutil.which('node'); self.assertTrue(node, 'Put the already installed Node runtime on PATH; no bootstrap')
            def store_file(name, data, executable=False):
                path = root / name; path.write_text(data); path.chmod(0o700 if executable else 0o600)
                return subprocess.run(['nix-store', '--add', str(path)], check=True, capture_output=True, text=True).stdout.strip()
            tool = shutil.which('git')
            repo = pathlib.Path(task['repo']); worktree = pathlib.Path(task['worktree'])
            subprocess.run([tool, 'init', '-q', str(repo)], check=True)
            (repo / 'source.txt').write_text('namespace fixture source\n')
            subprocess.run([tool, '-C', str(repo), 'add', '.'], check=True)
            subprocess.run([tool, '-C', str(repo), '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture'], check=True)
            subprocess.run([tool, '-C', str(repo), 'worktree', 'add', '-q', '-b', task['branch'], str(worktree)], check=True)
            task['base'] = subprocess.run([tool, '-C', str(worktree), 'rev-parse', 'HEAD'], check=True, capture_output=True, text=True).stdout.strip()
            (root / 'unrelated-private-data').write_text('public test sentinel, NOT a credential')
            probe = directory / 'probe.json'
            fake_pi = '#!' + str(pathlib.Path(sys.executable).resolve()) + '\n' + '''
import json, os, pathlib, subprocess, sys
runtime=json.loads(pathlib.Path(os.environ['PI_DELEGATE_RUNTIME']).read_text())
directory=pathlib.Path(sys.argv[1]).parent
checks={}
try:
 pathlib.Path('source.txt').write_text('FORBIDDEN')
 checks['sourceReadOnly']=False
 pathlib.Path('source.txt').write_text('namespace fixture source\\n')
except OSError: checks['sourceReadOnly']=True
checks['sourceCapabilityMatches']=checks.pop('sourceReadOnly') == ''' + repr(self.environment == 'source-review') + '''
for name in ''' + repr(operator.CONTROLS) + ''':
 try:
  (directory/name).write_text('FORBIDDEN')
  checks['control:'+name]=False
 except OSError: checks['control:'+name]=True
checks['privateHome']=os.environ.get('HOME')=='/home/sandbox'
checks['noInheritedSecret']='PI_REMOTE_FIXTURE_SECRET' not in os.environ
checks['noOtherSource']=not pathlib.Path(''' + repr(str(root / 'unrelated-private-data')) + ''').exists()
checks['noMainGit']=not pathlib.Path(''' + repr(str(repo / '.git/config')) + ''').exists()
checks['noClaims']=not (pathlib.Path(runtime['state'])/'.locks').exists()
checks['noRealSSHHome']=not pathlib.Path('/home/daniel/.ssh').exists()
checks['noDaemonSocket']=not pathlib.Path('/nix/var/nix/daemon-socket/socket').exists()
checks['gitStatusClean']=subprocess.run([runtime['git'],'status','--porcelain'],capture_output=True,text=True,check=True).stdout==''
models=json.loads((pathlib.Path(os.environ['HOME'])/'.pi/agent/models.json').read_text())
checks['onlyNoAuthRoute']=list(models['providers'])==['evo-x2'] and models['providers']['evo-x2']['apiKey']=='local-no-auth'
pathlib.Path(sys.argv[1]).write_text(json.dumps(checks))
sys.exit(0 if all(checks.values()) else 1)
'''
            command = store_file('fixture-no-model-pi', fake_pi, True)
            settings.update(entrypoint=str(pathlib.Path(shutil.which('false')).resolve()), bwrap=str(pathlib.Path(bwrap).resolve()),
                            node=str(pathlib.Path(node).resolve()), git=str(pathlib.Path(tool).resolve()), pi=command,
                            sourceRoot=str(pathlib.Path(sys.executable).resolve().parent.parent),
                            localPiModels=store_file('fixture-no-auth-models.json', (root / 'models.json').read_text()),
                            caFile=store_file('fixture-no-certificates.pem', ''))
            policy_text=json.dumps({'version':1,'operator':'nixos-remote-no-check-v2' if self.environment == 'implementation' else 'nixos-remote-source-review-v1','settings':settings})
            policy=store_file('fixture-review-policy.json', policy_text)
            entry=runtime['environments']['source-review']
            entry['launcher']=settings['entrypoint']; entry['policy']={'path':policy,'sha256':hashlib.sha256(policy_text.encode()).hexdigest()}
            if self.environment == 'implementation':
                runtime['environments']['implementation']['launcher'] = settings['entrypoint']
                runtime['environments']['implementation']['policy'] = entry['policy']
            runtime.update({k:settings[k] for k in ('node','git','pi')})
            immutable_runtime=store_file('fixture-review-runtime.json', json.dumps(runtime))
            task['execution']={'interfaceVersion':2,'id':self.environment,**runtime['environments'][self.environment]}; write(directory/'task.json',task)
            args=[str(probe)]
            write(directory/'worker-launch.json', {'task':ID,'attempt':'-','backend':'pi','model':task['model'],'thinking':'medium','command':command,'args':args})
            source=pathlib.Path(SPEC.origin)
            result=subprocess.run([sys.executable,'-B',str(source),'2','worker',immutable_runtime,ID,'-','-',command,*args],
                                  capture_output=True,text=True,env={**os.environ,'PI_REMOTE_FIXTURE_SECRET':'public-fixture-only'})
            self.assertEqual(result.returncode,0,result.stderr)
            checks=json.loads(probe.read_text()); self.assertTrue(all(checks.values()),checks)
            self.assertEqual((worktree/'source.txt').read_text(),'namespace fixture source\n')


class NamespaceWritableTests(NamespaceTests):
    environment = 'implementation'


if __name__ == '__main__':
    unittest.main()
