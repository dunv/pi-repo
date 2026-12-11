// Real filesystem/Git/socket/memfd with mocked immutable-tool locations,
// trusted host helper and bwrap execution. Not live model/host qualification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const source = fileURLToPath(new URL('../extensions/delegate/remote-review-sandbox.py', import.meta.url));

test('checked worker operator: real controls/socket/memfd and mocked namespace execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-worker-python-'));
  try {
    const script = join(root, 'test_worker.py');
    await writeFile(script, String.raw`
import copy, fcntl, hashlib, importlib.util, json, os, pathlib, shutil, socket, stat, subprocess, tempfile, threading, types, unittest
from unittest import mock
spec = importlib.util.spec_from_file_location('worker_operator', ${JSON.stringify(source)})
s = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)
REAL_RUN = subprocess.run
REAL_READ_BYTES = s.read_bytes
TASK = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
NONCE = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
ATTEMPT = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
FIRST_NONCE = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
CAPABILITY = 'a' * 64

def digest(data): return hashlib.sha256(data).hexdigest()
def write(path, data, mode=0o600):
    path.write_bytes(data.encode() if isinstance(data, str) else data); path.chmod(mode)
def doc(path, data):
    write(path, json.dumps(data)); return {'path': str(path), 'sha256': digest(path.read_bytes())}

class WorkerTests(unittest.TestCase):
    def setUp(self):
        os.umask(0o077)
        self.temp = tempfile.TemporaryDirectory(); self.root = pathlib.Path(self.temp.name); self.previous = pathlib.Path.cwd()
        self.git = shutil.which('git'); self.assertTrue(self.git)
        self.state = self.root / 'state'; self.state.mkdir(mode=0o700)
        self.directory = self.state / TASK; self.directory.mkdir(mode=0o700)
        self.sources = self.root / 'sources'; self.sources.mkdir(mode=0o700)
        self.repo = self.sources / TASK
        self.g('init', '-q', str(self.repo), cwd=self.root)
        write(self.repo / 'source.txt', 'original\n'); self.g('add', '.'); self.g('commit', '-qm', 'initial')
        parent = self.sources / (TASK + '.worktrees'); parent.mkdir(mode=0o700)
        self.worktree = parent / ('delegate-fixture-' + TASK)
        self.g('worktree', 'add', '-q', '-b', 'delegate/' + TASK, str(self.worktree)); self.worktree.chmod(0o700)
        self.head = self.g('rev-parse', 'HEAD').stdout.strip()
        self.socket_root = self.root / 'runtime'; self.socket_root.mkdir(mode=0o700)
        self.socket_parent = self.socket_root / 'pcb-ABCDEF'; self.socket_parent.mkdir(mode=0o700)
        self.socket_path = self.socket_parent / 's'
        self.sock = socket.socket(socket.AF_UNIX); self.sock.bind(str(self.socket_path)); self.sock.listen(1); self.socket_path.chmod(0o600)
        self.models_path = self.root / 'models.json'; self.policy_path = self.root / 'policy.json'; self.runtime_path = self.root / 'runtime.json'
        doc(self.models_path, {'providers': {'evo-x2': {'api': 'openai-completions', 'baseUrl': 'http://127.0.0.1:11434/v1',
            'apiKey': 'local-no-auth', 'models': [{'id': 'qwen3.8:27b'}]}}})
        self.settings = {key: '/nix/store/approved-' + key for key in ['entrypoint', 'node', 'pi', 'sourceRoot', 'bwrap', 'caFile', 'checkEntrypoint', 'checkLoader']}
        self.settings.update(git=self.git, localPiModels=str(self.models_path), checkMounts=[{'source': '/nix/store/alias-' + str(i), 'destination': target}
            for i, target in enumerate(['/bin/sh', '/bin/bash', '/usr/bin/env', '/lib64/ld-linux-x86-64.so.2', '/run/current-system/sw/share/nix-ld/lib'])])
        self.policy = {'version': 1, 'operator': 'nixos-remote-checked-v4', 'settings': self.settings}
        self.policy_seal = doc(self.policy_path, self.policy)
        self.entry = {'capabilities': {'source': 'writable-worktree', 'checks': True}, 'verificationProfiles': ['private'],
            'launcher': self.settings['entrypoint'], 'checkLauncher': self.settings['checkEntrypoint'], 'path': '/nix/store/approved-bin',
            'policy': self.policy_seal, 'routes': {'pi': ['evo-x2/qwen3.8:27b'], 'claude': []}}
        self.host = {'version': 1, 'id': 'fixture', 'machineIdSha256': digest(pathlib.Path('/etc/machine-id').read_bytes().strip())}
        self.runtime = {'remoteExecutionProtocol': 4, 'remoteCheckProtocol': 1, 'environmentProtocol': 2,
            'environmentPurposes': ['source-review', 'implementation', 'implementation-checked'], 'profiles': {'private': {'prepared': '/not-mounted-prepared'}},
            'environments': {'source-review': {}, 'implementation': {}, 'implementation-checked': self.entry},
            'remotePreparationProtocol': 1, 'remoteAdmissionProtocol': 1, 'containmentProtocol': 1, 'disposableProtocol': 1,
            'workerSlice': 'pi-delegates.slice', 'state': str(self.state), 'remoteSourceRoot': str(self.sources), 'executionHostId': 'fixture',
            'path': '/nix/store/approved-bin', **{key: self.settings[key] for key in ('node', 'git', 'pi')}}
        self.task = {'version': 2, 'id': TASK, 'nonce': NONCE, 'directory': str(self.directory), 'repo': str(self.repo),
            'worktree': str(self.worktree), 'branch': 'delegate/' + TASK, 'base': self.head,
            'backend': 'pi', 'model': 'evo-x2/qwen3.8:27b', 'thinking': 'medium', 'environment': 'implementation-checked',
            'checks': [{'kind': 'test', 'targets': ['//:unit']}], 'profile': 'private', 'remotePreparation': 1, 'remoteAdmission': 1,
            'executionHost': self.host, 'execution': {'interfaceVersion': 2, 'id': 'implementation-checked', **self.entry}, 'remoteCheck': {'version': 1}}
        self.args = ['--public-fixture-only']; self.attempt = '-'; self.plan = self.task; self.evidence_files = []
        for name in s.CONTROLS: doc(self.directory / name, {})
        self.refresh()
        self.calls = []; self.helper_calls = 0; self.forge_second = False; self.rc = 0; self.captured_capability = None; self.real_namespace = False
        self.environment = {'PI_DELEGATE_CHECK_SOCKET': str(self.socket_path), 'PI_DELEGATE_CHECK_CAPABILITY': CAPABILITY,
                            'SSH_AUTH_SOCK': '/must-not-inherit', 'PRIVATE_SENTINEL': 'must-not-inherit'}
        os.chdir(self.worktree)
    def tearDown(self):
        os.chdir(self.previous); self.sock.close(); self.temp.cleanup()
    def g(self, *args, cwd=None):
        return REAL_RUN([self.git, '-c', 'user.name=Fixture', '-c', 'user.email=f@invalid', '-c', 'commit.gpgSign=false', *args],
            cwd=str(cwd or self.repo), env={'HOME': str(self.root), 'PATH': os.environ['PATH'], 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_SYSTEM': '/dev/null'},
            check=True, capture_output=True, text=True)
    def refresh(self):
        doc(self.directory / 'task.json', self.task)
        current = self.directory if self.attempt == '-' else self.directory / 'revisions' / self.attempt
        doc(current / 'worker-launch.json', {'task': TASK, 'attempt': self.attempt, 'backend': 'pi', 'model': self.plan['model'],
            'thinking': self.plan['thinking'], 'command': self.settings['pi'], 'args': self.args})
        runtime_seal = doc(self.runtime_path, self.runtime)
        sock, parent = self.socket_path.lstat(), self.socket_parent.lstat()
        self.view = {'version': 1, 'task': TASK, 'attempt': None if self.attempt == '-' else self.attempt,
            'workerNonce': NONCE if self.attempt == '-' else FIRST_NONCE, 'executionHost': self.host, 'taskPlanHash': 'd' * 64,
            'runtime': runtime_seal, 'socket': {'path': str(self.socket_path), 'device': sock.st_dev, 'inode': sock.st_ino,
            'directory': {'path': str(self.socket_parent), 'device': parent.st_dev, 'inode': parent.st_ino}}, 'capabilitySha256': digest(CAPABILITY.encode())}
        doc(current / 'check-broker.json', self.view)
        self.context = {'version': 2, 'kind': 'remote-checked-worker-context', 'task': TASK, 'attempt': None if self.attempt == '-' else self.attempt,
            'nonce': NONCE if self.attempt == '-' else FIRST_NONCE,
            'plan': {key: self.plan[key] for key in ('backend', 'model', 'thinking')}, 'broker': self.view}
        if self.attempt != '-': self.context['controlFiles'] = self.evidence_files
    def prepare_first(self):
        self.attempt = ATTEMPT
        self.runtime.update(revisionProtocol=1, remoteRevisionPreparationProtocol=1, remoteRevisionAdmissionProtocol=1)
        current = self.directory / 'revisions' / ATTEMPT; current.mkdir(parents=True, mode=0o700)
        current.parent.chmod(0o700)
        self.plan = {'task': TASK, 'attempt': ATTEMPT, 'backend': 'pi', 'model': self.task['model'], 'thinking': self.task['thinking'],
                     'checkedInitialResult': {'version': 1, 'fingerprint': 'a'*64, 'sha256': 'b'*64, 'bytes': 123}}
        for name in s.REVISION_CONTROLS: doc(current / name, {})
        doc(current / 'attempt.json', self.plan); doc(current / 'submission.json', {'nonce': FIRST_NONCE})
        locks = self.state / '.locks'; locks.mkdir(mode=0o700)
        self.evidence_files = [str(locks / ('prepare-' + TASK + '.json')), str(locks / ('revisions-' + TASK) / (ATTEMPT + '.json')),
            str(locks / ('revision-admission-' + ATTEMPT + '.json')), str(locks / ('revision-attempt-' + ATTEMPT)),
            *[str(locks / ('nonce-' + nonce)) for nonce in ['eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', NONCE, 'ffffffff-ffff-ffff-ffff-ffffffffffff', FIRST_NONCE]]]
        for name in self.evidence_files:
            path=pathlib.Path(name); path.parent.mkdir(parents=True,exist_ok=True,mode=0o700); write(path,b'')
        self.refresh()
    def fake_run(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        if cmd[0] == self.settings['node']:
            self.helper_calls += 1
            self.assertEqual(cmd[1:], [self.settings['sourceRoot'] + '/extensions/delegate/remote-worker-context.mjs', str(self.runtime_path), TASK, self.attempt])
            self.assertEqual(kwargs['env'], {'PATH': self.runtime['path'], 'HOME': '/nonexistent', 'LANG': 'C.UTF-8',
                'PI_DELEGATE_CHECK_SOCKET': str(self.socket_path), 'PI_DELEGATE_CHECK_CAPABILITY': self.environment['PI_DELEGATE_CHECK_CAPABILITY']})
            evidence = copy.deepcopy(self.context)
            if self.forge_second and self.helper_calls == 2: evidence['broker']['socket']['inode'] += 1
            return types.SimpleNamespace(returncode=0, stdout=json.dumps(evidence))
        if cmd[0] == self.settings['bwrap']:
            self.assertEqual(len(kwargs['pass_fds']), 1)
            fd = kwargs['pass_fds'][0]; self.captured_capability = os.pread(fd, 65, 0)
            self.assertEqual(fcntl.fcntl(fd, fcntl.F_GET_SEALS), fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
            with self.assertRaises(OSError): os.pwrite(fd, b'x', 0)
            if self.real_namespace: return REAL_RUN(cmd, **kwargs)
            return types.SimpleNamespace(returncode=self.rc)
        return REAL_RUN(cmd, **kwargs)
    def run_operator(self, attempt=None):
        attempt = self.attempt if attempt is None else attempt
        with mock.patch.object(s, 'store', side_effect=lambda path: pathlib.Path(path)), mock.patch.object(s, 'broker_root', return_value=self.socket_root), \
             mock.patch.object(s, 'read_bytes', side_effect=lambda path, private=False: REAL_READ_BYTES(path, True if pathlib.Path(path).is_relative_to(self.root) else private)), \
             mock.patch.object(s.subprocess, 'run', side_effect=self.fake_run), mock.patch.dict(os.environ, self.environment, clear=True):
            return s.main(['2', 'worker', str(self.runtime_path), TASK, attempt, '-', self.settings['pi'], *self.args])
    def test_exact_mounts_ro_controls_and_only_own_socket(self):
        self.assertEqual(self.run_operator(), 0); self.assertEqual(self.helper_calls, 2)
        bubble, options = next(call for call in self.calls if call[0][0] == self.settings['bwrap'])
        triples = [bubble[i:i+3] for i in range(len(bubble)-2)]
        self.assertIn(['--ro-bind', str(self.directory), str(self.directory)], triples)
        self.assertIn(['--ro-bind', str(self.directory / 'sandbox' / 'state'), str(self.state)], triples)
        self.assertIn(['--ro-bind', str(self.socket_path), str(self.socket_path)], triples)
        writable = [(bubble[i+1], bubble[i+2]) for i, part in enumerate(bubble) if part == '--bind']
        self.assertEqual(set(writable), {(str(self.directory / 'sandbox' / 'home'), '/home/sandbox'), (str(self.worktree), str(self.worktree)),
            *[(str(self.directory / name), str(self.directory / name)) for name in ['sessions', 'worker-output', 'build-output']]})
        self.assertFalse(any(str(self.socket_parent) in pair or str(self.socket_root) in pair for pair in writable))
        self.assertFalse(any(part in bubble for part in ['/not-mounted-prepared', '/must-not-inherit', 'must-not-inherit', CAPABILITY]))
        self.assertIn('--share-net', bubble); self.assertIn('--clearenv', bubble)
        env = {bubble[i+1]: bubble[i+2] for i, part in enumerate(bubble) if part == '--setenv'}
        self.assertEqual(env['PI_DELEGATE_CHECK_SOCKET'], str(self.socket_path)); self.assertNotIn('PI_DELEGATE_CHECK_CAPABILITY', env)
        self.assertEqual(env['HOME'], '/home/sandbox'); self.assertNotIn('SSH_AUTH_SOCK', env)
        self.assertEqual(self.captured_capability, CAPABILITY.encode())
        self.assertEqual(options['env'], {'PATH': str(pathlib.Path(self.settings['bwrap']).parent), 'LANG': 'C.UTF-8'})
        self.assertIn('--ro-bind-data', bubble); self.assertIn(s.CAPABILITY_FILE, bubble)
        self.assertEqual(bubble[bubble.index('--checked-worker-bootstrap')+1:], [self.settings['pi'], *self.args])
        self.assertTrue((self.directory / 'sandbox' / 'home' / '.pi' / 'agent' / 'settings.json').is_file())
        with self.assertRaises(FileExistsError): self.run_operator()
    def test_inert_agents_are_ro_without_changing_skill_discovery(self):
        agents = self.worktree / '.agents'; agents.mkdir(mode=0o700); write(agents / 'inert', 'public data')
        self.assertEqual(self.run_operator(), 0)
        bubble = next(cmd for cmd, _ in self.calls if cmd[0] == self.settings['bwrap'])
        self.assertIn(['--ro-bind', str(agents), str(agents)], [bubble[i:i+3] for i in range(len(bubble)-2)])
    def test_missing_or_wrong_capability_and_socket_permission_refuse(self):
        self.environment['PI_DELEGATE_CHECK_CAPABILITY'] = '0' * 64
        with self.assertRaises(RuntimeError): self.run_operator()
        self.environment['PI_DELEGATE_CHECK_CAPABILITY'] = CAPABILITY; self.socket_path.chmod(0o666)
        with self.assertRaises(RuntimeError): self.run_operator()
        self.assertFalse(any(cmd[0] == self.settings['bwrap'] for cmd, _ in self.calls))
    def test_forged_bound_view_refuses_before_launch(self):
        self.view['socket']['inode'] += 1; doc(self.directory / 'check-broker.json', self.view)
        with self.assertRaises(RuntimeError): self.run_operator()
    def test_fresh_context_rechecked_after_git_and_home_preparation(self):
        self.forge_second = True
        with self.assertRaises(RuntimeError): self.run_operator()
        self.assertEqual(self.helper_calls, 2); self.assertFalse(any(cmd[0] == self.settings['bwrap'] for cmd, _ in self.calls))
    def test_unapproved_first_and_wrong_runtime_or_policy_refuse(self):
        with self.assertRaises(RuntimeError): self.run_operator(ATTEMPT)
        self.runtime['remoteCheckProtocol'] = 0; self.refresh()
        with self.assertRaises(RuntimeError): self.run_operator()
        self.runtime['remoteCheckProtocol'] = 1; self.policy['operator'] = 'nixos-remote-no-check-v2'
        self.policy_seal.update(doc(self.policy_path, self.policy)); self.refresh()
        with self.assertRaises(RuntimeError): self.run_operator()
    def test_worker_launch_and_cleanup_changes_refuse(self):
        doc(self.directory / 'worker-launch.json', {})
        with self.assertRaises(RuntimeError): self.run_operator()
        self.refresh(); doc(self.directory / 'remote-cleanup-closing.json', {})
        with self.assertRaises(RuntimeError): self.run_operator()
    def test_first_current_outputs_and_exact_evidence_only_are_exposed(self):
        self.prepare_first(); self.assertEqual(self.run_operator(), 0)
        bubble = next(cmd for cmd, _ in self.calls if cmd[0] == self.settings['bwrap'])
        triples=[bubble[i:i+3] for i in range(len(bubble)-2)]
        current=self.directory/'revisions'/ATTEMPT
        self.assertIn(['--ro-bind',str(self.directory),str(self.directory)],triples)
        self.assertIn(['--ro-bind',str(current),str(current)],triples)
        self.assertNotIn(['--bind',str(self.directory),str(self.directory)],triples)
        for name in ['worker-output','sessions']: self.assertIn(['--bind',str(current/name),str(current/name)],triples)
        for name in self.evidence_files: self.assertIn(['--ro-bind',name,name],triples)
        self.assertNotIn(['--bind',str(self.state/'.locks'),str(self.state/'.locks')],triples)
        env={bubble[i+1]:bubble[i+2] for i,part in enumerate(bubble) if part=='--setenv'}
        self.assertEqual(env['PI_DELEGATE_ATTEMPT'],ATTEMPT)
    def test_first_cannot_use_initial_nonce_or_invented_evidence(self):
        self.prepare_first(); self.context['nonce']=NONCE
        with self.assertRaises(RuntimeError): self.run_operator()
        self.refresh(); self.context['controlFiles']=self.context['controlFiles'][:-1]
        with self.assertRaises(RuntimeError): self.run_operator()
    @unittest.skipUnless(os.environ.get('PI_TEST_REMOTE_REVIEW_NAMESPACE') == '1', 'explicit model-free namespace probe opt-in')
    def test_real_namespace_socket_capability_and_closed_controls(self):
        self.real_namespace_probe()
    @unittest.skipUnless(os.environ.get('PI_TEST_REMOTE_REVIEW_NAMESPACE') == '1', 'explicit model-free namespace probe opt-in')
    def test_real_first_namespace_own_socket_and_ro_previous_controls(self):
        self.prepare_first(); self.real_namespace_probe()
    def real_namespace_probe(self):
        # Only public fixture executable/source go into the store. Real host
        # helper/cgroups are SYNTHETIC; this is NOT native remote qualification.
        python = os.path.realpath(s.sys.executable)
        public = self.root / 'public-worker.py'
        write(public, '#!' + python + '\n' + '''
import json, os, pathlib, socket
runtime=json.loads(pathlib.Path(os.environ['PI_DELEGATE_RUNTIME']).read_text())
directory=pathlib.Path(runtime['state'])/os.environ['PI_DELEGATE_TASK']
current=directory/'revisions'/os.environ['PI_DELEGATE_ATTEMPT'] if 'PI_DELEGATE_ATTEMPT' in os.environ else directory
checks={'privateHome':os.environ['HOME']=='/home/sandbox', 'noSentinel':'PRIVATE_SENTINEL' not in os.environ,
        'exactOwnEvidence':len([p for p in (pathlib.Path(runtime['state'])/'.locks').rglob('*') if p.is_file()])==(8 if current!=directory else 0),
        'noOriginalGit':not pathlib.Path(json.loads((directory/'task.json').read_text())['repo']).exists(),
        'capabilityPrivate':len(os.environ['PI_DELEGATE_CHECK_CAPABILITY'])==64}
for name in ['task.json','check-broker.json','started.json','report.md','result.json','remote-cleanup-closing.json','forged.json']:
 try: (directory/name).write_text('FORBIDDEN'); checks['ro:'+name]=False
 except OSError: checks['ro:'+name]=True
for root in [directory,current]:
 try: (root/'checks').mkdir(); checks['checksProtected:'+str(root)]=False
 except OSError: checks['checksProtected:'+str(root)]=True
 try: (root/'forged-result.json').write_text('FORBIDDEN'); checks['absentProtected:'+str(root)]=False
 except OSError: checks['absentProtected:'+str(root)]=True
try: pathlib.Path('/run/pi-delegate-check-capability').write_text('FORBIDDEN'); checks['capabilityRO']=False
except OSError: checks['capabilityRO']=True
for name in ['sessions','worker-output']:
 (current/name/'probe').write_text('public probe'); checks['writable:'+name]=True
(directory/'build-output'/'probe').write_text('public probe'); checks['buildOutputWritable']=True
pathlib.Path('source-probe').write_text('public source edit'); checks['sourceWritable']=True
client=socket.socket(socket.AF_UNIX); client.connect(os.environ['PI_DELEGATE_CHECK_SOCKET'])
client.sendall(json.dumps({'version':1,'index':0,'capability':os.environ['PI_DELEGATE_CHECK_CAPABILITY']}).encode()); client.shutdown(socket.SHUT_WR)
checks['socketWorks']=client.recv(64)==b'ACK'; client.close()
(current/'worker-output'/'namespace.json').write_text(json.dumps(checks))
raise SystemExit(0 if all(checks.values()) else 1)
''', 0o700)
        def add_store(path):
            return REAL_RUN(['nix-store', '--add', str(path)], check=True, capture_output=True, text=True).stdout.strip()
        pi = add_store(public)
        operator_copy = self.root / 'public-worker-operator.py'; write(operator_copy, pathlib.Path(s.__file__).read_bytes())
        operator = add_store(operator_copy)
        self.settings['bwrap'] = os.path.realpath(shutil.which('bwrap')); self.settings['pi'] = pi
        self.runtime['pi'] = pi
        self.policy_seal.update(doc(self.policy_path, self.policy)); self.refresh()
        received, errors = [], []
        self.sock.settimeout(15)
        def serve():
            try:
                connection, _ = self.sock.accept()
                with connection:
                    data=b''
                    while True:
                        part=connection.recv(256)
                        if not part: break
                        data+=part
                    received.append(json.loads(data)); connection.sendall(b'ACK')
            except Exception as error: errors.append(str(error))
        thread=threading.Thread(target=serve,daemon=True); thread.start(); self.real_namespace=True
        with mock.patch.object(s, '__file__', operator): self.assertEqual(self.run_operator(), 0)
        thread.join(16)
        self.assertFalse(errors); self.assertFalse(thread.is_alive())
        self.assertEqual(received, [{'version':1,'index':0,'capability':CAPABILITY}])
        current=self.directory if self.attempt=='-' else self.directory/'revisions'/self.attempt
        checks=json.loads((current/'worker-output'/'namespace.json').read_text()); self.assertTrue(all(checks.values()),checks)
    def test_bootstrap_reads_private_ro_capability_and_executes_exact_command(self):
        path = self.root / 'private-capability'; write(path, CAPABILITY, 0o400)
        with mock.patch.object(s, 'CAPABILITY_FILE', str(path)), mock.patch.object(s, 'store', side_effect=lambda p: pathlib.Path(p)), \
             mock.patch.dict(os.environ, {'HOME': '/home/sandbox'}, clear=True), mock.patch.object(s.os, 'execve') as execute:
            s.worker_bootstrap([self.settings['pi'], *self.args])
            command, argv, env = execute.call_args.args
            self.assertEqual(command, self.settings['pi']); self.assertEqual(argv, [self.settings['pi'], *self.args])
            self.assertEqual(env, {'HOME': '/home/sandbox', 'PI_DELEGATE_CHECK_CAPABILITY': CAPABILITY})
            path.chmod(0o600)
            with self.assertRaises(RuntimeError): s.worker_bootstrap([self.settings['pi']])

unittest.main(verbosity=2)
`);
    const result = await exec('python3', ['-B', script], { env: process.env, maxBuffer: 1024 * 1024 });
    assert.match(result.stderr, /Ran 12 tests/); assert.match(result.stderr, /\nOK(?: \(skipped=2\))?\n/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
