"""One plan: policy rows, per-row streaming seals and hashes of retained authorities only.

Memory and plan size are O(rows + retained objects), never O(files): a clear subtree is one row whose
counts and seal come from a bounded walk. Hardlinks are counted against the small keep-side inode set.
"""
import hashlib
import json
import os
from pathlib import Path
import stat as kind

from data_reset_host import run_worker
from data_reset_policy import classify, digest, require, tree_kind, validate
from data_reset_sqlite import inventory as sqlite_inventory
from data_reset_history import SELECTIVE_ROOTS, objects
import data_reset_walk as walk

MIXED = ('voiceprint', 'override', 'payment')


def file_hash(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            result.update(chunk)
    return result.hexdigest()


def voice(path, settings, apply=False, override=False):
    result = run_worker(settings, {'path': str(path), 'key_file': str(Path(settings['roots']['secrets']) / 'voiceprint.key'),
                                   'apply': apply, 'override': override})
    require(result.returncode == 0, 'RESET_VOICEPRINT_FAILED')
    value = json.loads(result.stdout)
    require('error' not in value, 'RESET_VOICEPRINT_FAILED')
    clear_counts = value.get('clear_counts')
    require(value.get('partition_schema') == 'paios.rq102.voiceprint-partition.v2'
            and isinstance(clear_counts, dict) and set(clear_counts) == ({'failures'} if override else {'fields'})
            and all(type(n) is int and n >= 0 for n in clear_counts.values()), 'RESET_VOICEPRINT_WORKER_VERSION')
    return value


def mixed_state(path, action, settings):
    if action == 'payment':
        return {'tables': sqlite_inventory(path, True, settings['state_dir'])}
    return {'voiceprint': voice(path, settings, override=action == 'override')}


def roots_of(settings):
    roots = validate(settings)
    return {**roots, **{'baseline' + str(n): Path(p).resolve() for n, p in enumerate(settings.get('baselines', []))}}


def rows(settings, *, hashes=True):
    """Descend only across policy boundaries. Clear subtrees become single unsealed rows."""
    result, observed, keep_inodes, selective = [], {}, set(), {}

    def row(role, root, path, action, info):
        relative = path.relative_to(root).as_posix()
        return {'id': role + ':' + relative, 'root': role, 'path': relative, 'action': action, 'device': info.st_dev,
                'inode': info.st_ino, 'mode': info.st_mode & 0o7777, 'uid': info.st_uid, 'gid': info.st_gid,
                'type': 'directory' if kind.S_ISDIR(info.st_mode) else 'file'}

    def leaf(role, root, path, action):
        info = path.lstat()
        value = row(role, root, path, action, info)
        if action == 'clear':
            return value  # Sealed later by its own bounded walk.
        require(kind.S_ISREG(info.st_mode) or action == 'keep' and kind.S_ISLNK(info.st_mode), 'RESET_SPECIAL_FILE_REFUSED')
        observed[str(path)] = walk.stamp(info)
        value.update(files=1, directories=0, bytes=info.st_size)
        if action == 'keep':
            if info.st_nlink > 1:
                keep_inodes.add((info.st_dev, info.st_ino))
            if hashes:
                value['sha256'] = (hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest() if kind.S_ISLNK(info.st_mode)
                                   else file_hash(path))
        elif action in MIXED and hashes:
            value.update(mixed_state(path, action, settings), original_sha256=file_hash(path))
        elif action == 'companion' and hashes:
            value['sha256'] = file_hash(path)
        return value

    def visit(role, root, path):
        relative = path.relative_to(root).as_posix()
        action = tree_kind(role, '' if relative == '.' else relative, appearance)
        info = path.lstat()
        # A nested mount is another store the policy never classified: refuse rather than delete across it.
        require(info.st_dev == roots[role].lstat().st_dev, 'RESET_CROSS_FILESYSTEM')
        if kind.S_ISDIR(info.st_mode):
            require(action not in MIXED, 'RESET_SPECIAL_FILE_REFUSED')
            if action == 'clear':
                result.append(row(role, root, path, 'clear', info))
            else:
                observed[str(path)] = walk.stamp(info)
                for child in sorted(path.iterdir()):
                    visit(role, root, child)
            return
        action = 'keep' if role.startswith('baseline') else classify(role, relative, appearance)
        if kind.S_ISSOCK(info.st_mode) and action == 'keep':
            return  # a unix socket holds no content: never kept, copied or snapshotted; left as it is
        # A cleared socket goes with its row (walk.seal counts no file or byte for it); a socket where a mixed unit
        # or the epoch must be still refuses below, like FIFOs and devices anywhere.
        result.append(leaf(role, root, path, action))

    roots, appearance = roots_of(settings), settings.get('appearance_images')
    for role, root in sorted(roots.items()):
        if role in SELECTIVE_ROOTS:
            selected = list(objects(role, root))
            selective[role] = [str(p) for p in selected]
            for path in selected:
                visit(role, root, path)
        else:
            visit(role, root, root)
    # A payment WAL/SHM belongs to its database's mixed unit, never to a separate clear row.
    companions = [r for r in result if r['action'] == 'companion']
    for payment in (r for r in result if r['action'] == 'payment'):
        payment['companions'] = [{k: c[k] for k in ('path', 'bytes', 'sha256') if k in c} for c in companions
                                 if c['root'] == payment['root'] and c['path'].startswith(payment['path'] + '-')]
    result = [r for r in result if r['action'] != 'companion']
    return roots, result, observed, keep_inodes, selective


def inventory(settings, postgres=None, cold=None):
    """The cut: rows, their seals, PG table fingerprints and (cold delete only) the sealed cold listing."""
    roots, planned, observed, keep_inodes, selective = rows(settings)
    for value in planned:
        if value['action'] == 'clear':
            path = Path(roots[value['root']]) / value['path']
            value.update(walk.seal(path, value['device'], keep_inodes))
    cold_seal = {} if cold else None
    report = {'id': settings['id'], 'roots': {k: str(v) for k, v in roots.items()}, 'files': planned,
              'binding': digest({'roots': settings['roots'], 'cold': cold.config if cold else None,
                                 'postgres': postgres.identity() if postgres else None}),
              'postgres': postgres.inventory() if postgres else [],
              'cold': cold.inventory(seal=cold_seal) if cold else [], 'cold_seal': cold_seal,
              'observed': observed, 'selective': selective,
              'keep_links': sum(r.get('keep_links', 0) for r in planned)}
    report['source_bytes'] = (sum(r['bytes'] for r in planned if r['action'] not in ('keep', 'control'))
                              + sum(c['bytes'] for r in planned for c in r.get('companions', []))
                              + sum(r['bytes'] for r in report['cold']))
    report['preimage'] = digest(report)
    return report


def retained_hash(row):
    if row['action'] == 'keep':
        return row['sha256']
    if row['action'] in ('voiceprint', 'override'):
        return {k: v for k, v in row['voiceprint'].items() if k.endswith('sha256') and k != 'clear_sha256'}
    if row['action'] == 'payment':
        return {t['table']: t['keep_sha256'] for t in row['tables']}


def keep_hashes(report):
    hashes = {r['id']: retained_hash(r) for r in report['files'] if retained_hash(r) is not None}
    for table in report['postgres']:
        if table['action'] in ('keep', 'mixed'):
            hashes['postgres/' + table['table']] = table['keep_sha256']
    return hashes


def public_plan(report):
    """Counts only: no hashes, seals, inode numbers or mixed partitions leave the host."""
    hidden = ('device', 'inode', 'uid', 'gid', 'mode', 'voiceprint', 'seal')
    def counts(row):
        return {k: ([counts(t) for t in v] if k in ('tables', 'companions') else v) for k, v in row.items()
                if not k.endswith('sha256') and k not in hidden}
    clear = [r for r in report['files'] if r['action'] not in ('keep', 'control')]
    return {'id': report['id'], 'source_bytes': report['source_bytes'], 'roots': report['roots'],
            'files': [counts(r) | ({'voiceprint_counts': r['voiceprint']['counts']} if 'voiceprint' in r else {})
                      for r in report['files'] if r['action'] != 'keep'],
            'postgres': [counts(r) for r in report['postgres']], 'cold_objects': len(report['cold']),
            'cold_bytes': sum(r['bytes'] for r in report['cold']), 'keep_links': report['keep_links'],
            'classes': {a: {'rows': sum(r['action'] == a for r in report['files']),
                            'files': sum(r['files'] for r in report['files'] if r['action'] == a),
                            'bytes': sum(r['bytes'] for r in report['files'] if r['action'] == a)}
                        for a in sorted({r['action'] for r in report['files']})},
            'clear': {'rows': len(clear), 'files': sum(r['files'] for r in clear),
                      'directories': sum(r.get('directories', 0) for r in clear), 'bytes': sum(r['bytes'] for r in clear)}}
