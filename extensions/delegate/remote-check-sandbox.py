"""Offline Bazel operator, entered only from the trusted dedicated check scope.
The immutable Node context helper validates admission/journal/source and consumes
startup before any untrusted command. No model credentials, setup, network or retry.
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
HEX64 = re.compile(r'[a-f0-9]{64}')
TARGET = re.compile(r'[a-zA-Z0-9_/.:+@=][a-zA-Z0-9_/.:+@=-]{0,1023}')
CHECK_LIBRARIES = '/run/current-system/sw/share/nix-ld/lib'
CREDENTIAL_NAMES = re.compile(r'TOKEN|PASSWORD|SECRET|AUTH|COOKIE|API_KEY', re.I)
STRIPPED_VARS = {'HOME', 'USER', 'LOGNAME', 'TMP', 'TMPDIR', 'TEMP', 'SHELL', 'TERM',
                 'NIX_REMOTE', 'NIX_DAEMON_SOCKET_PATH', 'NIX_CONF_DIR', 'NIX_BUILD_TOP', 'NIX_BUILD_CORES',
                 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR',
                 'LD_PRELOAD', 'DYLD_LIBRARY_PATH'}
ALLOWED_MOUNT_DESTINATIONS = {'/bin/sh', '/bin/bash', '/usr/bin/env', '/lib64/ld-linux-x86-64.so.2', CHECK_LIBRARIES}
CONTEXT_KEYS = {'version', 'kind', 'binding', 'claimFingerprint', 'runtime', 'policy', 'taskDirectory',
                'attemptDirectory', 'worktree', 'output', 'base', 'branch', 'profile', 'prepared', 'repository', 'sourcePolicy', 'check'}
SETTINGS_KEYS = {'entrypoint', 'bwrap', 'node', 'git', 'pi', 'sourceRoot', 'localPiModels', 'caFile',
                 'checkEntrypoint', 'checkLoader', 'checkMounts'}
INERT_AGENT_FILES = ['.agents/skills/gitea-ci/SKILL.md', '.agents/skills/mailhub-analysis/SKILL.md',
                     '.agents/skills/mailhub-analysis/contract.json']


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
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and stat.S_IMODE(s.st_mode) == 0o700,
            'Private user-owned directory required')
    return p


def store(path):
    p = pathlib.Path(path)
    require(p.is_absolute() and str(p).startswith('/nix/store/') and str(p.resolve(strict=True)).startswith('/nix/store/'),
            'Immutable store input required')
    return p


def stamp(s):
    return s.st_dev, s.st_ino, s.st_uid, s.st_mode, s.st_nlink, s.st_size, s.st_mtime_ns, s.st_ctime_ns


def safe_file(s, path, limit, private=False):
    require(stat.S_ISREG(s.st_mode) and s.st_size <= limit, 'Invalid/oversized input')
    require(not s.st_mode & (0o077 if private else 0o022), 'Unsafe input mode')
    require(s.st_uid == os.getuid() if private else s.st_uid in (0, os.getuid()) or str(path).startswith('/nix/store/'), 'Foreign input')
    require(not private or s.st_nlink == 1, 'Shared private input')


def read_bytes(path, private=False, limit=1024 * 1024):
    p = canonical(path)
    fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(fd); safe_file(before, p, limit, private)
        data = os.read(fd, before.st_size + 1)
        require(len(data) == before.st_size and stamp(before) == stamp(os.fstat(fd)) == stamp(p.lstat())
                and p.resolve(strict=True) == p, 'Input changed during read')
        return data
    finally:
        os.close(fd)


def descriptor(value):
    require(isinstance(value, dict) and set(value) == {'path', 'sha256'} and isinstance(value['path'], str)
            and pathlib.PurePosixPath(value['path']).is_absolute() and os.path.normpath(value['path']) == value['path']
            and not re.search(r'[\x00-\x1f\x7f]', value['path']) and isinstance(value['sha256'], str)
            and HEX64.fullmatch(value['sha256']), 'Invalid seal descriptor')
    return value


def sealed_document(value):
    value = descriptor(value); data = read_bytes(value['path'])
    require(hashlib.sha256(data).hexdigest() == value['sha256'], 'Seal mismatch')
    return json.loads(data)


def verify_seal(path, expected_sha256, limit=256 * 1024 * 1024, executable=False):
    require(isinstance(expected_sha256, str) and HEX64.fullmatch(expected_sha256), 'Invalid digest')
    p = canonical(path); fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(fd); safe_file(before, p, limit)
        require(not executable or before.st_mode & 0o111, 'Prepared executable is not executable')
        h = hashlib.sha256(); total = 0
        while True:
            data = os.read(fd, 1024 * 1024)
            if not data: break
            total += len(data); require(total <= limit, 'Input grew during hashing'); h.update(data)
        require(total == before.st_size and stamp(before) == stamp(os.fstat(fd)) == stamp(p.lstat()), 'Sealed input changed')
        require(h.hexdigest() == expected_sha256, 'Seal verification failed')
    finally:
        os.close(fd)


def host_shape(value):
    require(isinstance(value, dict) and set(value) == {'version', 'id', 'machineIdSha256'} and type(value['version']) is int
            and value['version'] == 1 and isinstance(value['id'], str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', value['id'])
            and isinstance(value['machineIdSha256'], str) and HEX64.fullmatch(value['machineIdSha256']), 'Invalid host identity')


def source_policy(value):
    require(isinstance(value, dict) and set(value) == {'version', 'inertAgentFiles'} and type(value['version']) is int
            and value['version'] == 1 and isinstance(value['inertAgentFiles'], list)
            and all(isinstance(p, str) and p in INERT_AGENT_FILES for p in value['inertAgentFiles'])
            and value['inertAgentFiles'] == sorted(set(value['inertAgentFiles'])), 'Invalid inert source policy')


def check_shape(value):
    require(isinstance(value, dict) and set(value) == {'kind', 'targets'} and value['kind'] in ('test', 'build')
            and isinstance(value['targets'], list) and 0 < len(value['targets']) <= 32
            and all(isinstance(target, str) and TARGET.fullmatch(target) for target in value['targets'])
            and len(set(value['targets'])) == len(value['targets']), 'Invalid check plan')


def git(settings, args, **kwargs):
    env = {'PATH': str(pathlib.Path(settings['git']).parent), 'HOME': '/nonexistent', 'LANG': 'C.UTF-8',
           'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_SYSTEM': '/dev/null', 'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0'}
    return subprocess.run([settings['git'], '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', *args],
                          env=env, check=True, **kwargs)


def private_check_git(settings, worktree, base, branch, stage):
    """Only selected base/current objects, raw attributes, no original config/history."""
    head = git(settings, ['-C', str(worktree), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    require(OID.fullmatch(head) and OID.fullmatch(base), 'Invalid HEAD or base')
    selected = sorted({head, base})
    require(git(settings, ['-C', str(worktree), 'rev-parse', '--show-object-format'], capture_output=True, text=True).stdout.strip() == 'sha1', 'Unsupported object format')
    objects = git(settings, ['-C', str(worktree), 'rev-list', '--objects', '--no-object-names', '--no-walk', *selected], capture_output=True, text=True).stdout.splitlines()
    require(0 < len(objects) <= 30000 and all(OID.fullmatch(oid) for oid in objects), 'Oversized/invalid selected object set')
    view = stage / 'check-git'; git(settings, ['init', '--quiet', '--bare', '--template=', str(view)])
    pack = stage / 'selected.pack'
    with pack.open('wb') as out:
        git(settings, ['-C', str(worktree), 'pack-objects', '--stdout', '--no-reuse-delta', '--no-reuse-object', '--window=0'],
            input='\n'.join(sorted(set(objects))) + '\n', text=True, stdout=out)
    with pack.open('rb') as inp:
        git(settings, ['--git-dir=' + str(view), 'index-pack', '--stdin'], stdin=inp, stdout=subprocess.DEVNULL)
    pack.unlink()
    git(settings, ['--git-dir=' + str(view), 'symbolic-ref', 'HEAD', 'refs/heads/' + branch])
    git(settings, ['--git-dir=' + str(view), 'update-ref', 'refs/heads/' + branch, head])
    (view / 'shallow').write_text('\n'.join(selected) + '\n')
    for key, value in [('core.bare', 'false'), ('core.worktree', '/workspace'), ('core.hooksPath', '/dev/null'), ('core.filemode', 'true')]:
        git(settings, ['--git-dir=' + str(view), 'config', key, value])
    (view / 'info').mkdir(mode=0o700, exist_ok=True)
    (view / 'info' / 'attributes').write_text('* -text -filter -ident -working-tree-encoding\n')
    git(settings, ['--git-dir=' + str(view), '--work-tree=' + str(worktree), 'read-tree', head])
    pointer = stage / 'git-pointer'; pointer.write_text('gitdir: /check-git\n')
    return view, pointer


def vendor_entries(vendor_path):
    """No-follow directory walk. Directory metadata is part of the v1 digest."""
    root = canonical(vendor_path)
    if not str(root).startswith('/nix/store/'): private_directory(root)
    entries = []
    def walk(fd, prefix):
        before = os.fstat(fd)
        for name in sorted(os.listdir(fd)):
            if not prefix and name == 'bazel-external': continue
            relative = name if not prefix else prefix + '/' + name
            s = os.stat(name, dir_fd=fd, follow_symlinks=False)
            require(stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode) or stat.S_ISLNK(s.st_mode), 'Unsupported dependency entry')
            require(s.st_uid in (0, os.getuid()) or str(root).startswith('/nix/store/'), 'Foreign dependency entry')
            require(stat.S_ISLNK(s.st_mode) or not s.st_mode & 0o022, 'Writable dependency entry')
            if stat.S_ISLNK(s.st_mode):
                target = os.readlink(name, dir_fd=fd)
                require(stamp(s) == stamp(os.stat(name, dir_fd=fd, follow_symlinks=False)), 'Dependency link changed')
                entries.append((relative, s, target))
            elif stat.S_ISDIR(s.st_mode):
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    require(stamp(s) == stamp(os.fstat(child)), 'Dependency directory changed')
                    entries.append((relative, s, None)); walk(child, relative)
                finally: os.close(child)
            else:
                entries.append((relative, s, None))
        require(stamp(before) == stamp(os.fstat(fd)), 'Dependency tree changed during enumeration')
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try: walk(fd, '')
    finally: os.close(fd)
    # The published prototype sorts pathlib paths (component-wise), not raw
    # strings: a/child sorts before a-sibling. Preserve that exact digest.
    return sorted(entries, key=lambda entry: pathlib.PurePosixPath(entry[0]))


def vendor_digest(vendor_path):
    root = canonical(vendor_path); h = hashlib.sha256()
    for relative, s, target in vendor_entries(root):
        h.update(json.dumps([relative, s.st_mode, s.st_size]).encode())
        path = root / relative
        if stat.S_ISLNK(s.st_mode): h.update(target.encode())
        elif stat.S_ISREG(s.st_mode):
            require(path.resolve(strict=True) == path, 'Dependency file follows a symlink')
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            try:
                require(stamp(s) == stamp(os.fstat(fd)), 'Dependency file changed')
                while True:
                    data = os.read(fd, 1024 * 1024)
                    if not data: break
                    h.update(data)
                require(stamp(s) == stamp(os.fstat(fd)) == stamp(path.lstat()), 'Dependency file changed during hashing')
            finally: os.close(fd)
        else: require(stamp(s) == stamp(path.lstat()), 'Dependency directory changed during hashing')
    return h.hexdigest()


def validate_vendor_links(vendor_path):
    entries = {path: (s, target) for path, s, target in vendor_entries(vendor_path)}
    for relative, (s, target) in entries.items():
        if not stat.S_ISLNK(s.st_mode): continue
        require(target and len(os.fsencode(target)) <= 4096 and not re.search(r'[\\\x00-\x1f\x7f]', target), 'Invalid dependency link')
        pending = relative.split('/'); stack = []; hops = 0
        while pending:
            part = pending.pop(0)
            if part in ('', '.'): continue
            if part == '..':
                require(stack, 'Dependency link escapes vendor'); stack.pop(); continue
            stack.append(part); current = '/'.join(stack)
            require(current in entries, 'Dangling dependency link')
            mode, link = entries[current]
            if stat.S_ISLNK(mode.st_mode):
                hops += 1; require(hops <= 40, 'Dependency link cycle')
                stack.pop()
                if os.path.isabs(link):
                    require(link.startswith('/nix/store/') and os.path.normpath(link) == link, 'Dependency link leaves immutable inputs')
                    store(str(pathlib.Path(link).joinpath(*pending))); pending = []; stack = ['immutable-store-target']
                else:
                    require(not re.search(r'[\\\x00-\x1f\x7f]', link), 'Invalid nested dependency link')
                    pending = link.split('/') + pending
            else: require(not pending or stat.S_ISDIR(mode.st_mode), 'Dependency link traverses a file')
        require(stack, 'Dependency link aliases writable vendor root')


def load_prepared_environment(value):
    data = sealed_document(value)
    require(isinstance(data, dict) and isinstance(data.get('variables'), dict), 'Invalid prepared environment')
    exported = {}
    for name, entry in data['variables'].items():
        if not isinstance(entry, dict) or entry.get('type') != 'exported': continue
        require(isinstance(name, str) and re.fullmatch(r'[a-zA-Z_][a-zA-Z0-9_]*', name)
                and isinstance(entry.get('value'), str) and '\x00' not in entry['value'], 'Invalid exported variable')
        require(not CREDENTIAL_NAMES.search(name), 'Credential-like environment refused')
        if name not in STRIPPED_VARS: exported[name] = entry['value']
    require(exported.get('PATH') and all(p.startswith('/nix/store/') and os.path.normpath(p) == p
            for p in exported['PATH'].split(':')), 'Prepared PATH must contain only immutable tools')
    return exported


def validate_context(ctx, runtime_path, task, attempt, index, nonce, fingerprint, runtime):
    require(isinstance(ctx, dict) and set(ctx) == CONTEXT_KEYS and type(ctx['version']) is int
            and ctx['version'] == 1 and ctx['kind'] == 'remote-check-context', 'Invalid check context')
    b = ctx['binding']; require(isinstance(b, dict) and set(b) == {'version', 'task', 'attempt', 'index', 'nonce', 'executionHost'}, 'Invalid binding')
    require(type(b['version']) is int and b['version'] == 1 and b['task'] == task and b['attempt'] == (None if attempt == '-' else attempt)
            and type(b['index']) is int and b['index'] == index and b['nonce'] == nonce, 'Check identity mismatch')
    host_shape(b['executionHost'])
    machine = pathlib.Path('/etc/machine-id').read_bytes().strip()
    require(re.fullmatch(rb'[a-f0-9]{32}', machine) and machine != b'0' * 32, 'Machine identity unavailable')
    require(b['executionHost']['id'] == runtime['executionHostId']
            and b['executionHost']['machineIdSha256'] == hashlib.sha256(machine).hexdigest(), 'Execution host mismatch')
    require(ctx['claimFingerprint'] == fingerprint, 'Claim fingerprint mismatch')
    rt = descriptor(ctx['runtime']); require(rt['path'] == runtime_path and hashlib.sha256(read_bytes(runtime_path)).hexdigest() == rt['sha256'], 'Runtime seal mismatch')
    require(descriptor(ctx['policy']) == runtime['environments']['implementation-checked']['policy'], 'Policy seal mismatch')
    taskdir = str(pathlib.Path(runtime['state']) / task)
    require(ctx['taskDirectory'] == taskdir and ctx['attemptDirectory'] == (taskdir if attempt == '-' else taskdir + '/revisions/' + attempt)
            and ctx['output'] == taskdir + '/build-output' and ctx['branch'] == 'delegate/' + task, 'Check path mismatch')
    worktree = pathlib.Path(ctx['worktree'])
    require(worktree.parent == pathlib.Path(runtime['remoteSourceRoot'] + '/' + task + '.worktrees') and worktree.name.endswith(task), 'Worktree mismatch')
    require(isinstance(ctx['base'], str) and OID.fullmatch(ctx['base']) and isinstance(ctx['profile'], str)
            and re.fullmatch(r'[a-zA-Z0-9_-]{1,64}', ctx['profile']), 'Invalid source/profile')
    entry = runtime['environments']['implementation-checked']
    require(entry['capabilities'] == {'source': 'writable-worktree', 'checks': True} and entry['capabilities']['checks'] is True
            and ctx['profile'] in entry['verificationProfiles'] and entry['checkLauncher'] is not None, 'Unchecked environment')
    require(descriptor(ctx['prepared']) == runtime['profiles'][ctx['profile']]['prepared'], 'Unapproved template selection')
    require(isinstance(ctx['repository'], dict) and set(ctx['repository']) == {'id', 'controllerPath'}
            and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', ctx['repository']['id'])
            and isinstance(ctx['repository']['controllerPath'], str) and ctx['repository']['controllerPath'] != '/'
            and pathlib.PurePosixPath(ctx['repository']['controllerPath']).is_absolute()
            and os.path.normpath(ctx['repository']['controllerPath']) == ctx['repository']['controllerPath']
            and not re.search(r'[\x00-\x1f\x7f]', ctx['repository']['controllerPath']), 'Invalid source provenance')
    source_policy(ctx['sourcePolicy']); check_shape(ctx['check'])
    return ctx


def validate_template(template, context):
    require(isinstance(template, dict) and set(template) == {'version', 'kind', 'repository', 'executionHost', 'policySha256', 'sourceInputs', 'checks', 'sourcePolicy', 'operator'}
            and type(template['version']) is int and template['version'] == 2 and template['kind'] == 'remote-prepared-check-template', 'Only remote v2 templates accepted')
    host_shape(template['executionHost']); source_policy(template['sourcePolicy'])
    require(template['executionHost'] == context['binding']['executionHost'] and template['policySha256'] == context['policy']['sha256']
            and template['repository'] == context['repository'] and template['sourcePolicy'] == context['sourcePolicy'], 'Remote approval mismatch')
    require(isinstance(template['checks'], list) and 0 < len(template['checks']) <= 8, 'Invalid approved checks')
    for check in template['checks']: check_shape(check)
    require(context['check'] in template['checks'], 'Unapproved check')
    op = template['operator']; require(isinstance(op, dict) and set(op) == {'type', 'environment', 'vendor', 'executable'} and op['type'] == 'bazel-vendor-v1', 'Unsupported prepared operator')
    for name in ('environment', 'vendor', 'executable'): descriptor(op[name])
    require(len({op[name]['path'] for name in ('environment', 'vendor', 'executable')}) == 3, 'Aliased prepared payloads')
    inputs = template['sourceInputs']; require(isinstance(inputs, list) and 0 < len(inputs) <= 512, 'Protected inputs required')
    seen = set(); root = canonical(context['worktree'])
    for value in inputs:
        require(isinstance(value, dict) and set(value) == {'path', 'sha256'}, 'Invalid protected input')
        path = value['path']
        require(isinstance(path, str) and 0 < len(path) <= 4096 and not os.path.isabs(path) and os.path.normpath(path) == path
                and not re.search(r'[\\\x00-\x1f\x7f]', path) and not any(p.lower() in ('', '.', '..', '.git', '.pi', '.agents', '.claude', '.gitmodules') for p in path.split('/'))
                and path not in seen and isinstance(value['sha256'], str) and HEX64.fullmatch(value['sha256']), 'Invalid protected input path/digest')
        seen.add(path); data = read_bytes(root / path, private=True, limit=64 * 1024 * 1024)
        require(hashlib.sha256(data).hexdigest() == value['sha256'], 'Protected input changed')
    return template


def main(argv):
    os.umask(0o077)
    require(len(argv) == 6, 'Exact runtime/task/attempt/index/nonce/fingerprint required')
    runtime_path, task, attempt, index_text, nonce, fingerprint = argv
    require(UUID.fullmatch(task) and (attempt == '-' or UUID.fullmatch(attempt)) and index_text in [str(i) for i in range(8)]
            and UUID.fullmatch(nonce) and len({task, nonce, *([] if attempt == '-' else [attempt])}) == (2 if attempt == '-' else 3)
            and HEX64.fullmatch(fingerprint), 'Invalid check identity')
    runtime_path = str(canonical(store(runtime_path))); runtime = json.loads(read_bytes(runtime_path))
    require(type(runtime.get('remoteExecutionProtocol')) is int and runtime['remoteExecutionProtocol'] == 4
            and type(runtime.get('remoteCheckProtocol')) is int and runtime['remoteCheckProtocol'] == 1
            and runtime.get('environmentProtocol') == 2 and runtime.get('workerSlice') == 'pi-delegates.slice'
            and isinstance(runtime.get('executionHostId'), str), 'Explicit remote checked runtime required')
    entry = runtime['environments']['implementation-checked']; policy_seal = descriptor(entry['policy']); policy = sealed_document(policy_seal)
    require(set(policy) == {'version', 'operator', 'settings'} and type(policy['version']) is int and policy['version'] == 1 and policy['operator'] == 'nixos-remote-checked-v4', 'Unsupported policy')
    settings = policy['settings']; require(isinstance(settings, dict) and set(settings) == SETTINGS_KEYS, 'Invalid operator settings')
    for name in SETTINGS_KEYS - {'checkMounts'}: store(settings[name])
    require(entry['checkLauncher'] == settings['checkEntrypoint'] and all(runtime[key] == settings[key] for key in ('node', 'git', 'pi')), 'Operator executable drift')
    require(isinstance(settings['checkMounts'], list), 'Mount allowlist required'); destinations = set()
    for mount in settings['checkMounts']:
        require(isinstance(mount, dict) and set(mount) == {'source', 'destination'} and mount['destination'] in ALLOWED_MOUNT_DESTINATIONS
                and mount['destination'] not in destinations, 'Unapproved/duplicate runtime mount')
        store(mount['source']); destinations.add(mount['destination'])
    require(destinations == ALLOWED_MOUNT_DESTINATIONS, 'Complete offline toolchain aliases required')
    helper = store(str(pathlib.Path(settings['sourceRoot']) / 'extensions/delegate/check-context.mjs'))
    result = subprocess.run([settings['node'], str(helper), runtime_path, task, attempt, index_text, nonce, fingerprint],
                            capture_output=True, text=True, close_fds=True,
                            env={'HOME': '/nonexistent', 'PATH': runtime['path'], 'LANG': 'C.UTF-8'})
    require(result.returncode == 0 and len(result.stdout.encode()) <= 128 * 1024, 'Invalid/unavailable trusted check context')
    context = validate_context(json.loads(result.stdout), runtime_path, task, attempt, int(index_text), nonce, fingerprint, runtime)
    worktree = private_directory(context['worktree']); private_directory(context['taskDirectory']); private_directory(context['attemptDirectory'])
    require(pathlib.Path.cwd() == worktree, 'Check cwd drift'); output = private_directory(context['output'])
    template = validate_template(sealed_document(context['prepared']), context); payload = template['operator']
    prepared_env = load_prepared_environment(payload['environment'])
    verify_seal(payload['executable']['path'], payload['executable']['sha256'], executable=True)
    vendor = canonical(payload['vendor']['path']); validate_vendor_links(vendor)
    before = vendor_digest(vendor); require(before == payload['vendor']['sha256'], 'Prepared dependencies changed')
    sandboxes = pathlib.Path(context['attemptDirectory']) / 'check-sandboxes'
    try: sandboxes.mkdir(mode=0o700)
    except FileExistsError: pass
    private_directory(sandboxes)
    stage = sandboxes / nonce; stage.mkdir(mode=0o700)  # Exclusive; never repair/retry.
    view, pointer = private_check_git(settings, worktree, context['base'], context['branch'], stage)
    vendor_stage = stage / 'vendor'; vendor_stage.mkdir(mode=0o700)
    bubble = [settings['bwrap'], '--unshare-all', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/nix/store', '/nix/store',
              '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--clearenv', '--tmpfs', '/home/check',
              '--ro-bind', str(worktree), '/workspace', '--ro-bind', str(view), '/check-git', '--ro-bind', str(pointer), '/workspace/.git',
              '--bind', str(output), '/output', '--bind', str(vendor_stage), '/deps/vendor']
    for child in vendor.iterdir():
        if child.name == 'bazel-external': continue
        # Never ro-bind a symlink: bwrap would dereference it on the HOST before
        # isolation. Preserve validated link metadata inside the private root.
        if child.is_symlink(): (vendor_stage / child.name).symlink_to(os.readlink(child))
        else: bubble += ['--ro-bind', str(child), '/deps/vendor/' + child.name]
    for mount in settings['checkMounts']: bubble += ['--ro-bind', mount['source'], mount['destination']]
    env = {**prepared_env, 'HOME': '/home/check', 'TMPDIR': '/tmp', 'TMP': '/tmp', 'LANG': 'C.UTF-8', 'CI': 'azure',
           'PYTHONDONTWRITEBYTECODE': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_SYSTEM': '/dev/null',
           'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0', 'NIX_LD': settings['checkLoader'], 'NIX_LD_LIBRARY_PATH': CHECK_LIBRARIES}
    for name, value in env.items(): bubble += ['--setenv', name, value]
    bubble += ['--ro-bind', payload['executable']['path'], '/toolchain/bazel', '--chdir', '/workspace', '/toolchain/bazel',
               '--nosystem_rc', '--nohome_rc', '--batch', '--output_user_root=/output/user', '--output_base=/output/bazel', context['check']['kind'],
               '--vendor_dir=/deps/vendor', '--lockfile_mode=error', '--repository_cache=/output/repository-cache', '--disk_cache=/output/disk-cache',
               '--repository_disable_download', '--remote_cache=', '--remote_executor=', '--symlink_prefix=/output/links/',
               '--test_output=errors', *context['check']['targets']]
    result = subprocess.run(bubble, close_fds=True, env={'PATH': str(pathlib.Path(settings['bwrap']).parent), 'LANG': 'C.UTF-8'})
    require(vendor_digest(vendor) == before, 'Dependency bundle changed during execution')
    verify_seal(payload['executable']['path'], payload['executable']['sha256'], executable=True)
    return result.returncode if result.returncode >= 0 else 128 - result.returncode


if __name__ == '__main__':
    try: raise SystemExit(main(sys.argv[1:]))
    except Exception:
        print('Remote check sandbox refused/incomplete; retain evidence, no retry/fallback.', file=sys.stderr)
        raise SystemExit(77)
