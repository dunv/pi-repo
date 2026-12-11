"""Pi/no-auth worker operator; legacy payloads retain their exact contracts.
Raw payload4 supports INITIAL/ONE FIRST checked workers with independently
approved host context and attempt-only broker sockets. Native transport stays closed.
No prepared dependencies, global locks, backend or host HOME enter this worker.
Host run.mjs retains task lock/admission/scope guards and supervises heavy checks.
"""
import fcntl
import hashlib
import json
import os
import pathlib
import re
import stat
import subprocess
import sys

UUID = re.compile(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}')
OID = re.compile(r'[a-f0-9]{40}')
CAPABILITY_FILE = '/run/pi-delegate-check-capability'
CONTROLS = ('task.json', 'brief.md', 'worker-policy.md', 'worker-launch.json', 'started.json', 'containment.json',
            'submission.json', 'preparation-intent.json', 'preparation-complete.json', 'admission-intent.json', 'admission-receipt.json')
OPTIONAL_CONTROLS = ('admission-complete.json',)
REVISION_CONTROLS = ('attempt.json', 'brief.md', 'worker-policy.md', 'worker-launch.json', 'started.json', 'containment.json',
                     'revision-preparation-intent.json', 'revision-preparation-complete.json', 'submission.json',
                     'admission-intent.json', 'admission-receipt.json')


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def canonical(path):
    p = pathlib.Path(path)
    require(p.is_absolute() and p.resolve(strict=True) == p, 'Noncanonical/missing input')
    return p


def private_directory(path):
    p = canonical(path)
    s = p.stat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and stat.S_IMODE(s.st_mode) == 0o700, 'Private user-owned directory required')
    return p


def store(path):
    p = pathlib.Path(path)
    require(p.is_absolute() and str(p).startswith('/nix/store/') and str(p.resolve(strict=True)).startswith('/nix/store/'), 'Immutable store input required')
    return p


