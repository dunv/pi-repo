"""Dedicated INITIAL Pi/no-auth v2 operator. No checks/revisions/auth.
Writable implementation requires a separately sealed remoteExecutionProtocol=2
runtime and nixos-remote-no-check-v2 policy; old source-review approvals stay RO.
Host run.mjs retains task lock, exact admission/source and current scope guards.
This launcher preserves that scope and supplies a private filesystem/Git/HOME.
"""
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
        require(len(data) == s.st_size and (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns) ==
                (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns), 'Control input changed')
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


def context(argv):
    require(len(argv) >= 7 and argv[:2] == ['2', 'worker'] and argv[5] == '-', 'Only worker purpose is approved')
    _, _, runtime_path, task_id, attempt, _, command, *args = argv
    require(attempt == '-' or UUID.fullmatch(attempt), 'Exact worker attempt required')
    require(UUID.fullmatch(task_id), 'Invalid task ID')
    runtime_path = store(runtime_path)
    runtime = document(runtime_path)
    require(runtime.get('remoteExecutionProtocol') in (None, 2, 3), 'Unsupported remote execution version')
    revisions = runtime.get('remoteExecutionProtocol') == 3
    require(attempt == '-' or revisions, 'FIRST revision purpose is not approved')
    if revisions:
        require(runtime.get('revisionProtocol') == 1 and runtime.get('remoteRevisionPreparationProtocol') == 1
                and runtime.get('remoteRevisionAdmissionProtocol') == 1, 'FIRST lifecycle opt-in required')
    writable = runtime.get('remoteExecutionProtocol') in (2, 3)
    purposes = ['source-review', 'implementation'] if writable else ['source-review']
    require(runtime.get('environmentProtocol') == 2 and runtime.get('environmentPurposes') == purposes and runtime.get('profiles') == {}
            and set(runtime['environments']) == set(purposes), 'Explicit no-check runtime purposes required')
    require(runtime.get('remotePreparationProtocol') == 1 and runtime.get('remoteAdmissionProtocol') == 1 and runtime.get('containmentProtocol') == 1
            and runtime.get('disposableProtocol') == 1 and runtime.get('workerSlice') == 'pi-delegates.slice', 'Remote lifecycle/slice contract required')
    state = private_directory(runtime['state'])
    sources = private_directory(runtime['remoteSourceRoot'])
    require(state != sources and not state.is_relative_to(sources) and not sources.is_relative_to(state), 'Source/state roots must be disjoint')
    directory = private_directory(state / task_id)
    task = document(directory / 'task.json', True)
    require(task['version'] == 2 and task['id'] == task_id and task['directory'] == str(directory) and task['branch'] == 'delegate/' + task_id
            and task.get('backend') == 'pi' and task.get('environment') in purposes and task.get('checks') == []
            and task.get('remotePreparation') == 1 and task.get('remoteAdmission') == 1 and 'attempt' not in task and 'profile' not in task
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
            and entry['capabilities'] == {'source': 'writable-worktree' if environment == 'implementation' else 'read-only', 'checks': False} and entry['verificationProfiles'] == []
            and entry['checkLauncher'] is None and entry['routes']['claude'] == [] and task['model'] in entry['routes']['pi'], 'Frozen source-review environment changed')
    seal = entry['policy']; raw = read_bytes(seal['path'])
    require(hashlib.sha256(raw).hexdigest() == seal['sha256'], 'Policy seal mismatch')
    policy = json.loads(raw)
    require(set(policy) == {'version', 'operator', 'settings'} and policy['version'] == 1 and policy['operator'] == ('nixos-remote-first-revision-v3' if revisions else 'nixos-remote-no-check-v2' if writable else 'nixos-remote-source-review-v1'), 'Unsupported remote operator')
    settings = policy['settings']
    require(set(settings) == {'entrypoint', 'bwrap', 'node', 'git', 'pi', 'sourceRoot', 'localPiModels', 'caFile'}, 'Invalid operator settings')
    for path in settings.values():
        store(path)
    require(entry['launcher'] == settings['entrypoint'] and all(runtime[key] == settings[key] for key in ('node', 'git', 'pi'))
            and command == runtime['pi'], 'Runtime/worker executable drift')
    attempt_directory = directory if attempt == '-' else private_directory(directory / 'revisions' / attempt)
    plan, evidence_files = task, []
    if attempt != '-':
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
        require(isinstance(evidence_files, list) and len(evidence_files) == 8 and len(set(evidence_files)) == 8, 'Exact FIRST evidence required')
        pattern = re.compile(r'(?:prepare-' + task_id + r'\.json|revisions-' + task_id + '/' + attempt + r'\.json|revision-admission-' + attempt
                             + r'\.json|revision-attempt-' + attempt + r'|nonce-' + UUID.pattern + ')')
        for path in evidence_files:
            path = canonical(path)
            require(pattern.fullmatch(str(path.relative_to(state / '.locks'))), 'Foreign worker evidence')
            read_bytes(path, True)
        for name in REVISION_CONTROLS:
            read_bytes(attempt_directory / name, True)
    else:
        require(not (directory / 'revisions').exists(), 'Revision state blocks INITIAL launch')
    launch = document(attempt_directory / 'worker-launch.json', True)
    require(launch == {'task': task_id, 'attempt': attempt, 'backend': 'pi', 'model': plan['model'], 'thinking': plan['thinking'], 'command': command, 'args': args}, 'Frozen worker argv changed')
    require(not any((directory / name).exists() for name in ('remote-cleanup.json', 'remote-cleanup-closing.json', 'remote-revision-cleanup.json', 'remote-revision-cleanup-closing.json')), 'Cleanup state blocks launch')
    for name in CONTROLS:
        read_bytes(directory / name, True)
    return runtime_path, runtime, task, directory, worktree, settings, command, args, attempt_directory, plan, evidence_files


def main(argv):
    os.umask(0o077)
    runtime_path, runtime, task, directory, worktree, settings, command, args, attempt_directory, plan, evidence_files = context(argv)
    revision = attempt_directory != directory
    closed_outputs = runtime.get('remoteExecutionProtocol') == 3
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
    bubble += ['--ro-bind', str(stage), str(stage), '--bind' if task['environment'] == 'implementation' else '--ro-bind',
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
    for key, value in env.items():
        bubble += ['--setenv', key, value]
    result = subprocess.run([*bubble, '--chdir', str(worktree), command, *args], close_fds=True, env={'PATH': str(pathlib.Path(settings['bwrap']).parent), 'LANG': 'C.UTF-8'})
    return result.returncode if result.returncode >= 0 else 128 - result.returncode


if __name__ == '__main__':
    try:
        raise SystemExit(main(sys.argv[1:]))
    except Exception:
        print('Remote source-review sandbox refused/incomplete; retain evidence, no retry or fallback.', file=sys.stderr)
        raise SystemExit(77)
