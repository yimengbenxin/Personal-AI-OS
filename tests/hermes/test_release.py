"""The release entry point with real Git, real files and a fake Docker/Compose boundary; no daemon or host writes."""
import argparse
from datetime import timedelta
import fcntl
from contextlib import contextmanager, nullcontext
import io
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import tarfile
from types import SimpleNamespace
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'deploy/cloud'))
import release
import release_build
import release_checks
import release_migrations
import release_model_settings
import release_source
import watchdog_platform
from watchdog_platform import point

IMAGE = {role: 'sha256:' + c * 64 for role, c in zip(('gateway', 'hermes', 'front', 'workshop', 'watchdog'), 'abcde')}


@pytest.mark.parametrize('state', ['existing', 'create', 'failure'])
def test_ensure_builder_reuses_or_creates_and_propagates_creation_failure(monkeypatch, state):
    env = {'HTTP_PROXY': 'http://proxy.invalid:8080', 'HTTPS_PROXY': 'http://tls-proxy.invalid:8080',
           'NO_PROXY': 'fixture.invalid'}
    calls = []
    failure = subprocess.CalledProcessError(1, ['docker', 'buildx', 'create'])
    def run(command, **kwargs):
        calls.append(command)
        if command[2] == 'inspect':
            return SimpleNamespace(returncode=0 if state == 'existing' else 1)
        if state == 'failure' and kwargs.get('check'):
            raise failure
        return SimpleNamespace(returncode=state == 'failure')
    monkeypatch.setattr(release_build.subprocess, 'run', run)
    if state == 'failure':
        with pytest.raises(subprocess.CalledProcessError) as caught:
            release_build.ensure_builder('fixture-builder', env)
        assert caught.value is failure
    else:
        release_build.ensure_builder('fixture-builder', env)
    assert calls[0] == ['docker', 'buildx', 'inspect', 'fixture-builder']
    assert len(calls) == (1 if state == 'existing' else 2)
    if state != 'existing':
        assert calls[1][:3] == ['docker', 'buildx', 'create']
        assert calls[1][calls[1].index('--name') + 1] == 'fixture-builder'
        assert all('env.' + key + '=' + value in calls[1] for key, value in env.items())


def test_start_surfaces_migration_failure_with_non_json_output(tmp_path, monkeypatch):
    build = tmp_path / 'deploy/cloud/.build'
    build.mkdir(parents=True)
    (build / 'production.json').write_text('{}')
    monkeypatch.setattr(release.release_data_reset, 'guard_start', lambda host: None)
    failure = subprocess.CalledProcessError(1, ['migrate'], output=b'configuration error')
    def run(command, **kwargs):
        if command[0] == 'run':
            raise failure
    with pytest.raises(subprocess.CalledProcessError) as caught:
        release.start(SimpleNamespace(suffix=''), tmp_path, run, {}, migrate=True)
    assert caught.value is failure


def test_release_import_does_not_shadow_native_cron(tmp_path):
    package = tmp_path / 'cron'
    package.mkdir()
    (package / '__init__.py').write_text('')
    (package / 'jobs.py').write_text('fixture = True\n')
    code = ('import sys; sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2]); '
            'import release; from cron import jobs; assert jobs.fixture')
    result = subprocess.run([sys.executable, '-B', '-c', code, str(tmp_path), str(ROOT / 'deploy/cloud')],
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


@pytest.fixture
def prune_stack(tmp_path, monkeypatch):
    systemd, settings = tmp_path / 'etc/systemd/system', tmp_path / 'etc/paios'
    host = release.Host({'root': str(tmp_path), 'stage': 'production', 'native_root': str(tmp_path / 'native'),
                         'reference_roots': [str(systemd), str(settings)]})
    host.state = tmp_path / 'state'
    host.state.mkdir()
    native = Path(host.config['native_root'])
    rows, removed, containers = {}, [], []
    for index, name in enumerate(('current', 'previous', 'seed', 'unused'), 1):
        path = host.releases / name
        (path / '.release').mkdir(parents=True)
        image = 'sha256:' + f'{index:064x}'
        (path / '.release/build.json').write_text(json.dumps({'images': {'hermes': {'id': image}}}))
        (native / name).mkdir(parents=True)
        build = path / 'deploy/cloud/.build'
        build.mkdir(parents=True)
        (build / 'hermes').symlink_to(native / name)
        rows[name] = (path, image)
    for name in ('current', 'previous'):
        point(host.root, name, rows[name][0])
    def docker(command, **options):
        if command in (['docker', 'ps', '-aq'], ['docker', 'ps', '-q']):
            return SimpleNamespace(stdout=''.join(c['Id'] + '\n' for c in containers
                                                  if command[-1] == '-aq' or c['State']['Running']))
        if command[:2] == ['docker', 'inspect']:
            return SimpleNamespace(stdout=json.dumps([c for c in containers if c['Id'] in command[2:]]))
        assert command[:3] == ['docker', 'image', 'rm']
        removed.append(command[-1])
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(release.subprocess, 'run', docker)
    host.fixture = SimpleNamespace(containers=containers, systemd=systemd, settings=settings)
    return host, native, rows, removed


@pytest.mark.parametrize('kind', ['directory', 'symlink', 'url'])
def test_prune_preserves_configured_local_seed_and_its_native_target(prune_stack, capsys, kind):
    host, native, rows, removed = prune_stack
    seed = rows['seed'][0] / 'producer'
    if kind == 'symlink':
        # The configured seed need not be the release's usual .build/hermes symlink.
        target = native / 'configured-input'
        target.mkdir()
        seed.symlink_to(target)
    else:
        seed.mkdir()
    host.config['hermes_source'] = 'https://example.invalid/hermes.git' if kind == 'url' else str(seed)
    release.cmd_prune(host, SimpleNamespace(execute=True))
    result = json.loads(capsys.readouterr().out)
    retained = {'current', 'previous'} | ({'seed'} if kind != 'url' else set())
    assert {p.name for p in host.releases.iterdir()} == retained
    assert set(removed) == {image for name, (_, image) in rows.items() if name not in retained}
    assert set(result['keep']) == {str(rows[name][0].resolve()) for name in retained}
    assert {p.name for p in native.iterdir()} == retained | ({'configured-input'} if kind == 'symlink' else set())
    if kind != 'url':
        assert seed.is_dir(), 'the next native export can still read its configured source'


@pytest.mark.parametrize('execute', [False, True])
def test_prune_plans_from_the_pointer_observed_after_acquiring_the_release_lock(prune_stack, capsys, monkeypatch, execute):
    host, native, rows, removed = prune_stack
    original = host.locked
    @contextmanager
    def locked():
        with original() as lock:
            point(host.root, 'current', rows['seed'][0])
            yield lock
    monkeypatch.setattr(host, 'locked', locked)
    release.cmd_prune(host, SimpleNamespace(execute=execute))
    result = json.loads(capsys.readouterr().out)
    assert set(result['keep']) == {str(rows[name][0].resolve()) for name in ('seed', 'previous')}
    assert {Path(row['release']).name for row in result['remove']} == {'current', 'unused'}
    assert rows['seed'][0].is_dir() and (native / 'seed').is_dir()
    assert set(removed) == ({rows[name][1] for name in ('current', 'unused')} if execute else set())


def front_container(name, build, running, image='sha256:' + 'f' * 64):
    """The production front inspection shape: TLS dir, roaming guard, attestation secret, front.conf."""
    return {'Id': name + '-id', 'Name': '/' + name, 'Image': image, 'State': {'Running': running},
            'Mounts': [{'Type': 'bind', 'Source': '/srv/paios/tls', 'Destination': '/etc/paios-tls'},
                       {'Type': 'bind', 'Source': str(build / 'paios_roaming_guard.js'),
                        'Destination': '/etc/paios-roaming/paios_roaming_guard.js'},
                       {'Type': 'bind', 'Source': '/srv/paios/production-secrets-x/nginx-attestation.conf',
                        'Destination': '/run/secrets/nginx-attestation.conf'},
                       {'Type': 'bind', 'Source': str(build / 'front.conf'), 'Destination': '/etc/nginx/conf.d/default.conf'},
                       {'Type': 'volume', 'Source': '/var/lib/docker/volumes/x/_data', 'Destination': '/data'}]}


@pytest.mark.parametrize('running', [True, False])
def test_prune_keeps_and_reports_a_release_mounted_by_any_container(prune_stack, capsys, running):
    """A front created from an old release (running, or stopped and restartable) pins that release's .build."""
    host, native, rows, removed = prune_stack
    build = rows['unused'][0] / 'deploy/cloud/.build'
    host.fixture.containers.append(front_container('paios-front-1', build, running))
    release.cmd_prune(host, SimpleNamespace(execute=True))
    result = json.loads(capsys.readouterr().out)
    pinned = str(rows['unused'][0].resolve())
    assert rows['unused'][0].is_dir() and pinned in result['keep']
    assert result['kept'][pinned] == ['mount:paios-front-1:/etc/nginx/conf.d/default.conf',
                                      'mount:paios-front-1:/etc/paios-roaming/paios_roaming_guard.js']
    assert rows['unused'][1] not in removed, 'a kept release keeps its images'
    assert {Path(row['release']).name for row in result['remove']} == {'seed'}


def test_prune_keeps_releases_named_by_loaded_systemd_files_and_settings_but_not_backups(prune_stack, capsys):
    host, native, rows, removed = prune_stack
    seed, unused = (str(rows[name][0]) for name in ('seed', 'unused'))
    dropin = host.fixture.systemd / 'paios-staging-snapshot.service.d'
    dropin.mkdir(parents=True)
    (dropin / 'candidate.conf').write_text(f'[Service]\nWorkingDirectory={unused}\nExecStart=\n'
                                           f'ExecStart=/usr/bin/python3 {unused}/deploy/cloud/staging_snapshot.py capture\n')
    (dropin / 'candidate.conf.pre-n10-20261021').write_text(f'WorkingDirectory={seed}\n')
    (host.fixture.systemd / 'paios-other.service.bak').write_text(f'ExecStart={seed}/x\n')
    (host.fixture.systemd / 'paios-prefix.service').write_text(f'ExecStart={unused}x/run {unused}.old\n')
    host.fixture.settings.mkdir(parents=True)
    (host.fixture.settings / 'staging-snapshot-production.json').write_text(json.dumps({'compose': seed + '/deploy/cloud/compose.yaml'}))
    (host.fixture.settings / 'staging-snapshot-production.json.pre-n2').write_text(json.dumps({'compose': unused}))
    release.cmd_prune(host, SimpleNamespace(execute=True))
    result = json.loads(capsys.readouterr().out)
    assert result['kept'][str(rows['unused'][0].resolve())] == [f'file:{dropin}/candidate.conf:2', f'file:{dropin}/candidate.conf:4']
    assert result['kept'][str(rows['seed'][0].resolve())] == [
        f"file:{host.fixture.settings / 'staging-snapshot-production.json'}:1"]
    assert {p.name for p in host.releases.iterdir()} == {'current', 'previous', 'seed', 'unused'}
    assert result['remove'] == [] and removed == []
    # Repointed at the pointer, the units no longer pin anything: prune converges to current + previous.
    (dropin / 'candidate.conf').write_text('[Service]\nWorkingDirectory=/srv/paios/current\n')
    (host.fixture.settings / 'staging-snapshot-production.json').write_text(json.dumps({'compose': str(host.root / 'current')}))
    release.cmd_prune(host, SimpleNamespace(execute=True))
    result = json.loads(capsys.readouterr().out)
    assert {p.name for p in host.releases.iterdir()} == {'current', 'previous'}
    assert result['kept'] == {str(rows['current'][0].resolve()): ['current'], str(rows['previous'][0].resolve()): ['previous']}


def test_drill_build_uses_a_local_from_tag_bound_to_the_pinned_gateway(tmp_path):
    """Run the real Bash entry through its first fault-image build, without a daemon."""
    root, tools, bin_dir = (tmp_path / name for name in ('stack', 'tools', 'bin'))
    for path in (root, tools, bin_dir):
        path.mkdir()
    good = IMAGE['gateway']
    ids = {'candidate': good, 'old': IMAGE['hermes']}
    for name, image_id in ids.items():
        state = root / name / '.release'
        state.mkdir(parents=True)
        (state / 'env').write_text('PAIOS_GATEWAY_IMAGE=' + image_id + '\n')
    for pointer, name in (('current', 'candidate'), ('previous', 'old')):
        (root / pointer).symlink_to(root / name)
    config = tmp_path / 'config.json'
    config.write_text(json.dumps({'root': str(root), 'project': 'fixture', 'stage': 'staging'}))
    script = tools / 'release-drill.sh'
    script.write_bytes((ROOT / 'deploy/cloud/release-drill.sh').read_bytes())
    (tools / 'release.py').write_text('''import json,sys
from pathlib import Path
assert sys.argv[1]=='--config' and sys.argv[3:]==['rollback']
root=Path(json.loads(Path(sys.argv[2]).read_text())['root'])
current,previous=(root/'current').resolve(),(root/'previous').resolve()
for name,target in [('current',previous),('previous',current)]:
    (root/name).unlink();(root/name).symlink_to(target)
''')
    calls, tagged = tmp_path / 'docker.jsonl', tmp_path / 'tag.json'
    (bin_dir / 'docker').write_text(f'''#!{sys.executable}
import json,sys
from pathlib import Path
args=sys.argv[1:];root=Path({str(root)!r});tagged=Path({str(tagged)!r})
with open({str(calls)!r},'a') as f:f.write(json.dumps(args)+'\\n')
if args[0]=='ps':print((root/'current').resolve().name)
elif args[0]=='inspect':print({ids!r}[args[-1]])
elif args[:2]==['image','tag']:
    assert args[2]=={good!r};tagged.write_text(json.dumps(args[2:]))
elif args[0]=='build' and '--build-arg' in args:
    base=args[args.index('--build-arg')+1].removeprefix('GOOD_IMAGE=')
    if base.startswith('sha256:'):
        print('FROM resolved as docker.io/library/sha256 instead of the local image',file=sys.stderr);sys.exit(42)
    assert json.loads(tagged.read_text())==[{good!r},base]
elif args[0]=='build' and args[-1]=='-':sys.exit(73)  # Stop at the next fixture build.
else:raise AssertionError(args)
''')
    (bin_dir / 'docker').chmod(0o755)
    env = dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}')
    legacy = subprocess.run(['docker', 'build', '--build-arg', 'GOOD_IMAGE=' + good], env=env, capture_output=True, text=True)
    assert legacy.returncode == 42 and 'docker.io/library/sha256' in legacy.stderr
    calls.write_text('')
    result = subprocess.run(['bash', str(script), str(config)], env=env, capture_output=True, text=True)
    assert result.returncode == 73, result.stdout + result.stderr
    rows = [json.loads(line) for line in calls.read_text().splitlines()]
    tag = 'paios-gateway:watchdog-base-' + good.removeprefix('sha256:')
    binding = ['image', 'tag', good, tag]
    build = next(row for row in rows if row[0] == 'build' and '--build-arg' in row)
    assert rows.index(binding) < rows.index(build)
    assert build[build.index('--build-arg') + 1] == 'GOOD_IMAGE=' + tag


@pytest.mark.parametrize('boundary', ['disk', 'monitor'])
def test_guarded_joins_its_shell_and_signal_resistant_child_on_cancellation(tmp_path, monkeypatch, boundary):
    child_pid = tmp_path / 'child.pid'
    script = tmp_path / 'build.sh'
    child = ('import os,signal,time;from pathlib import Path;'
             'signal.signal(signal.SIGINT,signal.SIG_IGN);signal.signal(signal.SIGTERM,signal.SIG_IGN);'
             f'Path({str(child_pid)!r}).write_text(str(os.getpid()));time.sleep(300)')
    import shlex
    script.write_text("trap '' INT TERM\n" + shlex.quote(sys.executable) + ' -c ' + shlex.quote(child) + ' &\nwait\n')
    popen = subprocess.Popen
    processes = []
    measured_paths = []
    def start(*args, **kwargs):
        process = popen(*args, **kwargs)
        wait = process.wait
        # Exercise real signals and joins without waiting the production grace periods.
        process.wait = lambda timeout=None: wait(timeout=min(timeout, .05) if timeout is not None else None)
        processes.append(process)
        return process
    def disk_usage(_path):
        measured_paths.append(_path)
        if child_pid.exists():
            if boundary == 'monitor':
                raise OSError('MONITOR_FAILED')
            return SimpleNamespace(free=1)
        return SimpleNamespace(free=100)
    monkeypatch.setattr(release_build.subprocess, 'Popen', start)
    monkeypatch.setattr(release_build.shutil, 'disk_usage', disk_usage)
    try:
        error, message = (RuntimeError, '^DISK_GUARD$') if boundary == 'disk' else (OSError, 'MONITOR_FAILED')
        with pytest.raises(error, match=message):
            release_build.guarded(['/bin/sh', str(script)], tmp_path, os.environ.copy(), tmp_path / 'build.log', 10)
        process = processes[0]
        assert process.returncode is not None, 'the owned shell is reaped before cancellation returns'
        pid = int(child_pid.read_text())
        state = subprocess.run(['ps', '-p', str(pid), '-o', 'stat='], capture_output=True, text=True).stdout.strip()
        assert not state or state.startswith('Z'), 'the owned descendant must not remain running'
        assert set(map(Path, measured_paths)) == {tmp_path}, 'guard the output filesystem, including a mounted drive'
    finally:
        # Exact fixture PIDs only, including cleanup when the pre-fix implementation leaks its child.
        for pid in ([int(child_pid.read_text())] if child_pid.exists() else []) + [p.pid for p in processes if p.poll() is None]:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        for process in processes:
            process.wait()