def read_bytes(path, private=False):
    p = canonical(path)
    fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_size <= 1024 * 1024, 'Invalid/oversized control input')
        require(not s.st_mode & (0o077 if private else 0o022), 'Unsafe control input mode')
        require(s.st_uid == os.getuid() if private else str(p).startswith('/nix/store/'), 'Foreign control input')
        require(not private or s.st_nlink == 1, 'Shared private control input')
        data = os.read(fd, s.st_size + 1)
        after = os.fstat(fd)
        stamp = lambda value: (value.st_dev, value.st_ino, value.st_uid, value.st_mode, value.st_nlink, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
        require(len(data) == s.st_size and stamp(s) == stamp(after) == stamp(p.lstat())
                and p.resolve(strict=True) == p, 'Control input changed')
        return data
    finally:
        os.close(fd)


def document(path, private=False):
    return json.loads(read_bytes(path, private))


def git(settings, args, **kwargs):
    env = {'PATH': str(pathlib.Path(settings['git']).parent), 'HOME': '/nonexistent', 'LANG': 'C.UTF-8',
           'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_SYSTEM': '/dev/null', 'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0'}
    return subprocess.run([settings['git'], '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', *args],
                          env=env, check=True, **kwargs)


def private_git(settings, task, stage, revision=False):
    """Only selected base/current objects; no config/history/hooks/alternates.
    Raw highest-precedence attributes preserve the exact transported file bytes.
    """
    worktree = task['worktree']
    head = git(settings, ['-C', worktree, 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    require(OID.fullmatch(head) and OID.fullmatch(task['base']) and (revision or head == task['base']), 'Initial source-review HEAD changed')
    selected = sorted({head, task['base']}) if revision else [head]
    require(git(settings, ['-C', worktree, 'rev-parse', '--show-object-format'], capture_output=True, text=True).stdout.strip() == 'sha1', 'Unsupported object format')
    objects = git(settings, ['-C', worktree, 'rev-list', '--objects', '--no-object-names', '--no-walk', *selected], capture_output=True, text=True).stdout.splitlines()
    require(0 < len(objects) <= 30000 and all(OID.fullmatch(oid) for oid in objects), 'Oversized/invalid selected object set')
    view = stage / 'git'
    git(settings, ['init', '--quiet', '--bare', '--template=', str(view)])
    pack = stage / 'selected.pack'
    with pack.open('wb') as out:
        git(settings, ['-C', worktree, 'pack-objects', '--stdout', '--no-reuse-delta', '--no-reuse-object', '--window=0'],
            input='\n'.join(sorted(set(objects))) + '\n', text=True, stdout=out)
    with pack.open('rb') as inp:
        git(settings, ['--git-dir=' + str(view), 'index-pack', '--stdin'], stdin=inp, stdout=subprocess.DEVNULL)
    pack.unlink()
    git(settings, ['--git-dir=' + str(view), 'symbolic-ref', 'HEAD', 'refs/heads/' + task['branch']])
    git(settings, ['--git-dir=' + str(view), 'update-ref', 'refs/heads/' + task['branch'], head])
    (view / 'shallow').write_text('\n'.join(selected) + '\n')
    for key, value in [('core.bare', 'false'), ('core.worktree', worktree), ('core.hooksPath', '/dev/null'), ('core.filemode', 'true')]:
        git(settings, ['--git-dir=' + str(view), 'config', key, value])
    (view / 'info').mkdir(mode=0o700, exist_ok=True)
    (view / 'info' / 'attributes').write_text('* -text -filter -ident -working-tree-encoding\n')
    git(settings, ['--git-dir=' + str(view), '--work-tree=' + worktree, 'read-tree', head])
    pointer = stage / 'git-pointer'
    pointer.write_text('gitdir: ' + str(view) + '\n')
    return pointer


def broker_root():
    # Fixed host location, never a runtime/source/model selector.
    return pathlib.Path('/run/user') / str(os.getuid())


def checked_broker(evidence, runtime_path, task, attempt, plan, attempt_directory):
    revision = attempt != '-'
    nonce = document(attempt_directory / 'submission.json', True)['nonce'] if revision else task['nonce']
    require(UUID.fullmatch(nonce) and (not revision or nonce != task['nonce']), 'Checked worker nonce mismatch')
    require(isinstance(evidence, dict) and set(evidence) == {'version', 'kind', 'task', 'attempt', 'nonce', 'plan', 'broker'} | ({'controlFiles'} if revision else set())
            and evidence['version'] == 2 and evidence['kind'] == 'remote-checked-worker-context'
            and evidence['task'] == task['id'] and evidence['attempt'] == (attempt if revision else None) and evidence['nonce'] == nonce
            and evidence['plan'] == {key: plan[key] for key in ('backend', 'model', 'thinking')}, 'Checked worker context mismatch')
    view = evidence['broker']
    require(isinstance(view, dict) and set(view) == {'version', 'task', 'attempt', 'workerNonce', 'executionHost', 'taskPlanHash', 'runtime', 'socket', 'capabilitySha256'}
            and view['version'] == 1 and view['task'] == task['id'] and view['attempt'] == (attempt if revision else None) and view['workerNonce'] == nonce
            and view['executionHost'] == task['executionHost'] and re.fullmatch(r'[a-f0-9]{64}', view['taskPlanHash'])
            and view['runtime'] == {'path': str(runtime_path), 'sha256': hashlib.sha256(read_bytes(runtime_path)).hexdigest()}
            and view == document(attempt_directory / 'check-broker.json', True), 'Checked socket binding changed')
    path, capability = os.environ.get('PI_DELEGATE_CHECK_SOCKET', ''), os.environ.get('PI_DELEGATE_CHECK_CAPABILITY', '')
    require(pathlib.Path(path).parent.parent == broker_root() and pathlib.Path(path).name == 's'
            and re.fullmatch(r'pcb-[a-zA-Z0-9]{6}', pathlib.Path(path).parent.name) and re.fullmatch(r'[a-f0-9]{64}', capability) and view['capabilitySha256'] == hashlib.sha256(capability.encode()).hexdigest(), 'Wrong attempt socket capability')
    socket = canonical(path); directory = private_directory(socket.parent)
    sock_stat, dir_stat = socket.lstat(), directory.lstat()
    require(stat.S_ISSOCK(sock_stat.st_mode) and sock_stat.st_uid == os.getuid() and stat.S_IMODE(sock_stat.st_mode) == 0o600 and sock_stat.st_nlink == 1
            and view['socket'] == {'path': path, 'device': sock_stat.st_dev, 'inode': sock_stat.st_ino,
                                   'directory': {'path': str(directory), 'device': dir_stat.st_dev, 'inode': dir_stat.st_ino}}, 'Socket was replaced/aliased')
    return view, evidence.get('controlFiles', [])


def checked_worker_evidence(runtime_path, runtime, task, settings, attempt, plan, attempt_directory):
    helper = store(str(pathlib.Path(settings['sourceRoot']) / 'extensions/delegate/remote-worker-context.mjs'))
    validated = subprocess.run([settings['node'], str(helper), str(runtime_path), task['id'], attempt], check=True,
                               capture_output=True, text=True, close_fds=True,
                               env={'PATH': runtime['path'], 'HOME': '/nonexistent', 'LANG': 'C.UTF-8',
                                    'PI_DELEGATE_CHECK_SOCKET': os.environ.get('PI_DELEGATE_CHECK_SOCKET', ''),
                                    'PI_DELEGATE_CHECK_CAPABILITY': os.environ.get('PI_DELEGATE_CHECK_CAPABILITY', '')})
    require(len(validated.stdout.encode()) <= 131072, 'Oversized checked worker context')
    return checked_broker(json.loads(validated.stdout), runtime_path, task, attempt, plan, attempt_directory)


def context(argv):
    require(len(argv) >= 7 and argv[:2] == ['2', 'worker'] and argv[5] == '-', 'Only worker purpose is approved')
    _, _, runtime_path, task_id, attempt, _, command, *args = argv
    require(attempt == '-' or UUID.fullmatch(attempt), 'Exact worker attempt required')
    require(UUID.fullmatch(task_id), 'Invalid task ID')
    runtime_path = store(runtime_path)
    runtime = document(runtime_path)
    require(runtime.get('remoteExecutionProtocol') in (None, 2, 3, 4), 'Unsupported remote execution version')
    checked = runtime.get('remoteExecutionProtocol') == 4
    revisions = runtime.get('remoteExecutionProtocol') == 3 or checked and attempt != '-'
    if checked:
        require(runtime.get('remoteCheckProtocol') == 1, 'Explicit checked runtime required')
    require(attempt == '-' or revisions, 'FIRST revision purpose is not approved')
    if revisions:
        require(runtime.get('revisionProtocol') == 1 and runtime.get('remoteRevisionPreparationProtocol') == 1
                and runtime.get('remoteRevisionAdmissionProtocol') == 1, 'FIRST lifecycle opt-in required')
    writable = runtime.get('remoteExecutionProtocol') in (2, 3, 4)
    purposes = ['source-review', 'implementation', 'implementation-checked'] if checked else ['source-review', 'implementation'] if writable else ['source-review']
    require(runtime.get('environmentProtocol') == 2 and runtime.get('environmentPurposes') == purposes
            and (isinstance(runtime.get('profiles'), dict) and bool(runtime['profiles']) if checked else runtime.get('profiles') == {})
            and set(runtime['environments']) == set(purposes), 'Explicit runtime purposes/profiles required')
    require(runtime.get('remotePreparationProtocol') == 1 and runtime.get('remoteAdmissionProtocol') == 1 and runtime.get('containmentProtocol') == 1
            and runtime.get('disposableProtocol') == 1 and runtime.get('workerSlice') == 'pi-delegates.slice', 'Remote lifecycle/slice contract required')
    state = private_directory(runtime['state'])
    sources = private_directory(runtime['remoteSourceRoot'])
    require(state != sources and not state.is_relative_to(sources) and not sources.is_relative_to(state), 'Source/state roots must be disjoint')
    directory = private_directory(state / task_id)
    task = document(directory / 'task.json', True)
    require(task['version'] == 2 and task['id'] == task_id and task['directory'] == str(directory) and task['branch'] == 'delegate/' + task_id
            and task.get('backend') == 'pi' and (task.get('environment') == 'implementation-checked' if checked else task.get('environment') in purposes)
            and (isinstance(task.get('checks'), list) and 0 < len(task['checks']) <= 8 and task.get('profile') in runtime['profiles']
                 and task.get('remoteCheck', {}).get('version') == 1 if checked else task.get('checks') == [] and 'profile' not in task)
            and task.get('remotePreparation') == 1 and task.get('remoteAdmission') == 1 and 'attempt' not in task
            and not task.get('closing'), 'Unsupported or changed task')
    host = task['executionHost']
    require(host.get('version') == 1 and host['id'] == runtime['executionHostId'] and host['machineIdSha256'] == hashlib.sha256(pathlib.Path('/etc/machine-id').read_bytes().strip()).hexdigest(), 'Execution host mismatch')
    require(task['repo'] == str(sources / task_id), 'Repository outside exact remote source root')
    private_directory(task['repo'])
    worktree = canonical(task['worktree'])
    require(worktree.parent == pathlib.Path(task['repo'] + '.worktrees') and worktree.name.endswith(task_id) and pathlib.Path.cwd() == worktree, 'Worktree identity mismatch')
    environment = task['environment']
    entry = runtime['environments'][environment]
    require(task['execution'] == {'interfaceVersion': 2, 'id': environment, **entry}
            and entry['capabilities'] == {'source': 'writable-worktree' if environment in ('implementation', 'implementation-checked') else 'read-only', 'checks': checked}
            and (task['profile'] in entry['verificationProfiles'] and entry['checkLauncher'] is not None if checked else entry['verificationProfiles'] == [] and entry['checkLauncher'] is None)
            and entry['routes']['claude'] == [] and task['model'] in entry['routes']['pi'], 'Frozen worker environment changed')
    seal = entry['policy']; raw = read_bytes(seal['path'])
    require(hashlib.sha256(raw).hexdigest() == seal['sha256'], 'Policy seal mismatch')
    policy = json.loads(raw)
    require(set(policy) == {'version', 'operator', 'settings'} and policy['version'] == 1 and policy['operator'] == ('nixos-remote-checked-v4' if checked else 'nixos-remote-first-revision-v3' if revisions else 'nixos-remote-no-check-v2' if writable else 'nixos-remote-source-review-v1'), 'Unsupported remote operator')
    settings = policy['settings']
    require(set(settings) == {'entrypoint', 'bwrap', 'node', 'git', 'pi', 'sourceRoot', 'localPiModels', 'caFile'}
            | ({'checkEntrypoint', 'checkLoader', 'checkMounts'} if checked else set()), 'Invalid operator settings')
    for key, path in settings.items():
        if key != 'checkMounts': store(path)
    if checked:
        require(entry['checkLauncher'] == settings['checkEntrypoint'], 'Frozen check launcher changed')
        mounts = settings['checkMounts']
        require(isinstance(mounts, list) and len(mounts) == 5
                and all(isinstance(m, dict) and set(m) == {'source', 'destination'} for m in mounts)
                and {m['destination'] for m in mounts} == {'/bin/sh', '/bin/bash', '/usr/bin/env', '/lib64/ld-linux-x86-64.so.2', '/run/current-system/sw/share/nix-ld/lib'}, 'Invalid offline mount policy')
        for mount in mounts: store(mount['source'])
    require(entry['launcher'] == settings['entrypoint'] and all(runtime[key] == settings[key] for key in ('node', 'git', 'pi'))
            and command == runtime['pi'], 'Runtime/worker executable drift')
    attempt_directory = directory if attempt == '-' else private_directory(directory / 'revisions' / attempt)
    plan, evidence_files = task, []
    if attempt != '-' and not checked:
        helper = store(str(pathlib.Path(settings['sourceRoot']) / 'extensions/delegate/remote-worker-context.mjs'))
        validated = subprocess.run([settings['node'], str(helper), str(runtime_path), task_id, attempt], check=True,
                                   capture_output=True, text=True, close_fds=True,
                                   env={'PATH': runtime['path'], 'HOME': '/nonexistent', 'LANG': 'C.UTF-8'})
        require(len(validated.stdout.encode()) <= 131072, 'Oversized worker context')
        evidence = json.loads(validated.stdout)
        require(set(evidence) == {'version', 'task', 'attempt', 'nonce', 'plan', 'controlFiles'} and evidence['version'] == 1
                and evidence['task'] == task_id and evidence['attempt'] == attempt and UUID.fullmatch(evidence['nonce']), 'FIRST worker context mismatch')
        plan = document(attempt_directory / 'attempt.json', True)
        require(plan['task'] == task_id and plan['attempt'] == attempt and {k: plan[k] for k in ('backend', 'model', 'thinking')} == evidence['plan']
                and plan['backend'] == 'pi', 'FIRST route changed')
        evidence_files = evidence['controlFiles']
    elif attempt != '-':
        plan = document(attempt_directory / 'attempt.json', True)
        require(plan['task'] == task_id and plan['attempt'] == attempt and plan['backend'] == 'pi'
                and isinstance(plan.get('checkedInitialResult'), dict) and plan['checkedInitialResult'].get('version') == 1, 'Checked FIRST plan missing')
    else:
        require(not (directory / 'revisions').exists(), 'Revision state blocks INITIAL launch')
    launch = document(attempt_directory / 'worker-launch.json', True)
    require(launch == {'task': task_id, 'attempt': attempt, 'backend': 'pi', 'model': plan['model'], 'thinking': plan['thinking'], 'command': command, 'args': args}, 'Frozen worker argv changed')
    require(not any((directory / name).exists() for name in ('remote-cleanup.json', 'remote-cleanup-closing.json', 'remote-revision-cleanup.json', 'remote-revision-cleanup-closing.json')), 'Cleanup state blocks launch')
    for name in CONTROLS:
        read_bytes(directory / name, True)
    broker = None
    if checked:
        broker, evidence_files = checked_worker_evidence(runtime_path, runtime, task, settings, attempt, plan, attempt_directory)
    if attempt != '-':
        require(isinstance(evidence_files, list) and len(evidence_files) == 8 and len(set(evidence_files)) == 8, 'Exact FIRST evidence required')
        pattern = re.compile(r'(?:prepare-' + task_id + r'\.json|revisions-' + task_id + '/' + attempt + r'\.json|revision-admission-' + attempt
                             + r'\.json|revision-attempt-' + attempt + r'|nonce-' + UUID.pattern + ')')
        for path in evidence_files:
            path = canonical(path)
            require(pattern.fullmatch(str(path.relative_to(state / '.locks'))), 'Foreign worker evidence')
            read_bytes(path, True)
        for name in REVISION_CONTROLS:
            read_bytes(attempt_directory / name, True)
    return runtime_path, runtime, task, directory, worktree, settings, command, args, attempt_directory, plan, evidence_files, broker


def worker_bootstrap(argv):
    # Runs only INSIDE the already built namespace. No source-selected module,
    # setup, shell or model configuration. Capability never enters bwrap argv.
    require(len(argv) >= 1, 'Missing worker executable')
    command, *args = argv
    store(command)
    fd = os.open(CAPABILITY_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_size == 64 and not info.st_mode & 0o222, 'Unsafe capability view')
        capability = os.read(fd, 65).decode('ascii')
        require(re.fullmatch(r'[a-f0-9]{64}', capability), 'Invalid capability view')
    finally:
        os.close(fd)
    env = dict(os.environ)
    require('PI_DELEGATE_CHECK_CAPABILITY' not in env, 'Unexpected inherited capability')
    env['PI_DELEGATE_CHECK_CAPABILITY'] = capability
    os.execve(command, [command, *args], env)


def main(argv):
    os.umask(0o077)
    original = context(argv)
    runtime_path, runtime, task, directory, worktree, settings, command, args, attempt_directory, plan, evidence_files, broker = original
    revision = attempt_directory != directory
    closed_outputs = runtime.get('remoteExecutionProtocol') in (3, 4)
    stage = attempt_directory / 'sandbox'
    stage.mkdir(mode=0o700)  # Exclusive; interrupted launch never resets/retries.
    pointer = private_git(settings, task, stage, revision=True) if revision else private_git(settings, task, stage)
    home = stage / 'home'; home.mkdir(mode=0o700)
    agent = home / '.pi' / 'agent'; agent.mkdir(parents=True, mode=0o700)
    models = document(settings['localPiModels'])
    require(set(models) == {'providers'} and set(models['providers']) == {'evo-x2'}, 'Only the dedicated no-auth provider is approved')
    provider = models['providers']['evo-x2']
    require(set(provider) <= {'api', 'baseUrl', 'apiKey', 'models', 'compat'} and provider.get('api') == 'openai-completions'
            and provider.get('apiKey') == 'local-no-auth' and provider.get('baseUrl') == 'http://127.0.0.1:11434/v1'
            and len(provider['models']) == 1 and provider['models'][0]['id'] == 'qwen3.8:27b'
            and plan['model'] == 'evo-x2/qwen3.8:27b' and plan['thinking'] == 'medium'
            and set(provider['models'][0]) <= {'id', 'name', 'reasoning', 'input', 'contextWindow', 'maxTokens', 'cost', 'compat'}, 'Unsupported no-auth route/effort')
    (agent / 'models.json').write_text(json.dumps(models))
    (agent / 'settings.json').write_text('{"retry":{"enabled":false}}\n')
    shadow = stage / 'state'; shadow.mkdir(mode=0o700)
    if closed_outputs:
        (shadow / task['id']).mkdir(mode=0o700)
        # RO control roots also protect ABSENT completion/cleanup markers. Only
        # narrowly named output/session children are writable; never the parent.
        for name in ('sessions', 'worker-output'):
            (attempt_directory / name).mkdir(mode=0o700)
    bubble = [settings['bwrap'], '--unshare-all', '--share-net', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/nix/store', '/nix/store',
              '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv', '--bind', str(home), '/home/sandbox',
              '--ro-bind' if closed_outputs else '--bind', str(shadow), runtime['state'], '--ro-bind' if closed_outputs else '--bind', str(directory), str(directory)]
    if revision:
        bubble += ['--ro-bind', str(attempt_directory), str(attempt_directory)]
    if closed_outputs:
        for name in ('sessions', 'worker-output'):
            path = attempt_directory / name
            bubble += ['--bind', str(path), str(path)]
        output = directory / 'build-output'
        if not output.exists(): output.mkdir(mode=0o700)
        private_directory(output)
        bubble += ['--bind', str(output), str(output)]
    if revision:
        # A private shadow exposes ONLY the exact validated claim/fence files,
        # never the host's global backend/locks or another task's state.
        locks = shadow / '.locks'; locks.mkdir(mode=0o700)
        for path in evidence_files:
            placeholder = shadow / pathlib.Path(path).relative_to(pathlib.Path(runtime['state']))
            placeholder.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            placeholder.write_bytes(b'')
        bubble += ['--ro-bind', str(locks), str(pathlib.Path(runtime['state']) / '.locks')]
        for path in evidence_files: bubble += ['--ro-bind', path, path]
    if broker:
        # Mount ONLY the socket inode into namespace-private parents. Never bind
        # /run/user, its private parent, other sockets, journals or host locks.
        socket = broker['socket']['path']
        bubble += ['--dir', str(pathlib.Path(socket).parent), '--ro-bind', socket, socket]
    bubble += ['--ro-bind', str(stage), str(stage), '--bind' if task['environment'] in ('implementation', 'implementation-checked') else '--ro-bind',
               str(worktree), str(worktree), '--ro-bind', str(pointer), str(worktree / '.git'), '--ro-bind', str(runtime_path), str(runtime_path)]
    for name in (*CONTROLS, *OPTIONAL_CONTROLS):
        path = directory / name
        if path.exists():
            read_bytes(path, True)
            bubble += ['--ro-bind', str(path), str(path)]
    if revision:
        for name in (*REVISION_CONTROLS, *OPTIONAL_CONTROLS):
            path = attempt_directory / name
            if path.exists():
                read_bytes(path, True)
                bubble += ['--ro-bind', str(path), str(path)]
    for path in ('/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'):
        if pathlib.Path(path).exists():
            bubble += ['--ro-bind', str(pathlib.Path(path).resolve()), path]
    env = {'HOME': '/home/sandbox', 'PATH': task['execution']['path'], 'LANG': 'C.UTF-8', 'TMPDIR': '/tmp',
           'XDG_CACHE_HOME': '/home/sandbox/.cache', 'XDG_CONFIG_HOME': '/home/sandbox/.config', 'XDG_DATA_HOME': '/home/sandbox/.local/share',
           'PI_CODING_AGENT_DIR': '/home/sandbox/.pi/agent', 'PI_OFFLINE': '1', 'PI_TELEMETRY': '0', 'PI_SKIP_VERSION_CHECK': '1',
           'PI_DELEGATE_RUNTIME': str(runtime_path), 'PI_DELEGATE_TASK': task['id'], 'NODE_EXTRA_CA_CERTS': settings['caFile'],
           'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_SYSTEM': '/dev/null', 'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0'}
    if revision: env['PI_DELEGATE_ATTEMPT'] = attempt_directory.name
    if broker:
        env['PI_DELEGATE_CHECK_SOCKET'] = broker['socket']['path']
        # Approved agent files are inert RO data, never automatically loaded.
        agents = worktree / '.agents'
        if agents.exists() or agents.is_symlink():
            private_directory(agents)
            bubble += ['--ro-bind', str(agents), str(agents)]
        require(context(argv) == original, 'Checked worker context changed during namespace preparation')
    for key, value in env.items():
        bubble += ['--setenv', key, value]
    capability_fd = None
    try:
        invocation = [command, *args]
        if broker:
            capability_fd = os.memfd_create('pi-check-capability', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
            require(os.write(capability_fd, os.environ['PI_DELEGATE_CHECK_CAPABILITY'].encode()) == 64, 'Incomplete capability transfer')
            fcntl.fcntl(capability_fd, fcntl.F_ADD_SEALS, fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
            os.lseek(capability_fd, 0, os.SEEK_SET)
            bubble += ['--perms', '0400', '--ro-bind-data', str(capability_fd), CAPABILITY_FILE]
            invocation = [str(store(str(pathlib.Path(sys.executable).resolve(strict=True)))), '-I', '-S', str(store(__file__)), '--checked-worker-bootstrap', command, *args]
        result = subprocess.run([*bubble, '--chdir', str(worktree), *invocation], close_fds=True,
                                pass_fds=() if capability_fd is None else (capability_fd,),
                                env={'PATH': str(pathlib.Path(settings['bwrap']).parent), 'LANG': 'C.UTF-8'})
        return result.returncode if result.returncode >= 0 else 128 - result.returncode
    finally:
        if capability_fd is not None: os.close(capability_fd)


if __name__ == '__main__':
    try:
        raise SystemExit(worker_bootstrap(sys.argv[2:]) if sys.argv[1:2] == ['--checked-worker-bootstrap'] else main(sys.argv[1:]))
    except Exception:
        print('Remote source-review sandbox refused/incomplete; retain evidence, no retry or fallback.', file=sys.stderr)
        raise SystemExit(77)
