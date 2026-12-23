"""Namespace launcher. The package sees no owner files, keys or host network."""
import argparse
import json
import os
from pathlib import Path
import subprocess

from trace import require_drop_identity, trace


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('package', type=Path)
    parser.add_argument('scratch', type=Path)
    parser.add_argument('sdk', type=Path)
    parser.add_argument('command', type=json.loads)
    parser.add_argument('dependencies', nargs='?')
    parser.add_argument('canaries', nargs='?', type=json.loads, default={})
    parser.add_argument('--drop-uid', type=int)
    parser.add_argument('--drop-gid', type=int)
    args = parser.parse_args()
    package, scratch, sdk = args.package, args.scratch, args.sdk
    command, canaries = args.command, args.canaries
    dependencies = Path(args.dependencies) if args.dependencies else None
    drop_uid, drop_gid = args.drop_uid, args.drop_gid
    if drop_uid is not None or drop_gid is not None:
        require_drop_identity(drop_uid, drop_gid)
        os.umask(0o022)
    root = scratch / 'root'
    root.mkdir()

    def mount(*args):
        subprocess.run(['/usr/bin/mount', *map(str, args)], check=True, stdout=subprocess.DEVNULL)

    def bind(source, target):
        target = root / target.lstrip('/')
        if source.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.touch()
        mount('--rbind', source, target)
        mount('-o', 'remount,bind,ro,nosuid' + (',dev' if str(source).startswith('/dev/') else ',nodev'), target)

    mount('--make-rprivate', '/')
    mount('-t', 'tmpfs', '-o', 'size=128m,mode=0755,nosuid,nodev', 'tmpfs', root)
    for path in ('/usr', '/lib', '/lib64', '/bin'):
        if Path(path).exists():
            bind(Path(path), path)
    bind(package, '/package')
    bind(sdk, '/opt/yimi/capability')
    if dependencies:
        bind(dependencies, '/opt/deps')
    if command[0] == 'node':
        import shutil
        bind(Path(shutil.which('node')).resolve().parent.parent, '/opt/node')
    for device in ('null', 'urandom'):
        bind(Path('/dev') / device, '/dev/' + device)
    # No proc mount inside the chroot: neither parent fds nor its root are reachable.
    (root / 'work').mkdir()
    fixture = json.loads((scratch / 'fixtures.json').read_text())
    import base64
    for name, value in fixture.items():
        destination = root / 'work' / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(base64.b64decode(value['base64']) if isinstance(value, dict) else value.encode())
    if drop_uid is not None:
        work = root / 'work'
        os.chown(work, drop_uid, drop_gid)
        for path in work.rglob('*'):
            os.chown(path, drop_uid, drop_gid)
    secret_env = {}
    if canaries:
        (root / 'run/secrets').mkdir(parents=True)
    for index, (name, secret) in enumerate(canaries.items()):
        file = root / 'run/secrets' / ('credential-canary-' + str(index))
        file.write_text(secret)
        if drop_uid is not None:
            file.chmod(0o444)
        secret_env[name] = '/run/secrets/' + file.name
    audit_path = scratch / 'audit.json'
    status = trace(command, root, audit_path, secret_env, drop_uid=drop_uid, drop_gid=drop_gid)
    audit = json.loads(audit_path.read_text())
    artifacts = [path for path in (root / 'work').rglob('*')
                 if path.is_file() and not path.is_symlink() and path.stat().st_size <= 1048576]
    audit['artifacts'] = {path.relative_to(root / 'work').as_posix(): base64.b64encode(path.read_bytes()).decode()
                          for path in artifacts[:16]}
    audit_path.write_text(json.dumps(audit))
    raise SystemExit(status if status >= 0 else 1)


if __name__ == '__main__':
    main()