def git(repo, *args):
    return subprocess.run(['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', *args],
                          check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def repo(tmp_path):
    work = tmp_path / 'work'
    work.mkdir()
    git(work, 'init', '-q')
    (work / '.dockerignore').write_text('**/node_modules\n**/.env.*\n!**/.env.example\ndeploy/cloud/.build\n.release\n')
    (work / 'deploy/cloud').mkdir(parents=True)
    (work / 'deploy/cloud/build.sh').write_text('#!/bin/sh\n')
    (work / 'deploy/cloud/build.sh').chmod(0o755)
    roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    (work / 'deploy/cloud/release-contract.json').write_text(json.dumps({'service_roles': roles}))
    (work / 'scripts/call-handoff-eval').mkdir(parents=True)
    (work / 'scripts/call-handoff-eval/eval.py').write_text('print(1)\n')
    (work / 'integrations').mkdir()
    (work / 'integrations/tool.py').write_text('x = 1\n')
    (work / 'integrations/.env.example').write_text('A=1\n')
    os.symlink('tool.py', work / 'integrations/link.py')
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', 'base')
    bare = tmp_path / 'source.git'
    subprocess.run(['git', 'clone', '-q', '--bare', str(work), str(bare)], check=True)
    return SimpleNamespace(work=work, bare=bare, base=git(work, 'rev-parse', 'HEAD'), releases=tmp_path / 'releases')


def test_source_equals_the_whole_docker_context_two_way_with_kinds(repo):
    target, receipt = release_source.materialize(repo.bare, repo.base, repo.releases)
    assert receipt['build_inputs_equal'] and receipt['docker_inputs'] == 7
    assert json.loads((target / '.release/source.json').read_text())['commit'] == repo.base
    # Ignored paths and release state never count.
    (target / 'integrations/node_modules').mkdir()
    (target / 'integrations/node_modules/x.js').write_text('')
    (target / 'integrations/.env.local').write_text('SECRET=1')
    (target / 'deploy/cloud/.build').mkdir()
    release_source.verify(repo.bare, target)
    # A file outside deploy/integrations/backend that Docker copies (audit D2: scripts/call-handoff-eval) is caught.
    (target / 'scripts/call-handoff-eval/stray.py').write_text('')
    with pytest.raises(ValueError, match='scripts/call-handoff-eval/stray.py'):
        release_source.verify(repo.bare, target)
    (target / 'scripts/call-handoff-eval/stray.py').unlink()
    (target / 'deploy/cloud/build.sh').chmod(0o644)
    assert release_source.compare(repo.bare, repo.base, target)['kind_mismatches'] == ['deploy/cloud/build.sh']
    (target / 'deploy/cloud/build.sh').chmod(0o755)
    (target / 'integrations/link.py').unlink()
    (target / 'integrations/link.py').write_text('x = 1\n')
    assert release_source.compare(repo.bare, repo.base, target)['kind_mismatches'] == ['integrations/link.py']
    (target / 'integrations/link.py').unlink()
    os.symlink('tool.py', target / 'integrations/link.py')
    (target / 'integrations/empty').mkdir()
    assert release_source.compare(repo.bare, repo.base, target)['extra'] == ['integrations/empty']
    with pytest.raises(ValueError, match='PRESERVE_EXISTING_RELEASE'):
        release_source.materialize(repo.bare, repo.base, repo.releases)


def test_agent_patch_commits_on_its_exact_base_and_protected_paths_are_named(repo, tmp_path):
    (repo.work / 'integrations/tool.py').write_text('x = 2\n')
    (repo.work / 'deploy/cloud/build.sh').write_text('#!/bin/sh\necho changed\n')
    git(repo.work, 'commit', '-q', '-am', 'fix')
    patch_file = tmp_path / 'candidate.patch'
    patch_file.write_text(git(repo.work, 'format-patch', '--binary', '--stdout', repo.base + '..HEAD') + '\n')
    commit = release_source.apply_patch(repo.bare, repo.base, patch_file, 'candidates/abc')
    assert git(repo.bare, 'rev-parse', commit + '^') == repo.base
    assert release_source.protected_changes(repo.bare, repo.base, commit) == ['deploy/cloud/build.sh']


def test_every_protected_baseline_of_the_handbook_has_its_source_listed():
    for path in (release_source.I + 'payment/authority.ts',
                 'integrations/connectors/phone_executor/payment_guard.py',
                 release_source.G + 'owner-mac-ssh.ts', release_source.I + 'care/authority.ts',
                 release_source.I + 'voiceprint/registry.ts', release_source.G + 'call-speech-identity.ts',
                 release_source.H + 'effects.py', 'deploy/cloud/release.py'):
        assert path.startswith(release_source.PROTECTED), path


def test_suites_gate_on_new_failure_names_and_never_pass_an_unexplained_exit(tmp_path):
    state = tmp_path / '.release'
    state.mkdir()
    release_build.write(state / 'build.json', {'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    baseline = tmp_path / 'baseline.json'
    baseline.write_text(json.dumps({'suites': {'gateway': {'failures': ['known flaky']}, 'memory': {'failures': ['retired suite']}}}))
    logs = {'gateway': (1, '✖ known flaky (12ms)\n✖ new break (3.1ms)\n'),
            'hermes': (1, 'FAILED tests/hermes/test_x.py::test_y - x\nERROR tests/hermes/test_z.py::test_fixture - missing\n'),
            'native-gateway': (1, '✖ known flaky (12ms)\n'),
            'executor': (1, 'Traceback\n')}
    def fake_run(command, **options):
        workdir = command[command.index('-w') + 1]
        name = next(n for n, (_, path, cmd) in release_build.SUITES.items() if path == workdir and cmd == command[-1])
        code, out = logs.get(name, (0, ''))
        return SimpleNamespace(returncode=code, stdout=out, stderr='')
    with patch.object(release_build, 'pytest_cache', return_value='vol'), \
            patch.object(release_build, 'suite_backend', side_effect=lambda image: nullcontext('backend')), \
            patch('subprocess.run', side_effect=fake_run):
        result = release_build.suites({'repo': '/source.git'}, tmp_path, baseline, model_source='fixture-models')
    assert not result['passed']
    assert 'memory' not in result['suites']
    assert result['suites']['gateway']['new_failures'] == ['new break']
    assert result['suites']['hermes']['new_failures'] == ['tests/hermes/test_x.py::test_y', 'tests/hermes/test_z.py::test_fixture']
    assert result['suites']['native-gateway']['new_failures'] == []
    assert result['suites']['executor']['unexplained_failure']
    assert json.loads((state / 'suites.json').read_text())['passed'] is False


def test_release_images_reads_build_or_env_and_rejects_unknown(tmp_path):
    from_build = tmp_path / 'from-build'
    (from_build / '.release').mkdir(parents=True)
    release_build.write(from_build / '.release/build.json', {'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    assert release_build.release_images(from_build) == {'gateway': IMAGE['gateway'], 'hermes': IMAGE['hermes']}

    from_env = tmp_path / 'from-env'
    (from_env / '.release').mkdir(parents=True)
    (from_env / '.release/env').write_text(
        f"# comment\n{release_migrations.image_variable('gateway')}={IMAGE['gateway']}\n"
        f"{release_migrations.image_variable('hermes')}={IMAGE['hermes']}\n")
    assert release_build.release_images(from_env) == {'gateway': IMAGE['gateway'], 'hermes': IMAGE['hermes']}

    for name, setup in (
        ('missing', lambda d: None),
        ('mutable-env', lambda d: ((d / '.release').mkdir(),
            (d / '.release/env').write_text(f"PAIOS_GATEWAY_IMAGE=paios-gateway:0.1.7\nPAIOS_HERMES_IMAGE={IMAGE['hermes']}\n"))),
        ('partial-env', lambda d: ((d / '.release').mkdir(),
            (d / '.release/env').write_text(f"PAIOS_GATEWAY_IMAGE={IMAGE['gateway']}\n"))),
        ('bad-build', lambda d: ((d / '.release').mkdir(), release_build.write(d / '.release/build.json',
            {'images': {'gateway': {'id': 'paios-gateway:tag'}, 'hermes': {'id': IMAGE['hermes']}}}))),
    ):
        bad = tmp_path / name
        bad.mkdir()
        setup(bad)
        with pytest.raises(ValueError, match='RELEASE_IMAGES_UNKNOWN'):
            release_build.release_images(bad)


def test_baseline_reuses_measures_once_and_forbids_self_comparison(tmp_path):
    current, target = tmp_path / 'releases/cur', tmp_path / 'releases/cand'
    for rel in (current, target):
        (rel / '.release').mkdir(parents=True)
    (current / '.release/env').write_text(f"PAIOS_GATEWAY_IMAGE={IMAGE['gateway']}\nPAIOS_HERMES_IMAGE={IMAGE['hermes']}\n")
    link = tmp_path / 'current'
    point(tmp_path, 'current', current)

    with pytest.raises(ValueError, match='SUITES_TARGET_IS_CURRENT'):
        release_build.baseline({'repo': '/source.git'}, link, current, model_source='models')

    def fake_run(command, **options):
        workdir = command[command.index('-w') + 1]
        name = next(n for n, (_, path, cmd) in release_build.SUITES.items() if path == workdir and cmd == command[-1])
        return SimpleNamespace(returncode=1 if name == 'gateway' else 0,
                               stdout='✖ known container issue (12ms)\n' if name == 'gateway' else '', stderr='')
    with patch.object(release_build, 'pytest_cache', return_value='vol'), \
            patch.object(release_build, 'suite_backend', side_effect=lambda image: nullcontext('backend')), \
            patch('subprocess.run', side_effect=fake_run) as mocked:
        measured = release_build.baseline({'repo': '/source.git'}, link, target, model_source='models')
        assert measured == current.resolve() / '.release/suites.json'
        saved = json.loads(measured.read_text())
        assert saved['baseline'] is None and saved['images'] == {'gateway': IMAGE['gateway'], 'hermes': IMAGE['hermes']}
        assert saved['suites']['gateway']['failures'] == ['known container issue']
        first_calls = mocked.call_count
        reused = release_build.baseline({'repo': '/source.git'}, link, target, model_source='models')
        assert reused == measured and mocked.call_count == first_calls


def test_candidate_staging_measures_missing_current_baseline_before_judging_candidate(tmp_path, repo, monkeypatch):
    (repo.work / 'integrations/tool.py').write_text('x = 5\n')
    git(repo.work, 'commit', '-q', '-am', 'repair')
    request = tmp_path / 'requests/0123456789ab'
    request.mkdir(parents=True)
    (request / 'candidate.patch').write_text(git(repo.work, 'format-patch', '--binary', '--stdout', repo.base + '..HEAD') + '\n')
    (request / 'request.json').write_text(json.dumps({'request_id': request.name, 'base': repo.base}))
    old, _ = release_source.materialize(repo.bare, repo.base, repo.releases)
    (old / '.release/env').write_text(f"PAIOS_GATEWAY_IMAGE={IMAGE['gateway']}\nPAIOS_HERMES_IMAGE={IMAGE['hermes']}\n")
    point(tmp_path, 'current', old)
    host = release.Host({'stage': 'staging', 'root': str(tmp_path), 'repo': str(repo.bare),
                         'requests': str(request.parent), 'exchange': str(tmp_path / 'exchange')})
    host.state = tmp_path
    (tmp_path / 'exchange').mkdir()
    release_build.write(tmp_path / 'exchange/production.json', {'commit': repo.base})
    monkeypatch.setattr(release.release_parity, 'ensure', lambda selected, lock: {'commit': repo.base})
    monkeypatch.setattr(host, 'refresh_base', lambda: None)
    monkeypatch.setattr(host, 'model_source', lambda: 'fixture-models')
    monkeypatch.setattr(release_build, 'build', lambda config, target: release_build.write(
        target / '.release/build.json', {'images': {r: {'id': IMAGE[r]} for r in IMAGE}}))
    seen = []
    def fake_suites(config, target, base, *, model_source):
        seen.append((Path(target).resolve(), Path(base).resolve() if base else None))
        known = set(json.loads(Path(base).read_text())['suites']['gateway']['failures']) if base else set()
        fails = ['preexisting failure']
        value = {'passed': not (set(fails) - known), 'baseline': str(base) if base else None,
                 'suites': {'gateway': {'failures': fails, 'new_failures': sorted(set(fails) - known)}}}
        release_build.write(Path(target) / '.release/suites.json', value)
        return value
    monkeypatch.setattr(release_build, 'suites', fake_suites)
    monkeypatch.setattr(release, 'stage', lambda selected, target, snap, lock: {'commit': host.commit(target), 'images': IMAGE})
    monkeypatch.setattr(release.release_transfer, 'export', lambda *a: {'package': 'pkg', 'delta_bytes': 1, 'reused_bytes': 2})
    result = release.candidate(host, request)
    assert result['state'] == 'accepted' and result['steps']['suites'] == 'passed'
    assert len(seen) == 2
    assert seen[0] == (old.resolve(), None)
    assert seen[1][1] == old.resolve() / '.release/suites.json'


def test_hermes_suite_reads_backend_and_native_dependencies_from_the_gateway_candidate(tmp_path, monkeypatch):
    """The host source lacks installed packages; cross-runtime tests need the exact shipped gateway tree."""
    import shutil
    state = tmp_path / '.release'
    state.mkdir()
    package = tmp_path / release_build.BACKEND.removeprefix('/opt/paios/') / 'phase0/gateway/package.json'
    package.parent.mkdir(parents=True)
    package.write_text(json.dumps({'devDependencies': {'typescript': '5.9.3'}}))
    release_build.write(state / 'build.json', {'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    shipped = tmp_path / 'gateway-image/backend'
    module = 'services/personal-aios-integration/src/visual/store.ts'
    dependency = 'services/personal-aios-integration/node_modules/sqlite-vec/native.so'
    for path, data in ((module, 'candidate visual source'), (dependency, 'candidate native library')):
        target = shipped / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(data)
    volume = tmp_path / 'suite-volume'
    volume.mkdir()
    observed = []
    checked = set()
    def run(command, **options):
        if command[:3] == ['docker', 'volume', 'create']:
            volume.mkdir(exist_ok=True)
            return SimpleNamespace(stdout=str(volume) + '\n')
        if command[:3] == ['docker', 'volume', 'rm']:
            assert command[-1] == str(volume)
            shutil.rmtree(volume)
        elif '--entrypoint' in command and command[command.index('--entrypoint') + 1] == 'sh':
            assert command[-3] == IMAGE['gateway']
            assert '--network' in command and command[command.index('--network') + 1] == 'none'
            shutil.copytree(shipped, volume / 'backend')
        elif '-w' in command:
            workdir = command[command.index('-w') + 1]
            name = next(name for name, (_, path, cmd) in release_build.SUITES.items() if path == workdir and cmd == command[-1])
            checked.add(name)
            image = command[command.index('--entrypoint') + 2]
            env = dict(command[i + 1].split('=', 1) for i, arg in enumerate(command) if arg == '-e')
            assert 'fixture-models:/opt/models:ro' in command and env['PAIOS_MODEL_ROOT'] == '/opt/models'
            for path in ('tests', 'deploy', 'scripts'):
                assert f'{tmp_path}/{path}:/opt/paios/{path}:ro' in command
            assert any('CompanionService.kt:/opt/paios/' in arg and arg.endswith(':ro') for arg in command)
            assert any('/app/Contracts:/opt/paios/' in arg and arg.endswith(':ro') for arg in command)
            assert any('formal-message.v1.json:/opt/paios/01-product-half-finished/glasses' in arg for arg in command)
            assert any('rayneo_debug_local_audio.pcm.gz.b64:/opt/paios/' in arg and arg.endswith(':ro') for arg in command)
            assert '/opt/paios/.scratch:size=256m,uid=10000,gid=10000,mode=0700,exec' in command
            assert command[command.index('--memory') + 1] == '2g'
            if name in ('gateway', 'integration', 'platform-data'):
                assert image == IMAGE['gateway']
            ts_mount = (f'type=volume,src=pytest,dst={release_build.BACKEND}/phase0/gateway/node_modules/typescript,'
                        'volume-subpath=node_modules/typescript,readonly')
            assert (ts_mount in command) == (name == 'gateway')
            if name == 'integration':
                assert env['PAIOS_DEMUX_TOOLCHAIN'] == '/usr/bin'
                assert "--test-skip-pattern='^legacy care run tools retain native isolation across provider HTTP$'" in command[-1]
            if name.startswith('native-'):
                assert image == IMAGE['hermes']
                assert env['PAIOS_NATIVE_SOURCE_TEST_ROOT'] == env['PAIOS_HERMES_REBUILD_DIR'] == '/opt/hermes'
                assert env['PAIOS_HERMES_PYTHON'] == env['PAIOS_NATIVE_TEST_PYTHON'] == '/opt/hermes/.venv/bin/python'
                assert f'type=volume,src={volume},dst={release_build.BACKEND},volume-subpath=backend,readonly' in command
                assert (volume / 'backend' / module).read_text() == 'candidate visual source'
            if name == 'executor':
                assert f'type=volume,src={volume},dst={release_build.BACKEND},volume-subpath=backend,readonly' in command
                assert (volume / 'backend' / module).read_text() == 'candidate visual source'
                assert env['PAIOS_TEST_CJK_FONT'] == '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc'
            else:
                assert 'PAIOS_TEST_CJK_FONT' not in env
            if name == 'hermes':
                assert '/source.git:/opt/paios/.git:ro' in command
                assert env['GIT_CONFIG_VALUE_0'] == '/opt/paios'
                assert f'type=volume,src={volume},dst={release_build.BACKEND},volume-subpath=backend,readonly' in command
                assert {key: env[key] for key in ('PAIOS_NATIVE_SOURCE_TEST_ROOT', 'HERMES_NATIVE_SOURCE', 'HERMES_SOURCE')} == {
                    'PAIOS_NATIVE_SOURCE_TEST_ROOT': '/opt/hermes', 'HERMES_NATIVE_SOURCE': '/opt/hermes',
                    'HERMES_SOURCE': '/opt/hermes'}
                assert env['PAIOS_HERMES_PYTHON'] == '/opt/hermes/.venv/bin/python'
                assert command[command.index('--entrypoint') + 2] == IMAGE['hermes']
                observed.extend((volume / 'backend' / p).read_text() for p in (module, dependency))
                # A real failed suite still releases its temporary candidate inputs.
                return SimpleNamespace(returncode=1, stdout='FAILED tests/hermes/test_cloud_init.py::visual - fixture\n', stderr='')
            return SimpleNamespace(returncode=0, stdout='', stderr='')
        return SimpleNamespace(stdout='')
    def cache(image, candidate, mirrors):
        assert image == IMAGE['hermes'] and candidate == tmp_path
        return 'pytest'
    monkeypatch.setattr(release_build, 'pytest_cache', cache)
    monkeypatch.setattr(release_build.subprocess, 'run', run)
    result = release_build.suites({'repo': '/source.git'}, tmp_path, model_source='fixture-models')
    assert observed == ['candidate visual source', 'candidate native library']
    assert checked == set(release_build.SUITES)
    assert not result['passed'] and not volume.exists()


def test_failed_pytest_cache_install_is_removed_so_the_next_run_retries(tmp_path, monkeypatch):
    existing, attempts = set(), 0
    package = tmp_path / release_build.BACKEND.removeprefix('/opt/paios/') / 'phase0/gateway/package.json'
    package.parent.mkdir(parents=True)
    package.write_text(json.dumps({'devDependencies': {'typescript': '5.9.3'}}))
    def run(command, **options):
        nonlocal attempts
        if command[:3] == ['docker', 'volume', 'inspect']:
            return SimpleNamespace(returncode=0 if command[-1] in existing else 1)
        if command[:3] == ['docker', 'volume', 'create']:
            existing.add(command[-1])
        elif command[:3] == ['docker', 'volume', 'rm']:
            existing.remove(command[-1])
        else:
            attempts += 1
            assert 'numpy==2.2.6 opencv-python-headless==4.12.0.88' in command[-1]
            version = command[command.index('-e') + 1].split('=', 1)[1]
            assert command[command.index('-v') + 1].endswith('-vision-v1-ts-' + version + ':/target')
            assert command[-2] == '-ec'
            assert 'npm install --prefix /target --ignore-scripts --no-audit --no-fund "typescript@$PAIOS_TEST_TYPESCRIPT"' in command[-1]
            if attempts == 1:
                raise subprocess.CalledProcessError(1, command)
        return SimpleNamespace(returncode=0)
    monkeypatch.setattr(release_build.subprocess, 'run', run)
    with pytest.raises(subprocess.CalledProcessError):
        release_build.pytest_cache(IMAGE['hermes'], tmp_path)
    assert not existing
    assert release_build.pytest_cache(IMAGE['hermes'], tmp_path).startswith('paios-release-pytest-')
    assert existing and attempts == 2
    release_build.pytest_cache(IMAGE['hermes'], tmp_path)
    assert attempts == 2
    first = set(existing)
    package.write_text(json.dumps({'devDependencies': {'typescript': '5.9.4'}}))
    release_build.pytest_cache(IMAGE['hermes'], tmp_path)
    assert attempts == 3 and len(existing - first) == 1


def test_release_suites_come_from_the_list_and_keep_their_commands():
    backend = '/opt/paios/01-product-half-finished/backend'
    node = 'node --test --test-concurrency=1 --test-reporter=spec'
    python_test = 'PYTHONPATH=/opt/release-pytest:/opt/hermes:/opt/paios /opt/hermes/.venv/bin/python -m pytest -q -p no:cacheprovider'
    care = '^legacy care run tools retain native isolation across provider HTTP$'
    assert release_build.SUITES == {
        'gateway': ('gateway', backend + '/phase0/gateway', node + ' tests/!(mac-product-provision-config|self-mcp).test.ts'),
        'integration': ('gateway', backend + '/services/personal-aios-integration',
                        node + " --test-skip-pattern='" + care + "' tests/!(cron-lineage|native-producer-contract|standing-watch|voiceprint-authority).test.ts"),
        'platform-data': ('gateway', backend + '/services/platform-data',
                          node + ' --experimental-strip-types tests/!(*integration).test.ts'),
        'native-gateway': ('hermes', backend + '/phase0/gateway',
                           node + ' tests/mac-product-provision-config.test.ts tests/self-mcp.test.ts'),
        'native-integration': ('hermes', backend + '/services/personal-aios-integration',
                               'status=0; ' + node + ' tests/cron-lineage.test.ts tests/native-producer-contract.test.ts '
                               'tests/standing-watch.test.ts tests/voiceprint-authority.test.ts || status=$?; '
                               + node + " --test-name-pattern='" + care + "' tests/server.test.ts || status=$?; exit \"$status\""),
        'hermes': ('hermes', '/opt/paios', 'PYTHONPATH=/opt/release-pytest:/opt/hermes /opt/hermes/.venv/bin/python -m pytest -q -p no:cacheprovider tests/hermes/'),
        'executor': ('hermes', '/opt/paios/integrations/connectors/phone_executor',
                     '/opt/paios-phone/bin/python -m unittest discover -p "test_*.py"'),
        'realtime-core': ('gateway', backend + '/services/realtime-core', node + ' --experimental-strip-types tests/*.test.ts'),
        'capability-node': ('gateway', '/opt/paios/capability/packages', node + ' */tests/*.test.ts'),
        'call-handoff-eval': ('gateway', '/opt/paios/scripts/call-handoff-eval', node + ' *.test.mjs'),
        'contracts': ('hermes', backend + '/phase0/contracts', python_test + ' --import-mode=importlib demo_v0*/tests/test_*.py'),
        'deploy-cloud': ('hermes', '/opt/paios/deploy/cloud',
                         python_test + ' test_*.py staging/test_*.py staging/exam/test_*.py openai-connect-relay/test_*.py'),
        'capability-packages': ('hermes', '/opt/paios',
                                '/opt/paios-phone/bin/python -m unittest capability/packages/*/tests/test_*.py'),
    }
    # A suite the list holds either runs in her suite stage or says why it does not.
    listed = release_build.LISTED
    assert [n for n, spec in listed.items() if n not in release_build.SUITES and 'not_in_release' not in spec] == []


def test_native_suite_file_ownership_is_complete_and_disjoint():
    import re
    for name in ('gateway', 'integration'):
        _, workdir, ordinary = release_build.SUITES[name]
        root = ROOT / workdir.removeprefix('/opt/paios/')
        expanded = subprocess.run(['bash', '-O', 'extglob', '-c', 'printf "%s\\n" ' + ordinary.split()[-1]],
                                  cwd=root, check=True, capture_output=True, text=True)
        ordinary_files = set(expanded.stdout.splitlines())
        native = release_build.SUITES['native-' + name][2]
        native_files = set(re.findall(r'tests/[a-z-]+\.test\.ts', native))
        expected = {'tests/' + path.name for path in (root / 'tests').glob('*.test.ts')}
        overlap = {'tests/server.test.ts'} if name == 'integration' else set()
        assert ordinary_files & native_files == overlap
        assert ordinary_files | native_files == expected
        if overlap:
            assert "--test-skip-pattern='" + release_build.CARE_NATIVE + "'" in ordinary
            assert "--test-name-pattern='" + release_build.CARE_NATIVE + "' tests/server.test.ts" in native


@pytest.mark.parametrize('existing', [False, True])
def test_interrupted_receipt_write_never_publishes_partial_completion(tmp_path, monkeypatch, existing):
    receipt = tmp_path / 'build.json'
    if existing:
        release_build.write(receipt, {'finished_at': 'old'})
    before = receipt.read_text() if existing else None
    def interrupted_replace(*args):
        raise KeyboardInterrupt()
    with monkeypatch.context() as interrupted:
        interrupted.setattr(Path, 'replace', interrupted_replace)
        with pytest.raises(KeyboardInterrupt):
            release_build.write(receipt, {'finished_at': 'new', 'summary': '修复'})
    assert receipt.read_text() == before if existing else not receipt.exists()
    value = {'finished_at': 'new', 'summary': '修复'}
    release_build.write(receipt, value)
    assert receipt.read_text() == json.dumps(value, indent=2, ensure_ascii=False) + '\n'
    assert receipt.stat().st_mode & 0o777 == 0o600


def test_accept_binds_build_suites_and_staging_to_one_image_set(tmp_path):
    state = tmp_path / '.release'
    state.mkdir()
    release_build.write(state / 'build.json', {'commit': 'c' * 40, 'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    release_build.write(state / 'suites.json', {'passed': True, 'images': {k: IMAGE[k] for k in ('gateway', 'hermes')}})
    staged = {'regression_passed': True, 'snapshot': 'snapshot-x.age', 'window_hours': 0,
              'candidate_images': {k: IMAGE[k] for k in ('gateway', 'hermes', 'workshop')}}
    assert release_build.accept(tmp_path, staged)['raw_media_verified'] is False
    with pytest.raises(ValueError, match='CANDIDATE_DRIFT'):
        release_build.accept(tmp_path, {**staged, 'candidate_images': {**staged['candidate_images'], 'gateway': IMAGE['front']}})
    with pytest.raises(ValueError, match='GATE_FAILED'):
        release_build.accept(tmp_path, {**staged, 'regression_passed': False})


def test_cmd_accept_promotes_local_suites_and_guards_staging_hosts(tmp_path, monkeypatch, capsys):
    root = tmp_path / 'root'
    cand = root / 'releases/cand'
    state = cand / '.release'
    state.mkdir(parents=True)
    release_build.write(state / 'source.json', {'schema': 'paios.release-source.v1', 'commit': 'c' * 40})
    release_build.write(state / 'build.json', {'commit': 'c' * 40, 'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    release_build.write(state / 'suites.json', {'passed': True, 'images': {k: IMAGE[k] for k in ('gateway', 'hermes')}})
    lock_dir = tmp_path / 'lock'
    lock_dir.mkdir()
    host = release.Host({'root': str(root), 'stage': 'production', 'project': 'single', 'profiles': ['single-host']})
    monkeypatch.setattr(host, 'lock_path', lambda: lock_dir / 'release.lock')
    release.cmd_accept(host, argparse.Namespace(release='cand'))
    out = json.loads(capsys.readouterr().out)
    assert out['stage'] == {'kind': 'local-suites'}
    assert out['staged_images'] is None and out['snapshot'] is None and out['raw_media_verified'] is False
    assert out['commit'] == 'c' * 40 and out['images'] == IMAGE
    assert json.loads((state / 'accepted.json').read_text()) == out

    # Staging hosts with snapshot_settings must refuse local accept before touching the lock.
    staging_host = release.Host({'root': str(root), 'stage': 'staging', 'project': 'bj',
                                 'profiles': ['staging'], 'snapshot_settings': '/etc/paios/staging.json'})
    with pytest.raises(ValueError, match='ACCEPT_REQUIRES_STAGING'):
        release.cmd_accept(staging_host, argparse.Namespace(release='cand'))

    # Failed suites or drifted tested images are refused.
    release_build.write(state / 'suites.json', {'passed': False, 'images': {k: IMAGE[k] for k in ('gateway', 'hermes')}})
    with pytest.raises(ValueError, match='GATE_FAILED'):
        release.cmd_accept(host, argparse.Namespace(release='cand'))
    release_build.write(state / 'suites.json', {'passed': True, 'images': {'gateway': IMAGE['front'], 'hermes': IMAGE['hermes']}})
    with pytest.raises(ValueError, match='CANDIDATE_DRIFT'):
        release.cmd_accept(host, argparse.Namespace(release='cand'))


def test_drain_asks_the_gateway_call_authority_and_ignores_presence_rooms_and_persisted_completions():
    calls = []
    resources = {'schema': 'paios.gateway.resources.v1', 'terminals': [{'resources': {'call': {'camera': 'idle'}}}]}
    def run(args, **options):
        calls.append(args)
        if args[0] == 'exec' and 'resources' in args[-1]:
            return SimpleNamespace(stdout=json.dumps(resources))
        if args[0] == 'exec' and 'hermes' in args:
            return SimpleNamespace(stdout=json.dumps({'session_turn_leases': 0, 'compression_locks': 0, 'active_api_runs': 0,
                                                      'active_delegations': 0, 'unknown_native_runs': [], 'unknown_native_child_sessions': []}))
        if args[0] == 'exec':
            return SimpleNamespace(stdout='{"running_errands": 0}')
        if args[0] == 'ps':
            return SimpleNamespace(stdout='id1\n')
        return SimpleNamespace(stdout='')
    inspect = SimpleNamespace(stdout=json.dumps([{'Config': {'Labels': {'com.docker.compose.service': 'gateway'}}, 'State': {'OOMKilled': False}}]))
    with patch('subprocess.run', return_value=inspect):
        assert release_checks.drain(run)['passed']
    assert 'process_completions' not in release_checks.NATIVE_DRAIN and not any('ListRooms' in ' '.join(a) for a in calls)
    resources['terminals'][0]['resources']['call'] = {'call_id': 'live'}
    with patch('subprocess.run', return_value=inspect), pytest.raises(ValueError, match='BUSY'):
        release_checks.drain(run)


class Stack:
    """Two release dirs under one pointer root and a recorded fake service lifecycle."""
    def __init__(self, tmp_path, monkeypatch, fail_start=False, loaded=True, *, existing=False):
        self.root = tmp_path / 'paios'
        self.events, self.started = [], []
        if not existing:
            contract = json.dumps({'service_roles': json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']})
            for name in ('old', 'cand'):
                state = self.root / 'releases' / name / '.release'
                state.mkdir(parents=True)
                (state / 'env').write_text('PAIOS_SECRETS_DIR=/s\nPAIOS_GATEWAY_IMAGE=old\n')
                cloud = self.root / 'releases' / name / 'deploy/cloud'
                cloud.mkdir(parents=True, exist_ok=True)
                (cloud / 'release-contract.json').write_text(contract)
            point(self.root, 'current', self.root / 'releases/old')
            release_build.write(self.root / 'releases/cand/.release/accepted.json', {'commit': 'c' * 40, 'images': IMAGE})
        self.host = release.Host({'stage': 'production', 'root': str(self.root), 'project': 'paios', 'profiles': ['production']})
        self.host.state = tmp_path / 'state'
        if not existing:
            self.host.state.mkdir()
        def start(host, rel, run, receipt, before_services=None, migrate=False):
            self.started.append(rel.name)
            if fail_start and rel.name == 'cand':
                raise RuntimeError('CORE_POSTCHECK_FAILED')
        monkeypatch.setattr(release, 'start', start)
        monkeypatch.setattr(release, 'stop_writers', lambda host, run: self.events.append('stop'))
        monkeypatch.setattr(release, 'render', lambda host, rel: None)
        monkeypatch.setattr(release, 'front', lambda host, rel, sha, attempt: {'changed': False})
        monkeypatch.setattr(release, 'watchdog_record', lambda host, lock, mode, *a: self.events.append(mode) or mode)
        monkeypatch.setattr(release_checks, 'drain', lambda run, suffix='', **kwargs: {'passed': True})
        monkeypatch.setattr(release_checks, 'postcheck', lambda *a, **k: {'passed': True})
        monkeypatch.setattr(release_build, 'image_id', lambda ref: ref if loaded else 'sha256:' + '0' * 64)
        monkeypatch.setattr(release.release_compose, 'image_id', lambda ref: ref if loaded else 'sha256:' + '0' * 64)
        definition = {'services': {
            'gateway': {'image': IMAGE['gateway']},
            'postgres': {'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'u', 'POSTGRES_DB': 'd'}}}}
        monkeypatch.setattr(release.Host, 'definition', lambda host, rel: definition)
        monkeypatch.setattr(release.Host, 'runner', lambda host, rel: (lambda args, **o: self.events.append(args[0])))

    def pointers(self):
        return (self.root / 'current').resolve().name, (self.root / 'previous').resolve().name if (self.root / 'previous').exists() else None


def test_switch_prepares_rollback_before_any_change_and_arms_after_postcheck(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    with open(tmp_path / 'lock', 'a') as lock:
        receipt = release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.pointers() == ('cand', 'old')
    assert stack.events.index('prepare') < stack.events.index('stop') < stack.events.index('arm')
    assert receipt['watchdog'] == 'armed' and stack.started == ['cand']
    env = (stack.root / 'releases/cand/.release/env').read_text()
    assert ('PAIOS_GATEWAY_IMAGE=' + IMAGE['gateway'] in env and 'PAIOS_SECRETS_DIR=/s' in env
            and 'PAIOS_RELEASE_ROOT=' + str(stack.root) in env)
    assert (stack.root / 'releases/cand/.release' / f"switch-{receipt['release_id']}.json").exists()
    events = [json.loads(line)['event'] for line in (stack.host.state / 'events.jsonl').read_text().splitlines()]
    assert events == ['switch_started', 'switch_passed']


@pytest.fixture
def images_request(tmp_path, monkeypatch, repo):
    stack = Stack(tmp_path, monkeypatch)
    stack.host.config['repo'] = str(repo.bare)
    (stack.host.state / 'release.lock').touch()
    current = stack.host.release('current')
    secrets = tmp_path / 'secrets'
    capability = tmp_path / 'secrets-capability'
    for path in (secrets, capability):
        path.mkdir(mode=0o700)
        (path / 'original').write_bytes(b'fixture')
    env = current / '.release/env'
    env.write_text(f'PAIOS_SECRETS_DIR={secrets}\n' + '\n'.join(
        f'PAIOS_{role.upper()}_IMAGE={image}' for role, image in IMAGE.items()) + '\n')
    cloud = repo.work / 'deploy/cloud'
    (cloud / 'Dockerfile.gateway').write_text('FROM scratch\nCOPY \\\n deploy/cloud/build.sh /build.sh\n')
    (cloud / 'cloud.json').write_text('{"capability_packages": {}, "other": true}')
    (cloud / 'compose.yaml').write_text('{"services":{"app":{"environment":{"FOO":"a"}}}}')
    monkeypatch.setattr(stack.host, 'compose', lambda release: [
        'docker', 'compose', '-f', str(release / 'deploy/cloud/compose.yaml'), '--env-file', str(env)])
    run = subprocess.run
    def compose_config(command, **options):
        if command[:2] != ['docker', 'compose']:
            return run(command, **options)
        definition = json.loads(options['input'])
        env_file = Path(command[command.index('--env-file') + 1])
        mount = next((line.split('=', 1)[1] for line in env_file.read_text().splitlines()
                      if line.startswith('PAIOS_WATCHDOG_STATE_DIR=')), '/watchdog-old')
        definition['services']['release-watchdog'] = {'volumes': [mount + ':/watchdog:rw']}
        return SimpleNamespace(returncode=0, stdout=json.dumps(definition))
    monkeypatch.setattr(subprocess, 'run', compose_config)
    git(repo.work, 'add', '.')
    git(repo.work, 'commit', '-qm', 'host source')
    base = git(repo.work, 'rev-parse', 'HEAD')
    git(repo.bare, 'fetch', str(repo.work), 'HEAD:refs/heads/current')
    release_build.write(current / '.release/source.json', {'commit': base})
    release_build.write(current / '.release/accepted.json', {'commit': base, 'images': {**IMAGE, 'hermes': IMAGE['front']}})
    bundle = tmp_path / 'source.bundle'

    def request(files, **options):
        for name, content in files.items():
            (cloud / name).write_text(content)
        git(repo.work, 'add', '.')
        git(repo.work, 'commit', '-qm', 'candidate')
        commit = git(repo.work, 'rev-parse', 'HEAD')
        git(repo.work, 'bundle', 'create', str(bundle), git(repo.work, 'symbolic-ref', 'HEAD'), '^' + base)
        return argparse.Namespace(**{**dict(commit=commit, bundle=bundle, rehearsal='fixture',
                                           image=['gateway=' + 'sha256:' + 'f' * 64], env=[], secret=[],
                                           accept_source=[], allow_remove=[], dry_run=False), **options})

    return stack, current, env, capability, request


@pytest.mark.parametrize('dry_run', [False, True])
def test_images_accepts_rehearsed_bundle_with_live_images_and_isolated_secrets(images_request, monkeypatch, capfd, dry_run):
    stack, current, env, capability, request = images_request
    old_env = env.read_bytes()
    secret = b'fixture-new'
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode='w') as stream:
        entry = tarfile.TarInfo('rehearsal.key')
        entry.size = len(secret)
        stream.addfile(entry, io.BytesIO(secret))
    archive.seek(0)
    monkeypatch.setattr(sys, 'stdin', SimpleNamespace(buffer=archive))
    if os.geteuid() != 0:
        monkeypatch.setattr(os, 'fchown', lambda fd, uid, gid: None)
    watchdog = release.watchdog_record
    def arm_with_progress(host, lock, mode, *args):
        if mode == 'arm':
            os.write(1, b'{"event":"watchdog_armed"}\n')
        return watchdog(host, lock, mode, *args)
    monkeypatch.setattr(release, 'watchdog_record', arm_with_progress)
    args = request({'build.sh': '#!/bin/sh\necho fixture\n', 'new.conf': 'value',
                    'cloud.json': '{"capability_packages":{"gateway":["x"]},"other":true}'},
                   env=['FIXTURE_SETTING=private-value'], secret=['rehearsal.key'],
                   accept_source=['new.conf'], dry_run=dry_run)
    refs = git(stack.host.config['repo'], 'show-ref')
    assert release.cmd_images(stack.host, args) is None
    out = capfd.readouterr().out
    result = json.loads(out)
    assert 'private-value' not in out and secret.decode() not in out
    assert result['changed_roles'] == ['gateway'] and 'hermes' in result['inherited_roles']
    assert result['config_changes'] == [{'service': 'cloud', 'field': 'capability_packages', 'kind': 'changed'}]
    assert env.read_bytes() == old_env and not (capability / 'rehearsal.key').exists()
    target = stack.host.releases / args.commit[:8]
    if dry_run:
        assert result['accepted']['images']['hermes'] == IMAGE['hermes'] and result['env_changes'] == ['FIXTURE_SETTING']
        assert not target.exists() and git(stack.host.config['repo'], 'show-ref') == refs
        assert stack.pointers() == (current.name, None) and not stack.events
    else:
        assert result['watchdog'] == 'armed' and stack.pointers() == (target.name, current.name)
        accepted = json.loads((target / '.release/accepted.json').read_text())
        assert accepted['images']['hermes'] == IMAGE['hermes'] and accepted['stage'] == {'kind': 'pc1-rehearsal', 'run': 'fixture'}
        lines = release.read_env(target / '.release/env')
        assert release.env_value(lines, 'FIXTURE_SETTING') == 'private-value'
        copied = Path(release.env_value(lines, 'PAIOS_SECRETS_DIR'))
        received = Path(str(copied) + '-capability') / 'rehearsal.key'
        assert (copied / 'original').read_bytes() == received.with_name('original').read_bytes() == b'fixture'
        assert received.read_bytes() == secret and received.stat().st_mode & 0o777 == 0o600
        if os.geteuid() == 0:
            assert received.stat().st_uid == 10000


@pytest.mark.parametrize('dry_run', [False, True])
def test_images_preserves_paios_refs_only_store(images_request, monkeypatch, capfd, dry_run):
    stack, current, _env, _capability, request = images_request
    bare = stack.host.config['repo']
    base = git(bare, 'rev-parse', 'refs/heads/current')
    git(bare, 'update-ref', 'refs/paios/incoming/heads/paios-release', base)
    for ref in git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags').splitlines():
        if ref:
            git(bare, 'update-ref', '-d', ref)
    refs_before = git(bare, 'show-ref')
    assert refs_before.splitlines() == [f'{base} refs/paios/incoming/heads/paios-release']
    monkeypatch.setattr(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO()))
    if os.geteuid() != 0:
        monkeypatch.setattr(os, 'fchown', lambda fd, uid, gid: None)
    args = request({'build.sh': '#!/bin/sh\necho paios-refs\n'}, dry_run=dry_run)
    assert release.cmd_images(stack.host, args) is None
    result = json.loads(capfd.readouterr().out)
    assert result['changed_roles'] == ['gateway']
    target = stack.host.releases / args.commit[:8]
    if dry_run:
        assert not target.exists() and git(bare, 'show-ref') == refs_before
        assert stack.pointers() == (current.name, None)
    else:
        assert stack.pointers() == (target.name, current.name)
        assert any(line.startswith(args.commit + ' refs/paios/incoming/') for line in git(bare, 'show-ref').splitlines())


@pytest.mark.parametrize('name,content,code,detail', [
    ('unknown.conf', 'fixture', 'IMAGES_MODE_SOURCE_NOT_ALLOWED', 'deploy/cloud/unknown.conf'),
    ('cloud.json', '{"other":false}', 'IMAGES_MODE_SOURCE_NOT_ALLOWED', 'deploy/cloud/cloud.json'),
    ('compose.yaml', '{"services":{"app":{"environment":{"FOO":"a"},"image":"fixture"}}}',
     'IMAGES_MODE_CHANGE_NOT_ALLOWED', 'app.image'),
])
def test_images_source_refusal_writes_nothing(images_request, capsys, name, content, code, detail):
    stack, current, _, _, request = images_request
    args = request({name: content})
    refs = git(stack.host.config['repo'], 'show-ref')
    assert release.cmd_images(stack.host, args) == 1
    assert json.loads(capsys.readouterr().out) == {'failed': code, 'detail': detail}
    assert not (stack.host.releases / args.commit[:8]).exists() and git(stack.host.config['repo'], 'show-ref') == refs


def test_images_refuses_env_that_redirects_watchdog_state(images_request, capsys):
    stack, current, _, _, request = images_request
    args = request({'build.sh': '#!/bin/sh\necho fixture\n'}, env=['PAIOS_WATCHDOG_STATE_DIR=/watchdog-new'])
    assert release.cmd_images(stack.host, args) == 1
    assert json.loads(capsys.readouterr().out) == {
        'failed': 'IMAGES_MODE_CHANGE_NOT_ALLOWED', 'detail': 'release-watchdog.volumes./watchdog'}
    assert stack.pointers() == (current.name, None) and not (stack.host.releases / args.commit[:8]).exists()


@pytest.mark.parametrize('name,code', [('other', 'IMAGES_MODE_SECRET_MISMATCH'), ('original', 'IMAGES_MODE_SECRET_EXISTS')])
def test_images_refuses_mismatched_or_existing_secret(images_request, monkeypatch, capsys, name, code):
    stack, current, _, capability, request = images_request
    args = request({'build.sh': '#!/bin/sh\necho fixture\n'}, secret=['original'])
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode='w') as stream:
        entry = tarfile.TarInfo(name)
        entry.size = 1
        stream.addfile(entry, io.BytesIO(b'x'))
    archive.seek(0)
    monkeypatch.setattr(sys, 'stdin', SimpleNamespace(buffer=archive))
    assert release.cmd_images(stack.host, args) == 1
    assert json.loads(capsys.readouterr().out)['failed'] == code
    assert (capability / 'original').read_bytes() == b'fixture'
    assert stack.pointers() == (current.name, None) and not (stack.host.releases / args.commit[:8]).exists()


def test_images_compose_allows_only_named_removals_and_read_only_mounts():
    old = {'services': {'app': {'environment': {'REMOVE': 'fixture'}, 'volumes': ['/old:/keep:ro']},
                        'task-watchdog': {'init': False}}}
    new = {'services': {'app': {'environment': {'ADD': 'fixture'}, 'volumes': ['/old:/keep:ro', '/new:/more:ro'],
                                'cpus': 1}, 'task-watchdog': {}}}
    with pytest.raises(ValueError, match=r'app\.environment\.REMOVE'):
        release.release_images.compose_changes(old, new, [])
    assert release.release_images.compose_changes(old, new, ['app.environment.REMOVE']) == [
        {'service': 'app', 'field': 'cpus', 'kind': 'added'},
        {'service': 'app', 'field': 'environment.ADD', 'kind': 'added'},
        {'service': 'app', 'field': 'environment.REMOVE', 'kind': 'removed'},
        {'service': 'app', 'field': 'volumes./more', 'kind': 'added'},
        {'service': 'task-watchdog', 'field': 'init', 'kind': 'changed'},
    ]
    new['services']['app']['volumes'][-1] = '/new:/more:rw'
    with pytest.raises(ValueError, match=r'app\.volumes\./more'):
        release.release_images.compose_changes(old, new, ['app.environment.REMOVE'])


def test_images_can_apply_same_receipt_after_drain_refusal(images_request, monkeypatch, capsys):
    stack, current, _, _, request = images_request
    args = request({'build.sh': '#!/bin/sh\necho fixture\n'})
    with monkeypatch.context() as blocked:
        blocked.setattr(release_checks, 'drain', lambda *a: {'passed': False})
        assert release.cmd_images(stack.host, args) == 1
        assert json.loads(capsys.readouterr().out)['failed'] == 'DRAIN_FAILED'
    assert stack.pointers() == (current.name, None) and not stack.events
    assert release.cmd_images(stack.host, args) is None
    assert json.loads(capsys.readouterr().out)['watchdog'] == 'armed'


def test_model_settings_preflight_failure_leaves_release_services_and_pointers_untouched(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    monkeypatch.setattr(release, 'front', lambda *args: stack.events.append('front') or {'changed': False})
    flip = stack.host.flip
    monkeypatch.setattr(stack.host, 'flip', lambda *args, **kwargs: stack.events.append('flip') or flip(*args, **kwargs))
    def reject(*args):
        stack.events.append('capture')
        raise RuntimeError('MODEL_SETTINGS_PREFLIGHT_FAILED')
    monkeypatch.setattr(release_model_settings, 'prepare', reject)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(RuntimeError, match='MODEL_SETTINGS_PREFLIGHT_FAILED'):
        release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.events == ['capture']
    assert stack.pointers() == ('old', None) and stack.started == []


def test_model_settings_apply_is_after_writer_stop_and_before_release_pointer_flip(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    flip = stack.host.flip
    monkeypatch.setattr(stack.host, 'flip', lambda *args, **kwargs: stack.events.append('flip') or flip(*args, **kwargs))
    monkeypatch.setattr(release, 'front', lambda *args: stack.events.append('front') or {'changed': False})
    def prepare(*args):
        stack.events.append('capture')
        def apply():
            stack.events.append('apply')
        apply.verify_before_stop = lambda: stack.events.append('verify-before-stop')
        apply.cleanup = lambda: stack.events.append('cleanup')
        return apply
    monkeypatch.setattr(release_model_settings, 'prepare', prepare)
    with open(tmp_path / 'lock', 'a') as lock:
        receipt = release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.pointers() == ('cand', 'old') and receipt['watchdog'] == 'armed'
    assert stack.events.index('capture') < stack.events.index('front') < stack.events.index('prepare')
    assert stack.events.index('exec') < stack.events.index('verify-before-stop') < stack.events.index('stop')
    assert stack.events.index('prepare') < stack.events.index('stop') < stack.events.index('apply')
    assert stack.events.index('apply') < stack.events.index('flip') < stack.events.index('arm') < stack.events.index('cleanup')


def test_readopted_differences_reach_the_owner_in_words_that_do_not_promise_a_restore(tmp_path, monkeypatch):
    """N16-DELTA-D-RR12-P2-04 probe M2: the choices a re-upgrade replaced are told to the owner, not only filed in the receipt."""
    stack = Stack(tmp_path, monkeypatch)
    stack.host.config.update(owner={'principal_id': 'owner', 'device_id': 'phone'})
    differences = [
        {'role': 'owner/call.qwen', 'change': 'replaced', 'saved': {'parameters': {'voice': 'Cherry'}},
         'running': {'parameters': {'voice': 'longanlingxin'}}},
        {'role': 'executor/executor.thorough', 'change': 'invalidated', 'reason': 'route_changed_in_n15', 'parameters': ['extra_body']},
        {'role': 'executor/executor.thorough', 'change': 'approval_not_applied', 'approval': 'RQ-143',
         'source': 'owner/auxiliary.vision', 'paths': ['approval.provider.base_url']}]

    def prepare(host, current, candidate, receipt):
        def apply():
            receipt['model_settings_migration'] = {'applied': True, 'differences': differences}
        apply.verify_before_stop = lambda: None
        apply.cleanup = lambda: None
        return apply
    monkeypatch.setattr(release_model_settings, 'prepare', prepare)
    with open(tmp_path / 'lock', 'a') as lock:
        release.switch(stack.host, stack.root / 'releases/cand', lock)
    notice = json.loads(next((stack.host.state / 'notices').glob('model-settings-migration-differences-*.json')).read_text())
    assert notice['system_event']['differences'] == differences
    assert all(word in notice['text'] for word in ('owner/call.qwen', 'Cherry', 'longanlingxin', 'extra_body', 'RQ-143'))
    assert '没有恢复保存的值' in notice['text']


def test_rollback_notice_does_not_promise_that_a_re_upgrade_restores_the_saved_settings(tmp_path, monkeypatch):
    text = release_model_settings.owner_text(THOROUGH_DIFFERENCE)
    assert '重新升级后恢复保存的设置' not in text and '以回退版本实际使用的值为准' in text


def test_quarantined_history_is_reported_to_the_owner_and_does_not_block_the_switch(tmp_path, monkeypatch):
    """model-safety R2 item 2: history fails the contract, the switch proceeds, the owner gets the safe diff."""
    stack = Stack(tmp_path, monkeypatch)
    stack.host.config.update(owner={'principal_id': 'owner', 'device_id': 'phone'})
    objects = [{'kind': 'revision', 'object_id': '2', 'revision': 2, 'code': 'MODEL_SETTINGS_EXTRA_BODY_INVALID',
                'paths': '["/roles/0/parameters/extra_body"]'}]

    def prepare(host, current, candidate, receipt):
        def apply():
            receipt['model_settings_migration'] = {'applied': True, 'integrity': objects}
        apply.verify_before_stop = lambda: None
        apply.cleanup = lambda: None
        return apply
    monkeypatch.setattr(release_model_settings, 'prepare', prepare)
    with open(tmp_path / 'lock', 'a') as lock:
        receipt = release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.pointers() == ('cand', 'old') and receipt['model_settings_migration']['integrity'] == objects
    notice = json.loads(next((stack.host.state / 'notices').glob('model-settings-quarantine-*.json')).read_text())
    assert notice['system_event']['objects'] == objects and 'MODEL_SETTINGS_EXTRA_BODY_INVALID' in notice['text']


def test_model_settings_rechecks_running_source_after_dump_and_before_stopping_writers(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    consumer_config = tmp_path / 'running-consumer-config.json'
    consumer_config.write_text('{"model":"captured"}')
    flip = stack.host.flip
    monkeypatch.setattr(stack.host, 'flip', lambda *args, **kwargs: stack.events.append('flip') or flip(*args, **kwargs))
    monkeypatch.setattr(release, 'front', lambda *args: stack.events.append('front') or {'changed': False})

    def prepare(*args):
        stack.events.append('capture')
        captured = consumer_config.read_bytes()

        def apply():
            stack.events.append('apply')

        def verify_before_stop():
            stack.events.append('verify-before-stop')
            if consumer_config.read_bytes() != captured:
                raise RuntimeError('MODEL_SETTINGS_RUNNING_SOURCE_CHANGED')

        apply.verify_before_stop = verify_before_stop
        apply.cleanup = lambda: stack.events.append('cleanup')
        return apply

    monkeypatch.setattr(release_model_settings, 'prepare', prepare)

    def runner(host, rel):
        def run(args, **options):
            if args[0] == 'exec' and 'pg_dump' in args:
                stack.events.append('pg_dump')
                consumer_config.write_text('{"model":"changed-during-dump"}')
            else:
                stack.events.append(args[0])
            return SimpleNamespace(stdout='')
        return run

    monkeypatch.setattr(release.Host, 'runner', runner)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(RuntimeError, match='MODEL_SETTINGS_RUNNING_SOURCE_CHANGED'):
        release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.events == ['capture', 'front', 'prepare', 'pg_dump', 'verify-before-stop', 'cleanup']
    assert stack.pointers() == ('old', None) and stack.started == []


@pytest.mark.parametrize('operation', ['prepare', 'rollback'])
@pytest.mark.parametrize('failure', [None, 'reader', 'image'])
def test_model_settings_uses_the_selected_release_gateway_volume(tmp_path, monkeypatch, operation, failure):
    current, candidate = tmp_path / 'old', tmp_path / 'candidate'
    source = candidate / 'deploy/cloud'
    source.mkdir(parents=True)
    (current / 'deploy/cloud').mkdir(parents=True)
    for name in ('model-settings-migrate.ts', 'model-settings-observe.ts'):
        (source / name).write_text('fixture')
    (current / 'deploy/cloud/model-settings-migrate.ts').write_text('fixture')
    docker_calls, reader_calls = [], []
    image_error = subprocess.CalledProcessError(125, ['docker', 'run'], stderr='No such image')

    def docker(command, **options):
        assert options['check']
        docker_calls.append(command)
        if command[1] == 'run' and failure == 'image':
            raise image_error

    def candidate_run(args, **options):
        volume = docker_calls[0][-1]
        assert len(docker_calls) == 2
        assert [args[i + 1] for i, arg in enumerate(args) if arg == '-v'] == [volume + ':/opt/paios-previous:ro']
        reader_calls.append(args)
        if failure == 'reader':
            raise subprocess.CalledProcessError(1, args, stderr='synthetic preflight failure')
        return SimpleNamespace(stdout='{"applied":false}')

    monkeypatch.setattr(release_model_settings.subprocess, 'run', docker)
    runners = {current: lambda *args, **options: SimpleNamespace(stdout='{"consumers":"authority","config":{}}'), candidate: candidate_run}
    host = SimpleNamespace(suffix='-staging', commit=lambda value: 'c' * 40, runner=runners.__getitem__,
                           definition=lambda value: {'services': {
                               'gateway-staging': {'image': value.name + '-gateway', 'volumes': []},
                               'hermes-staging': {'volumes': []}}})
    expectation = {None: nullcontext(), 'reader': pytest.raises(RuntimeError, match='MODEL_SETTINGS_PREFLIGHT_FAILED'),
                   'image': pytest.raises(subprocess.CalledProcessError)}
    with expectation[failure] as caught:
        if operation == 'rollback':
            release_model_settings.check_rollback(host, candidate, current, {})
        else:
            action = release_model_settings.prepare(host, current, candidate, {})
            try:
                action.verify_before_stop()
                action()
            finally:
                action.cleanup()
    if failure == 'image':
        assert caught.value is image_error
        assert not reader_calls
    elif operation == 'prepare' and failure is None:
        assert len(reader_calls) == 3
    else:
        assert len(reader_calls) == 1
    volume = docker_calls[0][-1]
    assert docker_calls == [['docker', 'volume', 'create', volume],
                            ['docker', 'run', '--rm', '--network', 'none', '--pull', 'never',
                             '-v', volume + ':/opt/paios', '--entrypoint', '/bin/true', 'old-gateway'],
                            ['docker', 'volume', 'rm', volume]]


def test_model_settings_stop_preflight_recaptures_gateway_phone_inputs_and_binds_candidate_commit(tmp_path, monkeypatch):
    current, candidate = tmp_path / 'old', tmp_path / 'candidate'
    source = candidate / 'deploy/cloud'
    state = candidate / '.release'
    source.mkdir(parents=True)
    state.mkdir()
    for name in ('model-settings-migrate.ts', 'model-settings-observe.ts', 'model-settings-observe.py'):
        (source / name).write_text('fixture source')
    monkeypatch.setattr(release_model_settings.subprocess, 'run', lambda *args, **options: None)
    # A stale self-declared installed-client file is never an input (N16-DELTA-D-RR3-P0-01/P1-02).
    (state / 'model-settings-installed.json').write_text('{"roles": [{"model_id": "never-installed-fixture"}]}')
    secret_path = '/keys/fixture-secret-path-do-not-leak'
    gateway = {'schema': 'paios.running-model-settings.v1', 'consumers': 'legacy', 'snapshot': {'roles': []},
               'config': {'voice_frontend': {'key_file': secret_path}}}
    phone = {'phone': {'source_file': '/etc/paios/mobilerun.yaml', 'profiles': {
        'manager': {'model': 'captured-route-value-do-not-leak', 'key_file': secret_path}}}}
    gateway_reads = hermes_reads = 0
    preflight_inputs = []

    def old_run(args, **options):
        nonlocal gateway_reads, hermes_reads
        if 'gateway' in args:
            gateway_reads += 1
            return SimpleNamespace(stdout=json.dumps(gateway))
        if 'hermes' in args:
            hermes_reads += 1
            observed = json.loads(json.dumps(phone))
            if hermes_reads == 2:
                observed['phone']['profiles']['manager']['model'] = 'changed-route-value-do-not-leak'
            return SimpleNamespace(stdout=json.dumps(observed))
        raise AssertionError(args)

    def candidate_run(args, **options):
        assert args[args.index('--source-commit') + 1] == 'c' * 40
        preflight_inputs.append(options['input'])
        return SimpleNamespace(stdout='{"applied":false}')

    mount = {'type': 'bind', 'source': str(tmp_path / 'secrets'), 'target': '/keys'}
    host = SimpleNamespace(suffix='', runner=lambda release: old_run if release == current else candidate_run,
                           commit=lambda release: 'c' * 40,
                           definition=lambda release: {'services': {'gateway': {'image': IMAGE['gateway'], 'volumes': [mount]},
                                                                  'hermes': {'volumes': [mount]}}})
    receipt = {}
    action = release_model_settings.prepare(host, current, candidate, receipt)
    assert callable(action) and len(preflight_inputs) == 1
    assert 'installed' not in json.loads(preflight_inputs[0])
    record = json.loads(release_model_settings.consumers_record(candidate).read_text())
    assert record['previous_release'] == str(current) and record['phone'] == phone['phone']
    try:
        with pytest.raises(RuntimeError) as changed:
            action.verify_before_stop()
    finally:
        action.cleanup()
    assert str(changed.value) == 'MODEL_SETTINGS_RUNNING_SOURCE_CHANGED: ["/phone/profiles/manager/model"]'
    assert gateway_reads == hermes_reads == 2 and len(preflight_inputs) == 1
    assert secret_path not in str(changed.value)
    assert 'captured-route-value-do-not-leak' not in str(changed.value)
    assert 'changed-route-value-do-not-leak' not in str(changed.value)


def test_failed_gate_rolls_back_immediately_to_the_previous_release(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch, fail_start=True)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(RuntimeError, match='CORE_POSTCHECK_FAILED'):
        release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.pointers() == ('old', 'cand') and stack.started == ['cand', 'old']
    assert 'arm' not in stack.events
    receipt = json.loads(next((stack.root / 'releases/cand/.release').glob('switch-*.json')).read_text())
    assert receipt['immediate_rollback']['to'].endswith('/old')


def owner_hold_file(tmp_path, **changes):
    value = {'schema': release.OWNER_HOLD_SCHEMA, 'commit': 'c' * 40, 'owner_words': 'synthetic authorization: keep the candidate active for diagnosis',
             'authorized_at': release.now().isoformat(), **changes}
    path = tmp_path / 'owner-hold.json'
    path.write_text(json.dumps(value, ensure_ascii=False))
    return path


def test_owner_hold_keeps_a_failed_candidate_current_without_watchdog_or_rollback(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch, fail_start=True)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(RuntimeError, match='CORE_POSTCHECK_FAILED'):
        release.switch(stack.host, stack.root / 'releases/cand', lock, owner_authorization=owner_hold_file(tmp_path))
    assert stack.pointers() == ('cand', 'old') and stack.started == ['cand']
    assert 'prepare' not in stack.events and 'arm' not in stack.events
    receipt = json.loads(next((stack.root / 'releases/cand/.release').glob('switch-*.json')).read_text())
    assert receipt['immediate_rollback'] == {'skipped': 'OWNER_NO_AUTO_ROLLBACK'}
    assert receipt['watchdog'] == 'disabled_by_owner_hold' and receipt['owner_no_auto_rollback']['commit'] == 'c' * 40
    assert 'synthetic authorization' not in json.dumps(receipt, ensure_ascii=False)  # only the authorization digest is kept
    events = [json.loads(line)['event'] for line in (stack.host.state / 'events.jsonl').read_text().splitlines()]
    assert events == ['switch_started', 'switch_failed', 'switch_kept']
    assert stack.host.latest()['event'] == 'switch_kept'


def test_owner_hold_on_a_healthy_switch_never_arms_the_watchdog(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    with open(tmp_path / 'lock', 'a') as lock:
        receipt = release.switch(stack.host, stack.root / 'releases/cand', lock, owner_authorization=owner_hold_file(tmp_path))
    assert stack.pointers() == ('cand', 'old') and receipt['watchdog'] == 'disabled_by_owner_hold'
    assert 'prepare' not in stack.events and 'arm' not in stack.events


@pytest.mark.parametrize('failure', [None, 'front', 'stop', 'rm'])
def test_owner_hold_retires_old_watchdog_before_full_postcheck(tmp_path, monkeypatch, failure):
    postcheck = release_checks.postcheck
    stack = Stack(tmp_path, monkeypatch)
    images = {'gateway': IMAGE['gateway'], 'hermes': IMAGE['hermes'], 'workshop': IMAGE['workshop'],
              'workshop-link': IMAGE['workshop']}
    rows = {name: {'Config': {'Labels': {'com.docker.compose.service': name}},
                   'State': {'Running': True, 'OOMKilled': False}, 'Image': images.get(name, IMAGE['watchdog']),
                   'RestartCount': 0}
            for name in ('gateway', 'hermes', 'postgres', 'livekit', 'front', 'workshop', 'workshop-link', 'release-watchdog')}
    definition = {'services': {
        'gateway': {'image': IMAGE['gateway']}, 'hermes': {'image': IMAGE['hermes']},
        'workshop': {'image': IMAGE['workshop']}, 'workshop-link': {'image': IMAGE['workshop']},
        'release-watchdog': {'image': IMAGE['watchdog']}, 'postgres': {
            'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'u', 'POSTGRES_DB': 'd'}}}}
    (stack.host.state / 'release.json').write_text('{"armed": true}')
    monkeypatch.setattr(release.Host, 'definition', lambda host, rel: definition)
    def run(args, **kwargs):
        if args[:3] == ['ps', '--status', 'running']:
            return SimpleNamespace(stdout='release-watchdog\n')
        if args == ['ps', '-a', '-q']:
            return SimpleNamespace(stdout='\n'.join(rows))
        if args == ['stop', 'release-watchdog']:
            rows['release-watchdog']['State']['Running'] = False
            if failure == 'stop':
                raise subprocess.CalledProcessError(1, args)
        if args == ['rm', '-f', 'release-watchdog']:
            if failure == 'rm':
                raise subprocess.CalledProcessError(1, args)
            del rows['release-watchdog']
        if args[:1] == ['up']:
            rows['release-watchdog'] = {'State': {'Running': True}}
        return SimpleNamespace(stdout='')
    monkeypatch.setattr(release.Host, 'runner', lambda host, rel: run)
    monkeypatch.setattr(release_checks.subprocess, 'run', lambda args, **kwargs:
                        SimpleNamespace(stdout=json.dumps([rows[name] for name in args[2:]])))
    monkeypatch.setattr(release_checks, 'postcheck', postcheck)
    if failure == 'front':
        def fail_front(*args):
            raise RuntimeError('FRONT_FIXTURE_FAILURE')
        monkeypatch.setattr(release, 'front', fail_front)
    with open(tmp_path / 'lock', 'a') as lock:
        if failure:
            with pytest.raises(RuntimeError if failure == 'front' else subprocess.CalledProcessError):
                release.switch(stack.host, stack.root / 'releases/cand', lock, owner_authorization=owner_hold_file(tmp_path))
        else:
            receipt = release.switch(stack.host, stack.root / 'releases/cand', lock, owner_authorization=owner_hold_file(tmp_path))
    if failure:
        assert stack.pointers() == ('old', None) and rows['release-watchdog']['State']['Running']
        assert json.loads((stack.host.state / 'release.json').read_text()) == {'armed': True}
    else:
        assert receipt['postcheck']['passed'] and stack.pointers() == ('cand', 'old')
        assert 'release-watchdog' not in rows


@pytest.mark.parametrize('change, code', [
    ({'commit': 'd' * 40}, 'OWNER_HOLD_COMMIT_MISMATCH'),
    ({'authorized_at': '2026-10-01T00:00:00+08:00'}, 'OWNER_HOLD_AUTHORIZATION_STALE'),
    ({'authorized_at': 'future'}, 'OWNER_HOLD_AUTHORIZATION_STALE'),
    ({'authorized_at': '2026-10-28T04:20:00'}, 'OWNER_HOLD_AUTHORIZATION_INVALID'),
    ({'owner_words': '  '}, 'OWNER_HOLD_AUTHORIZATION_INVALID'),
    ({'scope': 'everything'}, 'OWNER_HOLD_AUTHORIZATION_INVALID'),
    ({'schema': 'invalid.v1'}, 'OWNER_HOLD_AUTHORIZATION_INVALID'),
])
def test_owner_hold_authorization_is_refused_before_any_change(tmp_path, monkeypatch, change, code):
    if change.get('authorized_at') == 'future':
        change = {'authorized_at': (release.now() + timedelta(hours=2)).isoformat()}
    stack = Stack(tmp_path, monkeypatch)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(ValueError, match=code):
        release.switch(stack.host, stack.root / 'releases/cand', lock, owner_authorization=owner_hold_file(tmp_path, **change))
    assert stack.events == [] and stack.pointers() == ('old', None)
    assert not (stack.host.state / 'events.jsonl').exists()


@pytest.mark.parametrize('flags', [{'no_auto_rollback': True, 'owner_authorization': None},
                                   {'no_auto_rollback': False, 'owner_authorization': '/tmp/owner-hold.json'}])
def test_owner_hold_needs_the_explicit_flag_and_the_owner_file_together(flags):
    args = argparse.Namespace(release='cand', accepted=None, front_sha=None, copy_secrets=False, **flags)
    with pytest.raises(ValueError, match='OWNER_HOLD_REQUIRES_NO_AUTO_ROLLBACK_AND_OWNER_AUTHORIZATION'):
        release.cmd_switch(None, args)


def test_gai_hui_qu_still_undoes_a_switch_the_owner_kept(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch, fail_start=True)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(RuntimeError):
        release.switch(stack.host, stack.root / 'releases/cand', lock, owner_authorization=owner_hold_file(tmp_path))
    spool = tmp_path / 'spool'
    for name in ('rollback', 'status'):
        (spool / name).mkdir(parents=True)
    stack.host.config.update(spool=str(spool), owner={'principal_id': 'owner', 'device_id': 'phone'})
    release_build.write(stack.root / 'releases/old/.release/source.json', {'commit': 'b' * 40})
    monkeypatch.setattr(release, 'idle', lambda host: True)
    monkeypatch.setattr(release, 'start', lambda host, rel, run, receipt: stack.started.append(rel.name))
    (spool / 'rollback/aaaaaaaaaaaa.json').write_text('{"reason": "改回去"}')
    assert release.rollback_requests(stack.host) == 'done'
    assert stack.pointers() == ('old', 'cand') and stack.started == ['cand', 'old']
    assert json.loads((spool / 'status/rollback-aaaaaaaaaaaa.json').read_text())['state'] == 'done'


def test_candidate_drift_refuses_before_any_service_or_pointer_changes(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch, loaded=False)
    with open(tmp_path / 'lock', 'a') as lock, pytest.raises(ValueError, match='CANDIDATE_IMAGE_NOT_LOADED'):
        release.switch(stack.host, stack.root / 'releases/cand', lock)
    assert stack.events == [] and stack.pointers() == ('old', None)


def test_manual_rollback_swaps_back_and_forth(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    point(stack.root, 'previous', stack.root / 'releases/cand')
    release.rollback(stack.host, 'drill')
    assert stack.pointers() == ('cand', 'old')
    release.rollback(stack.host, 'drill')
    assert stack.pointers() == ('old', 'cand') and stack.started == ['cand', 'old']


def test_service_roles_drives_release_lists_and_rejects_undeclared_service(tmp_path, monkeypatch):
    rel = tmp_path / 'rel'
    (rel / 'deploy/cloud/.build').mkdir(parents=True)
    (rel / 'deploy/cloud/.build/production.json').write_text('{}')
    contract = {'service_roles': dict(json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles'])}
    contract['service_roles']['extra-worker'] = 'unit:workshop'
    (rel / 'deploy/cloud/release-contract.json').write_text(json.dumps(contract))
    services = {
        'gateway': {'image': IMAGE['gateway']}, 'hermes': {'depends_on': {'gateway': {}}, 'image': IMAGE['hermes']},
        'workshop': {'image': IMAGE['workshop']}, 'workshop-link': {'image': IMAGE['workshop']},
        'extra-worker': {'image': IMAGE['workshop']},
        'postgres': {'image': 'postgres'}, 'livekit': {'image': 'livekit'}, 'front': {'image': 'front'},
    }
    host = SimpleNamespace(suffix='', stage='production', config={'profiles': ['production']},
                           release=lambda name: rel, definition=lambda target: {'services': services})
    calls = []
    def run(args, **kwargs):
        calls.append(args)
        if args == ['ps', '-a', '-q']:
            return SimpleNamespace(stdout='\n'.join(services))
        return SimpleNamespace(stdout='')
    release.release_compose.stop_writers(host, run)
    assert 'extra-worker' in next(c for c in calls if c[0] == 'stop')
    expected = release.expected_images({'images': IMAGE}, rel, services)
    assert expected['extra-worker'] == IMAGE['workshop']
    monkeypatch.setattr(release_checks, 'wait_health', lambda *a: {})
    monkeypatch.setattr(release_checks, 'native_ready', lambda *a: {'official_native_ready': True})
    monkeypatch.setattr(release_checks, 'postcheck', lambda *a, **k: {'passed': True})
    calls.clear()
    release.start(host, rel, run, {})
    assert any(c[0] == 'up' and 'extra-worker' in c for c in calls)
    rows = [{'Config': {'Labels': {'com.docker.compose.service': name}},
             'State': {'Running': True, 'OOMKilled': False}, 'Image': expected.get(name, 'steady'),
             'RestartCount': 0} for name in services if name != 'extra-worker']
    monkeypatch.undo()
    monkeypatch.setattr(release_checks.subprocess, 'run', lambda args, **k: SimpleNamespace(stdout=json.dumps(rows)))
    checked = release_checks.postcheck(run, '', expected=expected, release=rel, services=services)
    assert not checked['passed'] and 'extra-worker' in checked['missing']
    del contract['service_roles']['extra-worker']
    (rel / 'deploy/cloud/release-contract.json').write_text(json.dumps(contract))
    with pytest.raises(ValueError, match=r'^RELEASE_SERVICE_ROLE_INVALID: extra-worker$'):
        release.release_compose.stop_writers(host, run)


def test_switch_retires_removed_units_before_postcheck_and_rollback_restores_them(tmp_path, monkeypatch):
    real_postcheck, real_start = release_checks.postcheck, release.start
    stack = Stack(tmp_path, monkeypatch)
    old, cand = stack.root / 'releases/old', stack.root / 'releases/cand'
    base_roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    removed = ['builder-sandbox', 'builder-sandbox-link', 'workshop-builder']
    (old / 'deploy/cloud/release-contract.json').write_text(json.dumps({'service_roles': {
        **base_roles, 'workshop-builder': 'unit:hermes', 'builder-sandbox': 'unit:workshop', 'builder-sandbox-link': 'unit:workshop'}}))
    for rel in (old, cand):
        build = rel / 'deploy/cloud/.build'
        build.mkdir(parents=True, exist_ok=True)
        (build / 'production.json').write_text('{}')
    old_img = {role: 'sha256:' + c * 64 for role, c in zip(('gateway', 'hermes', 'workshop'), '123')}
    steady = {'postgres': {'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'u', 'POSTGRES_DB': 'd'}},
              'livekit': {'image': 'livekit'}, 'front': {'image': 'front'}}
    cand_services = {**steady, 'gateway': {'image': IMAGE['gateway']},
                     'hermes': {'image': IMAGE['hermes'], 'depends_on': {'gateway': {}}},
                     'workshop': {'image': IMAGE['workshop']}, 'workshop-link': {'image': IMAGE['workshop']}}
    old_services = {**steady, 'gateway': {'image': old_img['gateway']},
                    'hermes': {'image': old_img['hermes'], 'depends_on': {'gateway': {}}},
                    'workshop': {'image': old_img['workshop']}, 'workshop-link': {'image': old_img['workshop']},
                    'workshop-builder': {'image': old_img['hermes']},
                    'builder-sandbox': {'image': old_img['workshop']}, 'builder-sandbox-link': {'image': old_img['workshop']}}
    services_by_rel = {'old': old_services, 'cand': cand_services}
    row = lambda name, image, running=True: {'Config': {'Labels': {'com.docker.compose.service': name}},
                                             'State': {'Running': running, 'OOMKilled': False}, 'Image': image, 'RestartCount': 0}
    rows = {name: row(name, spec.get('image', 'steady')) for name, spec in old_services.items()}
    calls = []

    def runner(host, rel):
        defined = services_by_rel[rel.name]
        def run(args, **kwargs):
            calls.append((rel.name, list(args)))
            if args == ['ps', '-a', '-q']:
                return SimpleNamespace(stdout='\n'.join(rows))
            if args[0] == 'stop':
                for name in args:
                    if name in rows:
                        rows[name]['State']['Running'] = False
            elif args[:2] == ['rm', '-f']:
                assert '-v' not in args
                for name in args[2:]:
                    rows.pop(name, None)
            elif args[0] == 'up':
                for name in args[1:]:
                    if name in defined:
                        rows[name] = row(name, defined[name].get('image', 'steady'))
            return SimpleNamespace(stdout='')
        return run

    def spy_postcheck(*args, **kwargs):
        if not kwargs.get('core_only'):
            calls.append(('postcheck', ['full']))
        return real_postcheck(*args, **kwargs)

    monkeypatch.setattr(release.Host, 'definition', lambda host, rel: {'services': services_by_rel[rel.name]})
    monkeypatch.setattr(release.Host, 'runner', runner)
    monkeypatch.setattr(release, 'stop_writers', release.release_compose.stop_writers)
    monkeypatch.setattr(release, 'start', real_start)
    monkeypatch.setattr(release_checks, 'wait_health', lambda *a: {'gateway_health_seconds': 0})
    monkeypatch.setattr(release_checks, 'native_ready', lambda *a: {'official_native_ready': True})
    monkeypatch.setattr(release_checks, 'postcheck', spy_postcheck)
    monkeypatch.setattr(release_checks.subprocess, 'run', lambda args, **kwargs:
                        SimpleNamespace(stdout=json.dumps([rows[name] for name in args[2:]])))

    with (tmp_path / 'lock').open('a') as lock:
        receipt = release.switch(stack.host, cand, lock)

    stop_cmd = next(args for rel, args in calls if rel == 'old' and args[0] == 'stop')
    rm_idx = next(i for i, (rel, args) in enumerate(calls) if rel == 'old' and args[:2] == ['rm', '-f'])
    assert set(removed) <= set(stop_cmd) and calls[rm_idx] == ('old', ['rm', '-f', *removed])
    assert rm_idx < calls.index(('postcheck', ['full']))
    assert receipt['postcheck']['passed'] is True and receipt['retired_units'] == removed
    assert not (set(removed) & set(rows))

    # Counterfactual: if the 3 stopped old units remained in Docker rows, real postcheck would fail.
    stale = {**rows, **{name: row(name, old_services[name]['image'], running=False) for name in removed}}
    monkeypatch.setattr(release_checks.subprocess, 'run', lambda args, **kwargs:
                        SimpleNamespace(stdout=json.dumps([stale[name] for name in args[2:]])))
    failed = real_postcheck(lambda args, **kw: SimpleNamespace(stdout='\n'.join(stale) if args == ['ps', '-a', '-q'] else ''),
                            '', expected=release.expected_images({'images': IMAGE}, cand, cand_services, ''),
                            release=cand, services=cand_services)
    assert not failed['passed'] and sorted(r['service'] for r in failed['services'] if not r['ok']) == removed

    # Rollback afterwards recreates old's units (including the 3 builder units) via up -d.
    calls.clear()
    monkeypatch.setattr(release_checks.subprocess, 'run', lambda args, **kwargs:
                        SimpleNamespace(stdout=json.dumps([rows[name] for name in args[2:]])))
    rolled = release.rollback(stack.host, 'manual')
    assert stack.pointers() == ('old', 'cand') and 'retired_units' not in rolled
    assert not any(args[:2] == ['rm', '-f'] for _, args in calls)
    recreated = {name for rel, args in calls if rel == 'old' and args[:2] == ['up', '-d'] for name in args if name in old_services}
    assert set(removed) | {'gateway', 'hermes', 'workshop', 'workshop-link'} <= recreated
    assert all(rows[name]['State']['Running'] for name in removed)


def test_rollback_retires_candidate_only_added_units_after_pointer_swap(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    old, cand = stack.root / 'releases/old', stack.root / 'releases/cand'
    base_roles = json.loads((ROOT / 'deploy/cloud/release-contract.json').read_text())['service_roles']
    (cand / 'deploy/cloud/release-contract.json').write_text(
        json.dumps({'service_roles': {**base_roles, 'extra-worker': 'unit:workshop'}}))
    point(stack.root, 'current', cand)
    point(stack.root, 'previous', old)
    old_services = {'gateway': {'image': IMAGE['gateway']}, 'hermes': {'image': IMAGE['hermes']},
                    'postgres': {'image': 'postgres'}}
    cand_services = {**old_services, 'extra-worker': {'image': IMAGE['workshop']}}
    events = []
    real_move_pair = release.move_pair
    monkeypatch.setattr(release.Host, 'definition',
                        lambda host, rel: {'services': cand_services if rel.name == 'cand' else old_services})
    monkeypatch.setattr(release.Host, 'runner',
                        lambda host, rel: (lambda args, **kw: events.append((rel.name, list(args))) or SimpleNamespace(stdout='')))
    monkeypatch.setattr(release, 'stop_writers', release.release_compose.stop_writers)
    monkeypatch.setattr(release, 'move_pair',
                        lambda root, after, **kw: events.append(('move_pair', Path(after[0]).name)) or real_move_pair(root, after, **kw))
    monkeypatch.setattr(release, 'start', lambda host, rel, run, receipt: events.append(('start', rel.name)))

    receipt = release.rollback(stack.host, 'manual')

    assert stack.pointers() == ('old', 'cand')
    assert receipt['retired_units'] == ['extra-worker']
    stop_idx = next(i for i, e in enumerate(events) if e[0] == 'cand' and e[1][0] == 'stop')
    assert 'extra-worker' in events[stop_idx][1]
    move_idx = events.index(('move_pair', 'old'))
    rm_idx = events.index(('cand', ['rm', '-f', 'extra-worker']))
    start_idx = events.index(('start', 'old'))
    assert stop_idx < move_idx < rm_idx < start_idx


def test_manual_rollback_with_missing_image_changes_nothing(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch, loaded=False)
    point(stack.root, 'current', stack.root / 'releases/cand')
    point(stack.root, 'previous', stack.root / 'releases/old')
    called = []
    monkeypatch.setattr(release_model_settings, 'check_rollback', lambda *a: called.append('reader-check'))
    monkeypatch.setattr(release, 'stop_writers', lambda *a: called.append('stop'))
    monkeypatch.setattr(release, 'restore_front', lambda *a: called.append('front'))
    monkeypatch.setattr(release, 'move_pair', lambda *a, **k: called.append('flip'))
    monkeypatch.setattr(release, 'start', lambda *a: called.append('start'))
    with pytest.raises(ValueError, match=r'^ROLLBACK_IMAGE_NOT_LOADED: gateway$'):
        release.rollback(stack.host, 'manual')
    assert stack.pointers() == ('cand', 'old')
    assert called == [] and stack.events == [] and stack.started == []


def test_manual_rollback_checks_n15_reader_before_stop_and_pointer_swap(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    point(stack.root, 'current', stack.root / 'releases/cand')
    point(stack.root, 'previous', stack.root / 'releases/old')
    events = []
    monkeypatch.setattr(release_model_settings, 'check_rollback', lambda *args: events.append('reader-check'))
    monkeypatch.setattr(release, 'stop_writers', lambda *args: events.append('stop'))
    move = release.move_pair
    monkeypatch.setattr(release, 'move_pair', lambda *args, **kwargs: events.append('flip') or move(*args, **kwargs))
    monkeypatch.setattr(release, 'start', lambda *args: events.append('start'))
    release.rollback(stack.host, 'manual')
    assert stack.pointers() == ('old', 'cand')
    assert events.index('reader-check') < events.index('stop') < events.index('flip') < events.index('start')


THOROUGH_DIFFERENCE = [{'role': 'executor/executor.thorough', 'consumer': 'phone executor (N15 image Mobilerun YAML)',
                        'saved': {'base_url': 'https://saved-provider.invalid/v1', 'model_id': 'glm-5.3-flash'},
                        'effective': {'base_url': 'https://api.siliconflow.cn/v1', 'model_id': 'zai-org/GLM-5.3-Flash'}}]


def model_difference_stack(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    point(stack.root, 'current', stack.root / 'releases/cand')
    point(stack.root, 'previous', stack.root / 'releases/old')
    stack.host.config.update(owner={'principal_id': 'owner', 'device_id': 'phone'})

    def check(host, source, target, receipt):
        receipt['model_settings_rollback'] = {'differences': THOROUGH_DIFFERENCE}
        return THOROUGH_DIFFERENCE
    monkeypatch.setattr(release_model_settings, 'check_rollback', check)
    return stack


def test_manual_rollback_shows_model_differences_and_needs_the_owner_ok_first(tmp_path, monkeypatch):
    """N16-DELTA-D-RR3-P0-02: a non-emergency manual rollback stops before any change until the owner approves."""
    stack = model_difference_stack(tmp_path, monkeypatch)
    with pytest.raises(RuntimeError, match='MODEL_SETTINGS_ROLLBACK_OWNER_OK_REQUIRED') as refused:
        release.rollback(stack.host, 'manual')
    assert 'executor/executor.thorough' in str(refused.value) and 'zai-org/GLM-5.3-Flash' in str(refused.value)
    assert stack.pointers() == ('cand', 'old') and stack.events == [] and stack.started == []
    digest = release_model_settings.differences_digest(THOROUGH_DIFFERENCE)
    receipt = release.rollback(stack.host, 'manual', model_differences_ok=digest)
    assert stack.pointers() == ('old', 'cand') and receipt['model_settings_rollback']['differences'] == THOROUGH_DIFFERENCE
    notice = json.loads((stack.host.state / 'notices' / 'rollback-model-differences-cand.json').read_text())
    assert 'executor/executor.thorough' in notice['text'] and notice['system_event']['differences'] == THOROUGH_DIFFERENCE


@pytest.mark.parametrize('reason', ['manual_emergency', 'release-id-immediate', 'owner_request'])
def test_availability_rollbacks_are_never_blocked_by_model_differences(tmp_path, monkeypatch, reason):
    stack = model_difference_stack(tmp_path, monkeypatch)
    receipt = release.rollback(stack.host, reason)
    assert stack.pointers() == ('old', 'cand') and stack.started == ['old']
    assert receipt['model_settings_rollback']['differences'] == THOROUGH_DIFFERENCE
    assert (stack.host.state / 'notices' / 'rollback-model-differences-cand.json').is_file()


def test_rollback_check_feeds_the_recorded_target_consumers_to_the_verifier(tmp_path, monkeypatch):
    source, target = tmp_path / 'n16', tmp_path / 'n15'
    (source / 'deploy/cloud').mkdir(parents=True)
    (source / 'deploy/cloud/model-settings-migrate.ts').write_text('fixture')
    (source / '.release').mkdir()
    consumers = {'phone': {'profiles': {'thorough': {'model': 'zai-org/GLM-5.3-Flash'}}}, 'config': {'tts': {'voice': 'longanlingxin'}}}
    calls = []

    def run(args, **options):
        calls.append((args, options['input']))
        return SimpleNamespace(stdout=json.dumps({'reader_projection_version': 1, 'differences': THOROUGH_DIFFERENCE if options['input'] else []}))
    monkeypatch.setattr(release_model_settings.subprocess, 'run', lambda *args, **options: None)
    host = SimpleNamespace(suffix='', runner=lambda release: run,
                           definition=lambda release: {'services': {'gateway': {'image': IMAGE['gateway']}}})
    release_model_settings.consumers_record(source).write_text(json.dumps({'previous_release': str(tmp_path / 'other'), **consumers}))
    assert release_model_settings.check_rollback(host, source, target, {}) == []
    assert '--consumers-stdin' not in calls[-1][0] and calls[-1][1] == ''
    release_model_settings.consumers_record(source).write_text(json.dumps({'previous_release': str(target), **consumers}))
    receipt = {}
    assert release_model_settings.check_rollback(host, source, target, receipt) == THOROUGH_DIFFERENCE
    assert '--consumers-stdin' in calls[-1][0] and json.loads(calls[-1][1]) == consumers
    assert receipt['model_settings_rollback']['differences'] == THOROUGH_DIFFERENCE


def test_watchdog_rollback_checks_n15_reader_before_stop_and_pointer_swap(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    candidate, previous = stack.root / 'releases/cand', stack.root / 'releases/old'
    point(stack.root, 'current', candidate)
    point(stack.root, 'previous', previous)
    record = {'schema': 2, 'release_id': 'watchdogfixture', 'root': str(stack.root),
              'candidate_release': str(candidate), 'previous_release': str(previous), 'project': 'paios',
              'profile': 'production', 'profiles': ['production'], 'services': [{'service': 'gateway', 'variable': 'PAIOS_GATEWAY_IMAGE',
                'candidate': IMAGE['gateway'], 'previous': IMAGE['gateway']}],
              'previous_compose': str(previous / '.release/watchdog-watchdogfixture.compose.json'),
              'previous_compose_sha256': 'a' * 64}
    Path(record['previous_compose']).write_text(json.dumps({'services': {'gateway': {'image': IMAGE['gateway']}}}))
    watchdog_root = tmp_path / 'watchdog'
    watchdog_root.mkdir()
    watchdog_platform.atomic_json(watchdog_root / 'release.json', record)
    events = []
    monkeypatch.setattr(release_migrations, 'projection', lambda path: {'enabled': True})
    monkeypatch.setattr(release_model_settings, 'check_rollback', lambda *args: events.append('reader-check'))
    monkeypatch.setattr(release.release_compose, 'stop_writers', lambda *args, **kwargs: events.append('stop'))
    monkeypatch.setattr(release_migrations, 'project_rollback', lambda *args: events.append('project'))
    monkeypatch.setattr(watchdog_platform, 'restore_front', lambda *args: events.append('front'))
    move = watchdog_platform.move_pair
    monkeypatch.setattr(watchdog_platform, 'move_pair', lambda *args, **kwargs: events.append('flip') or move(*args, **kwargs))
    monkeypatch.setattr(watchdog_platform, 'retire_newer_transport', lambda *args: events.append('retire'))
    class ExecBoundary(Exception):
        pass
    def execvpe(*args):
        events.append('start')
        raise ExecBoundary
    monkeypatch.setattr(watchdog_platform.os, 'execvpe', execvpe)
    platform = watchdog_platform.Platform(watchdog_root)
    with open(tmp_path / 'watchdog.lock', 'a') as lock, pytest.raises(ExecBoundary):
        platform.lock = lock
        platform.rollback(record)
    assert stack.pointers() == ('old', 'cand')
    assert events.index('reader-check') < events.index('stop') < events.index('project')
    assert events.index('project') < events.index('front') < events.index('flip') < events.index('start')


def test_notice_and_watchdog_record_work_without_owner(tmp_path, monkeypatch):
    host = release.Host({'stage': 'production', 'root': str(tmp_path), 'project': 'paios-fresh',
                         'profiles': ['single-host'], 'timing': str(tmp_path / 'timing.json')})
    host.state = tmp_path / 'state'
    host.state.mkdir()
    release.notice(host, 'release-shipped', 'r-1', 'done', commit='a' * 40)
    assert not list((host.state / 'notices').glob('*.json')) if (host.state / 'notices').exists() else True
    events = [json.loads(line) for line in (host.state / 'events.jsonl').read_text().splitlines()]
    assert events[-1]['event'] == 'notice_skipped_no_owner' and events[-1]['release_id'] == 'r-1'
    seen = []
    monkeypatch.setattr(release.subprocess, 'run', lambda cmd, **kw: seen.append(cmd))
    with (host.state / 'release.lock').open('a') as lock:
        release.watchdog_record(host, lock, 'prepare', 'r-1', tmp_path / 'cand', tmp_path / 'prev')
    assert '--principal-id' not in seen[0] and '--device-id' not in seen[0]
    assert seen[0][-2:] == ['--compose-profile', 'single-host']


def test_operators_get_busy_while_the_release_lock_is_held_and_the_agent_queues(tmp_path):
    host = release.Host({'stage': 'staging', 'root': str(tmp_path), 'project': 'p', 'profiles': ['staging']})
    host.state = tmp_path
    with open(tmp_path / 'release.lock', 'a') as holder:
        fcntl.flock(holder, fcntl.LOCK_EX)
        with pytest.raises(SystemExit) as busy:
            with host.locked():
                pass
        assert busy.value.code == release.BUSY
    with host.locked(wait=True) as lock:
        assert os.fstat(lock.fileno()).st_ino == (tmp_path / 'release.lock').stat().st_ino


def test_staging_failure_keeps_the_last_accepted_release_as_current(tmp_path, monkeypatch):
    stack = Stack(tmp_path, monkeypatch)
    cand = stack.root / 'releases/cand'
    release_build.write(cand / '.release/build.json', {'commit': 'c' * 40, 'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    release_build.write(cand / '.release/source.json', {'commit': 'c' * 40})
    settings = tmp_path / 'settings.json'
    settings.write_text(json.dumps({'lock': str(tmp_path / 'snap.lock'), 'evidence': str(tmp_path)}))
    stack.host.config.update(snapshot_settings=str(settings))
    import staging_snapshot_restore
    monkeypatch.setattr(staging_snapshot_restore, 'restore', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('regression failed')))
    with pytest.raises(RuntimeError):
        release.stage(stack.host, cand, tmp_path / 'snapshot-20261020T000000Z.age', None)
    assert stack.pointers()[0] == 'old'
    monkeypatch.setattr(staging_snapshot_restore, 'restore', lambda *a, **k: None)
    (tmp_path / 'snapshot-20261020T000000Z.json').write_text(json.dumps({'regression_passed': True, 'snapshot': 's', 'window_hours': 0,
        'candidate_images': {k: IMAGE[k] for k in ('gateway', 'hermes', 'workshop')}}))
    release_build.write(cand / '.release/suites.json', {'passed': True, 'images': {k: IMAGE[k] for k in ('gateway', 'hermes')}})
    release.stage(stack.host, cand, tmp_path / 'snapshot-20261020T000000Z.age', None)
    assert stack.pointers() == ('cand', 'old')


def test_repair_base_is_what_production_last_published_not_the_build_hosts_staging(tmp_path):
    exchange, requests = tmp_path / 'exchange', tmp_path / 'requests'
    exchange.mkdir()
    requests.mkdir()
    (exchange / 'production.json').write_text(json.dumps({'commit': 'p' * 40, 'release': 'pppppppp', 'images': {}}))
    host = release.Host({'stage': 'staging', 'root': str(tmp_path), 'project': 'p', 'profiles': ['staging'],
                         'exchange': str(exchange), 'requests': str(requests)})
    host.state = tmp_path
    assert release.cmd_requests(host, None) == 0
    assert json.loads((requests / 'base.json').read_text())['commit'] == 'p' * 40




@pytest.mark.parametrize('interrupted_at', ['commit', 'build', 'suites', 'staging', 'export'])
def test_interrupted_request_resumes_its_commit_and_completed_receipts(tmp_path, repo, monkeypatch, interrupted_at):
    (repo.work / 'integrations/tool.py').write_text('x = 4\n')
    git(repo.work, 'commit', '-q', '-am', 'repair')
    request = tmp_path / 'requests/0123456789ab'
    request.mkdir(parents=True)
    (request / 'candidate.patch').write_text(git(repo.work, 'format-patch', '--binary', '--stdout', repo.base + '..HEAD') + '\n')
    (request / 'request.json').write_text(json.dumps({'request_id': request.name, 'base': repo.base}))
    old, _ = release_source.materialize(repo.bare, repo.base, repo.releases)
    release_build.write(old / '.release/suites.json', {'passed': True, 'suites': {}})
    point(tmp_path, 'current', old)
    host = release.Host({'stage': 'staging', 'root': str(tmp_path), 'project': 'p', 'profiles': ['staging'],
                         'repo': str(repo.bare), 'requests': str(request.parent), 'exchange': str(tmp_path / 'exchange')})
    host.state = tmp_path
    (tmp_path / 'exchange').mkdir()
    release_build.write(tmp_path / 'exchange/production.json', {'commit': repo.base})
    monkeypatch.setattr(release.release_parity, 'ensure', lambda selected, lock: {'commit': repo.base})
    monkeypatch.setattr(host, 'refresh_base', lambda: None)
    monkeypatch.setattr(host, 'model_source', lambda: 'fixture-models')
    calls = {name: 0 for name in ('commit', 'build', 'suites', 'staging', 'export')}
    interrupted = False
    def interrupt(name):
        nonlocal interrupted
        calls[name] += 1
        if name == interrupted_at and not interrupted:
            interrupted = True
            raise KeyboardInterrupt()
    apply_patch = release_source.apply_patch
    def apply(*args):
        commit = apply_patch(*args)
        interrupt('commit')
        return commit
    def build(config, target):
        interrupt('build')
        release_build.write(target / '.release/build.json', {'images': {r: {'id': IMAGE[r]} for r in IMAGE}})
    def suites(config, target, baseline, *, model_source):
        assert model_source == 'fixture-models'
        interrupt('suites')
        value = {'passed': True, 'suites': {}}
        release_build.write(target / '.release/suites.json', value)
        return value
    def stage(selected, target, snapshot, lock):
        assert selected.release('current') == old
        selected.flip(target)
        interrupt('staging')
        value = {'commit': host.commit(target), 'images': IMAGE}
        release_build.write(target / '.release/accepted.json', value)
        return value
    def export(config, target, result, summary):
        package = Path(config['exchange']) / 'candidates' / request.name
        package.mkdir(parents=True)
        release_build.write(package / 'manifest.json', {'base': result['base'], 'commit': result['commit'],
                                                        'delta_bytes': 12, 'reused_bytes': 34})
        interrupt('export')
        return {'package': str(package), 'delta_bytes': 12, 'reused_bytes': 34}
    monkeypatch.setattr(release_build, 'build', build)
    monkeypatch.setattr(release_source, 'apply_patch', apply)
    monkeypatch.setattr(release_build, 'suites', suites)
    monkeypatch.setattr(release, 'stage', stage)
    monkeypatch.setattr(release.release_transfer, 'export', export)
    with pytest.raises(KeyboardInterrupt):
        release.candidate(host, request)
    pending = json.loads((request / 'result.json').read_text())
    assert 'finished_at' not in pending and 'failure' not in pending
    commit = git(repo.bare, 'rev-parse', 'refs/paios/candidates/' + request.name)
    if interrupted_at == 'build':
        assert 'build' not in pending['steps'] and not (repo.releases / commit[:8] / '.release/build.json').exists()
    monkeypatch.setattr(release_source, 'apply_patch', lambda *a: pytest.fail('must reuse the committed request'))
    if interrupted_at != 'commit':
        monkeypatch.setattr(release_source, 'materialize', lambda *a, **k: pytest.fail('must reuse its release directory'))
    assert release.cmd_requests(host, None) == 0
    completed = json.loads((request / 'result.json').read_text())
    assert completed['commit'] == commit and completed['started_at'] == pending['started_at']
    assert completed['finished_at'] and completed['ready_for_production']
    assert completed['transfer']['delta_bytes'] == 12
    assert calls == {name: 2 if name == interrupted_at and name not in ('commit', 'export') else 1 for name in calls}
    assert release.cmd_requests(host, None) == 0
    assert calls == {name: 2 if name == interrupted_at and name not in ('commit', 'export') else 1 for name in calls}


def test_native_producer_is_content_addressed_and_shared_by_every_release(tmp_path):
    """Two releases render the locked base from one tree-named native checkout; the export runs once."""
    upstream = Path(os.environ.get('PAIOS_NATIVE_SOURCE_TEST_ROOT', '/nonexistent')) / 'Dockerfile'
    if not upstream.is_file():
        pytest.skip('locked Hermes source is not available')
    bin_dir, calls = tmp_path / 'bin', tmp_path / 'node-calls.jsonl'
    bin_dir.mkdir()
    (bin_dir / 'node').write_text(f'''#!{sys.executable}
import json, os, shutil, sys
args = sys.argv[1:]
open({str(calls)!r}, 'a').write(json.dumps({{'args': args, 'optional_locks': os.environ.get('GIT_OPTIONAL_LOCKS')}}) + '\\n')
if '--keep' in args:
    target = args[args.index('--keep') + 1]
    os.mkdir(target)
    shutil.copyfile({str(upstream)!r}, os.path.join(target, 'Dockerfile'))
''')
    (bin_dir / 'node').chmod(0o755)
    tree = json.loads((ROOT / 'integrations/hermes/personal_aios/producer.lock.json').read_text())['result_tree']
    native = tmp_path / 'native'
    env = dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}', PAIOS_HERMES_NATIVE_ROOT=str(native),
               PAIOS_PUBLIC_API_URL='https://bj.example.invalid:9443', PAIOS_LEGACY_PUBLIC_API_URLS='')
    for name in ('one', 'two'):
        root = tmp_path / name
        for relative in ('deploy/cloud/prepare-build.py', 'deploy/cloud/release_migrations.py', 'deploy/cloud/staging_config.py', 'deploy/cloud/cloud.json', 'deploy/cloud/front.conf.in',
                         'deploy/cloud/paios_roaming_guard.js.in', 'deploy/cloud/paios-staging-snapshot.timer',
                         'integrations/hermes/personal_aios/producer.lock.json'):
            (root / relative).parent.mkdir(parents=True, exist_ok=True)
            (root / relative).write_bytes((ROOT / relative).read_bytes())
        subprocess.run([sys.executable, str(root / 'deploy/cloud/prepare-build.py')], env=env, check=True, capture_output=True)
        assert (root / 'deploy/cloud/.build/hermes').resolve() == (native / tree).resolve()
    rows = [json.loads(line) for line in calls.read_text().splitlines()]
    assert sum('--keep' in row['args'] for row in rows) == 1
    assert all(row['optional_locks'] == '0' for row in rows if '--check-running' in row['args'])
    assert not (native / (tree + '.partial')).exists()


@pytest.mark.parametrize('collision,current_inventory', [(True, False), (False, False), (True, True)])
def test_snapshot_preserves_same_name_local_skill_before_staging_volume_changes(tmp_path, monkeypatch, collision, current_inventory):
    from contextlib import nullcontext
    from datetime import datetime, timezone
    import staging_snapshot_restore as restore
    import staging_snapshot_data as snapshot_data
    integration = ROOT / 'integrations/hermes/personal_aios'
    snapshot_home = tmp_path / 'production-snapshot'
    skill = snapshot_home / 'skills/errands' / ('cloud-phone' if collision else 'learned-method') / 'SKILL.md'
    skill.parent.mkdir(parents=True)
    skill.write_text((integration / 'errands/cloud-phone/SKILL.md').read_text().replace(
        'name: cloud-phone', 'name: cloud-phone' if collision else 'name: learned-method') +
        '\nLoad the categorized path; accept restore only at phone_status stage=ready, installing is busy.\n')
    gates = []
    inventory_file = None
    if current_inventory:
        import release_inventory
        fresh = tmp_path / 'current-home'
        (fresh / 'skills').mkdir(parents=True)
        (fresh / 'config.yaml').write_text('mcp_servers: {}\n')
        inventory_file = tmp_path / 'current-inventory.tar.gz'
        release_inventory.pack(fresh, inventory_file)
        monkeypatch.setenv('PAIOS_STAGE', 'staging')
        monkeypatch.setattr(os, 'chown', lambda *args: None)
    class Fixture:
        definition = {'services': {'hermes-staging': {'image': 'fixture-candidate-hermes'}}}
        def __init__(self, *args, **kwargs):
            pass
        def maintenance(self, held=None):
            return nullcontext()
        def tools(self, args, work, **options):
            if len(args) > 1 and args[1].endswith('/release_inventory.py'):
                import release_inventory
                release_inventory.install(work / 'inventory.tar.gz', work / 'current-inventory')
            if options.get('entrypoint'):
                assert options['image'] == 'fixture-candidate-hermes'
                script = args[1].replace("'/work/data/hermes-home/skills'", repr(str(work / 'data/hermes-home/skills')))
                script = script.replace("'/opt/paios/integrations/hermes/personal_aios'", repr(str(integration)))
                # Execute the exact staging gate with real native discovery, replacing Docker only.
                exec(compile(script, '<staging-skill-gate>', 'exec'), {})
                gates.append('passed')
        def volume(self, name):
            raise RuntimeError('volume_boundary')
    def decrypt(snapshot, identity, work):
        snapshot_data.copy_tree(snapshot_home, work / 'data/hermes-home', hermes=True)
        (work / 'data/core-profile').mkdir(parents=True)
        (work / 'manifest.json').write_text(json.dumps({'schema': 'paios.staging-snapshot.v1',
            'window_hours': 0, 'consistency': 'all-application-writers-stopped',
            'as_of': datetime.now(timezone.utc).isoformat()}))
    monkeypatch.setattr(restore, 'Stack', Fixture)
    monkeypatch.setattr(restore, 'preflight', lambda *args: None)
    monkeypatch.setattr(restore, 'decrypt', decrypt)
    envelope = tmp_path / 'snapshot-20261020T031800Z.age'
    envelope.touch()
    settings = {'evidence': str(tmp_path / 'evidence'), 'scratch': str(tmp_path), 'identity_file': 'fixture'}
    saved = skill.read_bytes()
    with pytest.raises(RuntimeError, match='volume_boundary'):
        restore.restore(settings, envelope, True, inventory=inventory_file)
    assert gates == []  # Namespaced image skills need no local-name collision gate.
    assert skill.read_bytes() == saved


def test_suite_models_use_the_compose_declared_source_and_runtime_target(tmp_path, monkeypatch):
    host = release.Host({'root': str(tmp_path), 'stage': 'staging'})
    monkeypatch.setattr(host, 'release', lambda name: tmp_path)
    definition = {'services': {'gateway-staging': {'environment': {'PAIOS_MODEL_ROOT': '/actual/models'},
        'volumes': [{'type': 'volume', 'source': 'assets', 'target': '/actual/models'}]}},
        'volumes': {'assets': {'name': 'stack-retained-assets'}}}
    monkeypatch.setattr(host, 'definition', lambda root: definition)
    assert host.model_source() == 'stack-retained-assets'

@pytest.mark.parametrize('builder_url', ['', 'https://builder.invalid'])
def test_switch_and_manual_rollback_keep_configured_workshop_client(tmp_path, monkeypatch, builder_url):
    runner = release.Host.runner
    stack = Stack(tmp_path, monkeypatch)
    env = stack.root / 'releases/old/.release/env'
    env.write_text(env.read_text() + f'PAIOS_BUILDER_URL={builder_url}\n')
    calls = []
    monkeypatch.setattr(release.Host, 'runner', runner)
    monkeypatch.setattr(subprocess, 'run', lambda command, **kw: calls.append(command))
    monkeypatch.setattr(release, 'start', lambda host, target, run, receipt, **kwargs: run(['up', '-d', 'hermes']))
    with (tmp_path / 'lock').open('a') as lock:
        release.switch(stack.host, stack.root / 'releases/cand', lock)
    release.rollback(stack.host, 'manual')
    for name in ('cand', 'old'):
        command = next(c for c in calls if str(stack.root / f'releases/{name}/deploy/cloud/compose.yaml') in c)
        files = [command[i + 1] for i, arg in enumerate(command) if arg == '-f']
        expected = [str(stack.root / f'releases/{name}/deploy/cloud/compose.yaml')]
        if builder_url:
            expected.append(str(stack.root / f'releases/{name}/deploy/cloud/compose.workshop-client.yaml'))
        assert files == expected
    overlay = (ROOT / 'deploy/cloud/compose.workshop-client.yaml').read_text()
    assert 'PAIOS_BUILDER_URL:' in overlay and '/run/secrets/workshop-builder.key:ro' in overlay
    assert 'PAIOS_BUILDER_CA_FILE' not in overlay and '/run/secrets/workshop-builder.crt' not in overlay


@pytest.mark.parametrize('location', ['temporary', 'containerd', 'buildkit'])
@pytest.mark.parametrize('phase', ['before', 'during'])
@pytest.mark.parametrize('guard_bytes,available', [(4_000_000_000, 1_000_000_000), (12_000_000_000, 6_000_000_000)])
def test_build_stops_on_another_write_filesystem(tmp_path, monkeypatch, location, phase, guard_bytes, available):
    release_dir = tmp_path / 'release'
    cloud, state = release_dir / 'deploy/cloud', release_dir / '.release'
    cloud.mkdir(parents=True)
    state.mkdir()
    roots = {name: tmp_path / name for name in ('temporary', 'containerd', 'buildkit')}
    for path in roots.values():
        path.mkdir()
    marker = release_dir / 'started'
    script = cloud / 'build.sh'
    script.write_text('#!/bin/sh\ntouch ../../started\nsleep 1\nprintf "{}" >../../.release/image-build.json\n')
    script.chmod(0o755)
    monkeypatch.setattr(release_source, 'verify', lambda *args: {'commit': 'a' * 40})
    monkeypatch.setattr(release_build, 'image_id', lambda tag: 'sha256:' + 'b' * 64)
    # The Docker/BuildKit discovery boundary supplies actual paths; the monitor owns device accounting.
    monkeypatch.setattr(release_build, 'build_write_paths',
                        lambda *args: list(roots.values()), raising=False)
    monkeypatch.setattr(release_build, 'ensure_builder', lambda builder, **kwargs: None, raising=False)
    original_stat = os.stat
    def stat_path(path, *args, **kwargs):
        value = original_stat(path, *args, **kwargs)
        if Path(path) in roots.values():
            fields = list(value)
            fields[2] = 100 + list(roots.values()).index(Path(path))
            return os.stat_result(fields)
        return value
    monkeypatch.setattr(os, 'stat', stat_path)
    def usage(path):
        crossed = phase == 'before' or marker.exists()
        free = available if Path(path) == roots[location] and crossed else 20_000_000_000
        return SimpleNamespace(free=free)
    monkeypatch.setattr(release_build.shutil, 'disk_usage', usage)
    config = {'repo': str(tmp_path), 'build_public_env': {}, 'native_root': str(tmp_path / 'native'),
              'disk_guard_bytes': guard_bytes}
    with pytest.raises(RuntimeError, match='^DISK_GUARD$'):
        release_build.build(config, release_dir)
    assert marker.exists() == (phase == 'during'), 'a low filesystem must refuse launch or stop the owned process'
    assert not (state / 'build.json').exists(), 'a disk cancellation must never publish build success'


def test_guard_deduplicates_devices_without_lowering_the_release_floor(tmp_path, monkeypatch):
    alias = tmp_path / 'alias'
    alias.symlink_to(tmp_path, target_is_directory=True)
    observations = []
    def usage(path):
        observations.append(path)
        return SimpleNamespace(free=98)
    monkeypatch.setattr(release_build.shutil, 'disk_usage', usage)
    with pytest.raises(RuntimeError, match='^DISK_GUARD$'):
        release_build.guarded(['false'], tmp_path, os.environ.copy(), tmp_path / 'build.log', 99,
                              write_paths=[(alias, 4), (alias / 'future', 80)])
    assert observations == [tmp_path], 'one device, one observation, with the original higher floor'


@pytest.mark.parametrize('guard_bytes,available', [(12_000_000_000, 50_000_000_000), (120_000_000_000, 110_000_000_000)])
def test_build_keeps_the_h_floor_and_any_higher_caller_floor(tmp_path, monkeypatch, guard_bytes, available):
    h = tmp_path / 'h'
    h.mkdir()
    original_stat = os.stat
    def stat_path(path, *args, **kwargs):
        value = original_stat(path, *args, **kwargs)
        if Path(path) == h:
            fields = list(value)
            fields[2] = 100
            return os.stat_result(fields)
        return value
    monkeypatch.setattr(os, 'stat', stat_path)
    monkeypatch.setattr(release_build.shutil, 'disk_usage',
                        lambda path: SimpleNamespace(free=available if Path(path) == h else 200_000_000_000))
    monkeypatch.setattr(release_build, 'build_write_paths', lambda *args: [])
    monkeypatch.setattr(release_build, 'ensure_builder', lambda *args, **kwargs: pytest.fail('must refuse before creating the builder'))
    with pytest.raises(RuntimeError, match='^DISK_GUARD$'):
        release_build.guard_build(['false'], tmp_path, os.environ.copy(), tmp_path / 'build.log', guard_bytes,
                                  write_paths=[(h, 60 * 1024**3 + 35_000_000_000)])


@pytest.mark.parametrize('running', [True, False])
@pytest.mark.parametrize('different_engine', [False, True])
def test_build_storage_discovery_uses_daemon_config_and_selected_builder_mounts(tmp_path, monkeypatch, running, different_engine):
    import build_images
    temp, docker, native, client, cache = [tmp_path / name for name in ('temp', 'docker', 'native', 'client', 'cache')]
    for path in (temp, docker, native, client, cache):
        path.mkdir()
    outputs = {name: str(tmp_path / name) for name in
               ('BUILDX_CPU_PROFILE', 'BUILDX_MEM_PROFILE', 'PAIOS_BUILD_RECEIPT')}
    if running:
        outputs['BUILDX_CONFIG'] = str(tmp_path / 'buildx')
    env = {**os.environ, **outputs, 'TMPDIR': str(temp), 'DOCKER_CONFIG': str(client), 'PAIOS_HERMES_NATIVE_ROOT': str(native)}
    execute, read_bytes = subprocess.run, Path.read_bytes
    def read(path):
        if str(path) == '/proc/123/cmdline':
            return b'/usr/bin/containerd\0--root\0/custom/data\0--state\0/custom/state\0--address\0/custom/containerd.sock\0--config\0/custom/config.toml\0'
        return read_bytes(path)
    monkeypatch.setattr(Path, 'read_bytes', read)
    def boundary(command, **kwargs):
        assert kwargs['env'] == env and kwargs['cwd'] == tmp_path
        if command[0] == sys.executable:
            return execute(command, **kwargs)
        if command == ['docker', 'info', '--format', '{{json .}}']:
            value = {'ID': 'selected-engine', 'DockerRootDir': str(docker), 'Containerd': {'Address': '/custom/containerd.sock'}}
        elif command == ['docker', '--host', 'unix:///custom/docker.sock', 'info', '--format', '{{.ID}}']:
            return SimpleNamespace(stdout=('different-engine' if different_engine else 'selected-engine') + '\n')
        elif command == ['pgrep', '-x', 'containerd']:
            return SimpleNamespace(stdout='123\n')
        elif command[0] == '/usr/bin/containerd':
            assert command == ['/usr/bin/containerd', '--root', '/custom/data', '--state', '/custom/state', '--address', '/custom/containerd.sock', '--config', '/custom/config.toml', 'config', 'dump']
            return SimpleNamespace(stdout='root="/config/data"\nstate="/config/state"\n[grpc]\naddress="/config/containerd.sock"\n')
        elif command[:3] == ['docker', 'buildx', 'ls']:
            value = {'Name': 'selected', 'Driver': 'docker-container', 'Nodes': [{'Name': 'selected0', 'Endpoint': 'unix:///custom/docker.sock'}]}
        elif command[:3] == ['docker', 'container', 'ls']:
            assert not different_engine, 'reject an unbound Engine before looking up its storage'
            return SimpleNamespace(stdout='container-id\n' if running else '')
        elif command[:3] == ['docker', 'container', 'inspect']:
            value = [{'Mounts': [{'Source': str(cache), 'RW': True}, {'Source': '/read-only-input', 'RW': False}]}]
        elif command[:3] == ['docker', 'volume', 'ls']:
            return SimpleNamespace(stdout='state-volume\n')
        elif command[:3] == ['docker', 'volume', 'inspect']:
            value = [{'Mountpoint': str(cache), 'Options': {'type': 'none', 'o': 'bind', 'device': '/custom/bind-cache'}}]
        else:
            raise AssertionError(command)
        return SimpleNamespace(stdout=json.dumps(value))
    monkeypatch.setattr(subprocess, 'run', boundary)
    if different_engine:
        with pytest.raises(ValueError, match='^BUILD_BUILDER_ENGINE_MISMATCH$'):
            release_build.build_write_paths('selected', env, tmp_path)
        return
    paths = set(release_build.build_write_paths('selected', env, tmp_path))
    assert paths == {temp, docker, native, client, cache, Path('/custom/data'), Path('/custom/state'),
                          tmp_path / '.build', Path(outputs.get('BUILDX_CONFIG', str(client / 'buildx'))),
                          *map(Path, outputs.values()),
                          *([] if running else [Path('/custom/bind-cache')])}


@pytest.mark.parametrize('made_by', ['current', 'previous'])
def test_prune_removes_the_owner_declined_keep_snapshot_once_its_release_is_superseded(prune_stack, capsys, made_by):
    """RR13-P2-04: the keep snapshot (keys, some cleared history) lives while the release that made it is current;
    the next release's prune, the existing current+previous retention, removes it."""
    host, native, rows, removed = prune_stack
    host.config['data_reset'] = {'id': 'RQ-102-N15'}
    snapshot = host.lock_path().parent / 'data-reset/keep-snapshot-RQ-102-N15'
    snapshot.mkdir(parents=True, mode=0o700)
    (snapshot / 'keep-snapshot.json').write_text(json.dumps({'release': str(rows[made_by][0].resolve())}))
    release.cmd_prune(host, SimpleNamespace(execute=True))
    result = json.loads(capsys.readouterr().out)
    assert result['keep_snapshot_remove'] == (str(snapshot) if made_by == 'previous' else None)
    assert snapshot.exists() == (made_by == 'current')


def retire(execute, **changes):
    return SimpleNamespace(execute=execute, retire_previous=True, release=['previous'], **changes)


def test_prune_retires_the_previous_release_only_and_drops_its_pointer(prune_stack, capsys):
    """N16-RQ: previous-release retirement uses the same
    retention code. Only the named previous release and the images nothing else uses go; previous points nowhere."""
    host, native, rows, removed = prune_stack
    shared = rows['current'][1]
    (rows['previous'][0] / '.release/build.json').write_text(json.dumps({'images': {
        'hermes': {'id': rows['previous'][1]}, 'gateway': {'id': shared}, 'front': {'id': 'sha256:' + 'f' * 64}}}))
    host.fixture.containers.append({'Id': 'front', 'Name': '/paios-front-1', 'Image': 'sha256:' + 'f' * 64,
                                    'State': {'Running': True}, 'Mounts': []})
    release.cmd_prune(host, retire(False))
    plan = json.loads(capsys.readouterr().out)
    assert [Path(row['release']).name for row in plan['remove']] == ['previous'] and (host.root / 'previous').is_symlink()
    assert plan['remove'][0]['images'] == [rows['previous'][1]] and removed == []
    release.cmd_prune(host, retire(True))
    result = json.loads(capsys.readouterr().out)
    assert result['retire_previous'] == str(rows['previous'][0].resolve())
    assert not (host.root / 'previous').exists() and (host.root / 'current').resolve() == rows['current'][0].resolve()
    assert {p.name for p in host.releases.iterdir()} == {'current', 'seed', 'unused'}  # only the named release
    assert removed == [rows['previous'][1]]  # not current's image, not the running front's image
    assert {p.name for p in native.iterdir()} == {'current', 'seed', 'unused'}
    with pytest.raises(ValueError, match='^RELEASE_PREVIOUS_REQUIRED$'):  # nothing left to retire
        release.cmd_prune(host, retire(True))


def test_prune_never_retires_a_previous_release_an_armed_watchdog_would_roll_back_to(prune_stack, capsys):
    host, native, rows, removed = prune_stack
    contract = host.lock_path().parent / 'release.json'
    contract.write_text(json.dumps({'previous_release': str(rows['previous'][0].resolve())}))
    with pytest.raises(ValueError, match='^RELEASE_WATCHDOG_ARMED_ON_PREVIOUS$'):
        release.cmd_prune(host, retire(True))
    assert (host.root / 'previous').is_symlink() and rows['previous'][0].is_dir() and removed == []


def test_cmd_rollback_recovers_open_watchdog_pointer_intent_and_checks_dual_gateway_ports(tmp_path, monkeypatch, capsys):
    stack = Stack(tmp_path, monkeypatch)
    cand, old = stack.root / 'releases/cand', stack.root / 'releases/old'
    point(stack.root, 'current', cand)
    point(stack.root, 'previous', old)
    pointer_file = stack.root / '.release-pointers.json'
    pointer_file.write_text(json.dumps({
        'schema': 'paios.release-pointers.v1', 'root': str(stack.root.resolve()), 'state': 'intent',
        'generation': 'gen-wd-1', 'before': [str(cand.resolve()), str(old.resolve())],
        'after': [str(old.resolve()), str(cand.resolve())],
        'context': {'operation': 'watchdog', 'release_id': 'drill-1'}}))
    release.cmd_rollback(stack.host, SimpleNamespace(emergency=True, model_differences_ok=None))
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out['to'] == str(old.resolve()) and stack.pointers() == ('old', 'cand')
    assert json.loads(pointer_file.read_text())['state'] == 'done'

    # Interrupted watchdog rollback (pointers already swapped, state='services') finishes forward without reversing.
    point(stack.root, 'current', old)
    point(stack.root, 'previous', cand)
    pointer_file.write_text(json.dumps({
        'schema': 'paios.release-pointers.v1', 'root': str(stack.root.resolve()), 'state': 'services',
        'generation': 'gen-wd-2', 'before': [str(cand.resolve()), str(old.resolve())],
        'after': [str(old.resolve()), str(cand.resolve())],
        'context': {'operation': 'watchdog', 'release_id': 'drill-2'}}))
    stopped = []
    monkeypatch.setattr(release, 'stop_writers', lambda *a: stopped.append(a))
    release.cmd_rollback(stack.host, SimpleNamespace(emergency=True, model_differences_ok=None))
    out2 = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out2['to'] == str(old.resolve()) and stack.pointers() == ('old', 'cand')
    assert stopped == [] and json.loads(pointer_file.read_text())['state'] == 'done'

    # Interrupted manual rollback after pointer swap stays 'services' and retries forward instead of reversing.
    point(stack.root, 'current', cand)
    point(stack.root, 'previous', old)
    real_start = release.start
    monkeypatch.setattr(release, 'start', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('startup boom')))
    with pytest.raises(RuntimeError, match='startup boom'):
        release.cmd_rollback(stack.host, SimpleNamespace(emergency=True, model_differences_ok=None))
    assert stack.pointers() == ('old', 'cand')
    assert json.loads(pointer_file.read_text())['state'] == 'services'
    monkeypatch.setattr(release, 'start', real_start)
    release.cmd_rollback(stack.host, SimpleNamespace(emergency=True, model_differences_ok=None))
    out3 = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out3['to'] == str(old.resolve()) and stack.pointers() == ('old', 'cand')
    assert json.loads(pointer_file.read_text())['state'] == 'done'

    # Non-rollback pending intent (e.g. switch) continues to block manual rollback.
    pointer_file.write_text(json.dumps({
        'schema': 'paios.release-pointers.v1', 'root': str(stack.root.resolve()), 'state': 'services',
        'generation': 'gen-sw-1', 'before': [str(old.resolve()), None],
        'after': [str(cand.resolve()), str(old.resolve())],
        'context': {'operation': 'switch'}}))
    with pytest.raises(RuntimeError, match='RELEASE_POINTER_PAIR_PENDING'):
        release.cmd_rollback(stack.host, SimpleNamespace(emergency=True, model_differences_ok=None))

    # wait_health probes both PAIOS_INTEGRATION_PORT/health and PAIOS_GATEWAY_PORT/healthz.
    probed = []
    release_checks.wait_health(lambda args, **kw: probed.append(args[-1]), attempts=1)
    assert 'PAIOS_INTEGRATION_PORT' in probed[0] and 'PAIOS_GATEWAY_PORT' in probed[0]
