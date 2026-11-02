"""A stand-in for the release kit backup command with write-once copy and read-only verify operations."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tarfile
from datetime import datetime, timezone
from urllib.request import Request, urlopen


def digest(path):
    value = hashlib.sha256()
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            value.update(chunk)
    return value.hexdigest()


def counted(path):
    files = size = 0
    for directory, _, names in os.walk(path) if os.path.isdir(path) else [(os.path.dirname(path), [], [os.path.basename(path)])]:
        for name in names:
            info = os.lstat(os.path.join(directory, name))
            assert stat.S_ISREG(info.st_mode)
            files += 1; size += info.st_size
    return files, size


def cold_bytes(access, path):
    if 'directory' in access:
        return Path(access['directory'], path).read_bytes()
    credential = access['username'] + ':' + Path(access['password_file']).read_text().rstrip('\n')
    request = Request(access['url'] + '/' + path, headers={'Authorization': 'Basic ' + base64.b64encode(credential.encode()).decode()})
    with urlopen(request, timeout=30) as response:
        return response.read()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--dest', required=True)
    parser.add_argument('--mutation', default='')
    parser.add_argument('--verify', action='store_true')
    parser.add_argument('--restore-volume', action='store_true')
    parser.add_argument('paths', nargs='+')  # PLAN RECEIPT, or with --verify only RECEIPT
    args = parser.parse_args()
    (args.plan, args.receipt), volume = (args.paths[-2:], args.paths[0]) if args.verify or args.restore_volume else (args.paths, None)
    dest = Path(args.dest)
    if args.restore_volume:  # Like the receiver: only the id the accepted copy was accepted under goes back.
        accepted = json.loads((dest / '.expected.json').read_text())['receipt']
        if volume != accepted['volume']:
            return 3
        Path(args.receipt).write_text(json.dumps({'restored': volume}))
        return 0
    if args.mutation == 'exit' and not args.verify:
        return 3
    if args.mutation == 'no-receipt':
        return 0
    if args.verify:
        if args.mutation == 'verify-exit':
            return 3
        if args.mutation == 'postverify-exit':
            counter = dest.parent / (dest.name + '.verify-count')
            count = int(counter.read_text()) if counter.exists() else 0
            counter.write_text(str(count + 1))
            if count == 1:
                return 3
        # Like the real receiver: a read-only rescan of its own accepted set; the product binds the proof.
        expected = json.loads((dest / '.expected.json').read_text())
        accepted = expected['receipt']
        if args.mutation == 'wrong-volume' or volume != accepted['volume']:
            return 3  # Like the real receiver: another or absent volume is unavailable, never damage.
        items = []
        for relative, sha in sorted(expected['files'].items()):
            path = dest / relative
            row = {'rel': relative, 'ok': False}
            if not path.is_file() or path.is_symlink():
                row['problem'] = 'MISSING'
            else:
                row.update(bytes=path.stat().st_size, sha256=digest(path))
                problems = []
                if row['sha256'] != sha:
                    problems.append('SHA256')
                if path.suffix == '.tar':
                    try:
                        with tarfile.open(path) as archive:
                            members = archive.getmembers()
                        row.update(members=len(members), files=sum(not m.isdir() for m in members),
                                   logical_bytes=sum(m.size for m in members if m.isfile()))
                    except (tarfile.TarError, OSError):
                        problems.append('TAR_INVALID')
                row['ok'] = not problems
                if problems:
                    row['problem'] = ','.join(problems)
            items.append(row)
        failed = [row for row in items if not row['ok']]
        proof = {'verified': not failed and bool(items), 'destination': accepted['destination'],
                 'plan_digest': accepted['plan_digest'], 'manifest_sha256': accepted['manifest_sha256'],
                 'verified_at': datetime.now(timezone.utc).isoformat(), 'failed': failed,
                 'count': len(items), 'items': items}
        Path(args.receipt).write_text(json.dumps(proof))
        return 0
    plan = json.loads(Path(args.plan).read_text())
    assert oct(Path(args.plan).stat().st_mode & 0o777) == '0o600'
    assert not any(key in os.environ for key in ('PAIOS_SECRET_ROOT', 'PGPASSWORD', 'AWS_SECRET_ACCESS_KEY'))
    dest.mkdir(parents=True, exist_ok=True)
    def copy_once(source, target):
        with open(source, 'rb') as src, open(target, 'xb') as dst:
            shutil.copyfileobj(src, dst)

    local = []
    for n, row in enumerate(plan['local']):
        files, size = counted(row['path'])
        pack = dest / f'local-{n}.tar'
        with open(pack, 'xb') as stream:
            with tarfile.open(fileobj=stream, mode='w') as archive:
                archive.add(row['path'], arcname=row['row'].replace(':', '/'))
        with tarfile.open(pack) as archive:
            members = len(archive.getmembers())
        local.append({'row': row['row'], 'files': files, 'bytes': size, 'pack_sha256': digest(pack), 'members': members})
    postgres = None
    if plan['postgres']:
        copy_once(plan['postgres']['path'], dest / 'postgres-clear.jsonl')
        postgres = {'sha256': digest(dest / 'postgres-clear.jsonl'), 'bytes': (dest / 'postgres-clear.jsonl').stat().st_size}
    mixed = []
    for n, item in enumerate(plan['mixed_originals']):
        copy_once(item['path'], dest / f'mixed-{n}')
        mixed.append({'path': item['path'], 'sha256': digest(dest / f'mixed-{n}')})
    cold = []
    for item in plan['cold']['objects']:
        data = cold_bytes(plan['cold']['access'], item['path'])
        (dest / 'cold' / item['path']).parent.mkdir(parents=True, exist_ok=True)
        with open(dest / 'cold' / item['path'], 'xb') as stream:
            stream.write(data)
        cold.append({'path': item['path'], 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
    manifest = json.dumps({'local': local, 'postgres': postgres, 'mixed': mixed, 'cold': cold}, sort_keys=True).encode()
    receipt = {'schema': 'paios.rq102.backup-receipt.v1', 'reset_id': plan['reset_id'], 'plan_digest': plan['plan_digest'],
               'verified': True, 'verified_at': '2026-10-28T20:00:00+08:00', 'destination': 'synthetic-k:' + dest.name,
               'volume': hashlib.sha256(str(dest).encode()).hexdigest()[:32],
               'manifest_sha256': hashlib.sha256(manifest).hexdigest(), 'local': local, 'postgres': postgres,
               'mixed_originals': mixed, 'cold': cold}
    expected = {'receipt': receipt, 'files': {str(p.relative_to(dest)): digest(p) for p in dest.rglob('*')
                                            if p.is_file() and p.name != '.expected.json'}}
    with open(dest / '.expected.json', 'x') as stream:
        json.dump(expected, stream)
    mutate(receipt, args.mutation)
    Path(args.receipt).write_text(json.dumps(receipt))
    return 0


def mutate(receipt, mutation):
    if mutation == 'drop-local':
        receipt['local'].pop()
    elif mutation == 'extra-local':
        receipt['local'].append({**receipt['local'][0], 'row': 'owner:invented'})
    elif mutation == 'duplicate-local':
        receipt['local'].append(dict(receipt['local'][0]))
    elif mutation == 'files':
        receipt['local'][0]['files'] += 1
    elif mutation == 'bytes':
        receipt['local'][0]['bytes'] -= 1
    elif mutation == 'members':
        receipt['local'][0]['members'] -= 1
    elif mutation == 'unverified':
        receipt['verified'] = 'true'
    elif mutation == 'plan':
        receipt['plan_digest'] = '0' * 64
    elif mutation == 'postgres':
        receipt['postgres']['sha256'] = '0' * 64
    elif mutation == 'mixed':
        receipt['mixed_originals'][0]['sha256'] = '0' * 64
    elif mutation == 'cold-size':
        receipt['cold'][0]['size'] += 1
    elif mutation == 'cold-pack':
        pack = next(c for c in receipt['cold'] if re.fullmatch(r'[0-9a-f]{64}\.l5pack', c['path']))
        pack['sha256'] = '0' * 64
    elif mutation == 'cold-missing':
        receipt['cold'].pop()
    elif mutation == 'no-volume':
        receipt.pop('volume')
    elif mutation == 'extra-key':
        receipt['note'] = 'unplanned'


if __name__ == '__main__':
    sys.exit(main())
