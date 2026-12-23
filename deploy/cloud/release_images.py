"""Image-only source admission. Return Compose changes as service/field/kind rows or raise a named refusal."""
import fnmatch
import json
from pathlib import Path, PurePosixPath
import shlex
import subprocess
from tempfile import TemporaryDirectory

import release_source

RESOURCES = ('mem_limit', 'memswap_limit', 'cpus')


def compose_changes(old, new, allow_remove):
    """Compare raw Compose models, including inactive profiles and shared environment extensions."""
    changes, shared_env = [], []
    before, after = old['services'], new['services']
    for service in sorted(before.keys() | after.keys()):
        if service not in before or service not in after:
            raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: ' + service + '.service')
        a, b = before[service], after[service]
        for field in sorted(a.keys() | b.keys()):
            if a.get(field) == b.get(field):
                continue
            if field == 'environment':
                left, right = (dict(item.split('=', 1) if '=' in item else (item, None) for item in env)
                               if isinstance(env, list) else env for env in (a.get(field) or {}, b.get(field) or {}))
                shared_env.extend((name, name in left, left.get(name), name in right, right.get(name))
                                  for name in left.keys() | right.keys()
                                  if name not in left or name not in right or left[name] != right[name])
            elif field == 'volumes':
                left, right = (dict(volume_entry(mount) for mount in model.get(field) or []) for model in (a, b))
                if [name for name in left if name in right] != [name for name in right if name in left]:
                    raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: ' + service + '.volumes')
            elif field in RESOURCES:
                left, right = ({'': model[field]} if field in model else {} for model in (a, b))
            elif field == 'init':
                changes.append({'service': service, 'field': field, 'kind': 'changed'})
                continue
            else:
                raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: ' + service + '.' + field)
            for name in sorted(left.keys() | right.keys()):
                if name in left and name in right and left[name] == right[name]:
                    continue
                path = service + '.' + field + ('.' + name if name else '')
                if ((name not in right or field == 'volumes' and name in left) and path not in allow_remove
                        or field == 'volumes' and name in right and not right[name][1]):
                    raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: ' + path)
                kind = 'removed' if name not in right else 'changed' if name in left else 'added'
                changes.append({'service': service, 'field': path.split('.', 1)[1], 'kind': kind})
    for field in sorted((old.keys() | new.keys()) - {'services'}):
        a, b = old.get(field), new.get(field)
        if a == b:
            continue
        if field.startswith('x-') and isinstance(a, dict) and isinstance(b, dict) and all(
                (name, name in a, a.get(name), name in b, b.get(name)) in shared_env
                for name in a.keys() | b.keys() if name not in a or name not in b or a[name] != b[name]):
            continue
        raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: compose.' + field)
    return changes


def volume_entry(mount):
    if isinstance(mount, dict):
        return mount['target'], (mount, mount.get('read_only') is True)
    prefix, _, suffix = mount.rpartition(':')
    options = suffix.split(',')
    if set(options) <= {'ro', 'rw', 'z', 'Z', 'nocopy', 'cached', 'delegated', 'consistent', 'rprivate',
                        'private', 'rshared', 'shared', 'rslave', 'slave'}:
        return prefix.rpartition(':')[2] or prefix, (mount, 'ro' in options)
    return suffix or mount, (mount, False)


def source_changes(repo, bundle, base, commit, roles, accept_source, allow_remove, compose, env_changed):
    """Verify the bundle and classify its Git delta in a disposable object store, without changing host state."""
    from build_images import instructions

    bundle = Path(bundle).resolve()
    cloud = 'deploy/cloud/'
    compose_path = cloud + 'compose.yaml'
    explicit = {name if name.startswith(cloud) else cloud + name for name in accept_source}
    with TemporaryDirectory(prefix='paios-release-images-') as view:
        subprocess.run(['git', 'clone', '-q', '--mirror', '--shared', '--', str(Path(repo).resolve()), view],
                       capture_output=True, check=True)
        release_source.fetch(view, bundle)
        git = lambda *args: release_source.git(view, *args, text=True)
        git('merge-base', '--is-ancestor', base, commit)
        paths = git('diff', '--name-only', '-z', '--no-renames', base, commit, '--', cloud).split('\0')[:-1]
        copied = []
        for role in roles:
            lines = instructions(git('show', commit + ':' + cloud + 'Dockerfile.' + role))
            if role == 'hermes':
                lines = lines[lines.index('FROM paios-hermes-base:locked') + 1:]
            for line in lines:
                if line.startswith('COPY ') and '--from=' not in line:
                    copied.extend(PurePosixPath(word).parts for word in shlex.split(line)[1:-1] if not word.startswith('--'))
        changes = []
        check_resolved = env_changed
        for path in sorted(paths):
            parts = PurePosixPath(path).parts
            if path != compose_path and any(len(parts) >= len(source) and
                   all(fnmatch.fnmatchcase(p, s) for p, s in zip(parts, source))
                   for source in copied) and git('ls-tree', commit, '--', path):
                continue
            if path in (cloud + 'cloud.json', compose_path) and not git(
                    'diff', '--summary', '--no-renames', base, commit, '--', path):
                old, new = (git('show', version + ':' + path) for version in (base, commit))
                if path == compose_path:
                    changes.extend(compose_changes(compose(old), compose(new), allow_remove))
                    check_resolved = True
                    continue
                try:
                    a, b = json.loads(old), json.loads(new)
                except json.JSONDecodeError:
                    a = b = None
                if isinstance(a, dict) and isinstance(b, dict) and isinstance(b.get('capability_packages'), dict):
                    previous, candidate = a.pop('capability_packages', None), b.pop('capability_packages')
                    if a == b and previous != candidate:
                        changes.append({'service': 'cloud', 'field': 'capability_packages', 'kind': 'changed'})
                        continue
            if path != compose_path and path in explicit:
                continue
            if path == compose_path:
                raise ValueError('IMAGES_MODE_CHANGE_NOT_ALLOWED: compose.file')
            raise ValueError('IMAGES_MODE_SOURCE_NOT_ALLOWED: ' + path)
        if check_resolved:
            old, new = (git('show', version + ':' + compose_path) for version in (base, commit))
            compose_changes(compose(old, raw=False),
                            compose(new, raw=False, candidate_env_file=Path(view) / 'candidate.env'), allow_remove)
    return changes
