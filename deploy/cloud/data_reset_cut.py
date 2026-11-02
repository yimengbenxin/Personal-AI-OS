"""One quiescent plan, its per-device budget and the seal that proves nothing changed before deletion."""
import os
from pathlib import Path
import shutil
import stat

from data_reset_policy import GUARD, RESET_ID, EPOCH_PATH, declined, digest, encoded, require
import data_reset_walk as walk


def plan_digest(plan):
    return digest({k: v for k, v in plan.items() if k != 'preimage'})


def projection_pending(plan, row, progress):
    """A journalled projection needs no rebuild when its prepared inode still exists."""
    if 'mixed' in progress.get('done', ()):
        return False
    state = progress.get('mixed', {}).get(row['id'], {})
    if state.get('published'):
        return False
    if 'inode' in state:
        original = Path(plan['roots'][row['root']]) / row['path']
        for path in (original.with_name('.rq102-keep-' + original.name), original):
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) == (row['device'], state['inode']):
                return False
    return True


def created(settings, plan, database_bytes, progress=None):
    """What the delete operation itself writes, charged to the path whose device receives it.

    Deletion frees space and needs none. The writes are: the journal, backup plan, receipt and log
    (each O(rows + cold objects)); the PG clear archive (JSON lines of clear rows, at most 3x the database
    once composite text and row digests are added); private SQLite snapshots of the payment DB and WAL;
    each mixed keep projection beside its original (copy, rebuilt DB and its scratch); the epoch and the
    package pins. Nothing is copied per history file. In the owner-declined mode there is no clear export; the
    keep snapshot is written instead (keep_snapshot_charge).
    """
    state, owner = Path(settings['state_dir']), Path(settings['roots']['owner'])
    metadata = len(encoded(progress if progress is not None else plan))
    done = progress.get('done', ()) if progress is not None else ()
    # prepare writes the export once, before fencing. A retry never exports again, even if clear is pending.
    export = progress is None or (progress['state'] in ('planned', 'backing_up')
                                 and progress['cold_mode'] == 'delete' and progress.get('archive') is None)
    snapshot = keep_snapshot_charge(settings, plan, database_bytes, progress)
    charges = [(state, 4 * metadata + (3 * database_bytes if export and not snapshot else 0), 8)]
    if snapshot:
        charges.append((state, snapshot['bytes'], snapshot['inodes']))
    for row in plan['files']:
        if row['action'] in ('voiceprint', 'override', 'payment'):
            if progress is not None and not projection_pending(plan, row, progress):
                continue
            size = row['bytes'] + sum(c['bytes'] for c in row.get('companions', []))
            original = Path(plan['roots'][row['root']]) / row['path']
            charges += [(original.parent, 3 * size, 4)]
            if row['action'] == 'payment':
                charges += [(state, 2 * size, 3)]
    if 'epoch' not in done:
        charges += [(owner / EPOCH_PATH, 2 * 4096, 2)]
    if 'packages' not in done:
        charges += [(owner / 'central-storage/capability-registry', 65536, 4)]
    return charges


def keep_snapshot_charge(settings, plan, database_bytes, progress=None):
    """Owner-declined mode, until the snapshot exists: each copy with a block for its inode, every directory, the
    receipt and the PG keep dump (bounded like the clear export, 3x the database)."""
    if not declined(settings) or progress is not None and (progress['state'] not in ('planned', 'backing_up')
                                                           or 'keep_snapshot' in progress):
        return None
    from data_reset_keep import items
    copied = list(items(plan))
    directories = {(root,) + tuple(Path(relative).parent.parts) for root, relative, *_ in copied}
    directories |= {prefix[:n] for prefix in directories for n in range(1, len(prefix))}
    return {'bytes': sum(size + 4096 for *_, size in copied) + 3 * database_bytes,
            'inodes': len(copied) + len(directories) + 3}


def device_of(path):
    path = Path(path)
    while not path.exists():
        path = path.parent
    return path.stat().st_dev, path


def capacity(settings, plan, postgres=None, cold=None, *, database_bytes=None, progress=None):
    """GUARD and the margin stay free on every device the operation writes; reserves are floors on its estimate."""
    policy = settings['capacity']
    require(all(type(policy.get(k)) is int and policy[k] >= 0 for k in ('reserve_bytes', 'reserve_inodes', 'margin_bytes'))
            and policy['margin_bytes'] >= 2 * 1024**3, 'RESET_CAPACITY_POLICY')
    database = (postgres.database_bytes() if postgres else 0) if database_bytes is None else database_bytes
    devices = {}
    def charge(path, size, inodes):
        device, existing = device_of(path)
        row = devices.setdefault(device, {'device': device, 'paths': [], 'created_bytes': 0, 'created_inodes': 0,
                                          'free_bytes': shutil.disk_usage(existing).free,
                                          'free_inodes': os.statvfs(existing).f_favail})
        if str(existing) not in row['paths']:
            row['paths'].append(str(existing))
        row['created_bytes'] += size
        row['created_inodes'] += inodes
    for path, size, inodes in created(settings, plan, database, progress):
        charge(path, size, inodes)
    # PostgreSQL's own WAL/temp writes during the clear land on its data device.
    for path in settings.get('guard_paths', []):
        charge(path, 0, 0)
    for row in devices.values():
        row['required_bytes'] = GUARD + policy['margin_bytes'] + max(policy['reserve_bytes'], row['created_bytes'])
        row['required_inodes'] = max(policy['reserve_inodes'], row['created_inodes'])
    return {'pg_database_bytes': database, 'source_guard_bytes': GUARD, 'margin_bytes': policy['margin_bytes'],
            'configured_reserve_bytes': policy['reserve_bytes'], 'configured_reserve_inodes': policy['reserve_inodes'],
            **({'keep_snapshot': snapshot} if (snapshot := keep_snapshot_charge(settings, plan, database, progress)) else {}),
            'created_bytes': sum(r['created_bytes'] for r in devices.values()),
            'created_inodes': sum(r['created_inodes'] for r in devices.values()),
            'evidence': 'source data_reset_cut.created', 'per_filesystem': sorted(devices.values(), key=lambda r: r['device'])}


def require_capacity(result):
    require(all(r['free_bytes'] >= r['required_bytes'] and r['free_inodes'] >= r['required_inodes']
                for r in result['per_filesystem']), 'RESET_CUT_CAPACITY')


def remaining_names(plan, local_done):
    """Capacity-only projection of the original operation; backup and deletion retain the original plan."""
    rows = [row for row in plan['files'] if row['action'] != 'clear']
    for row in plan['files'] if not local_done else ():
        if row['action'] != 'clear':
            continue
        try:
            counts = walk.seal(Path(plan['roots'][row['root']]) / row['path'], row['device'])
        except FileNotFoundError:
            continue
        rows.append({**row, **counts})
    return {**plan, 'files': rows}


def review(settings, plan):
    """Inventory applied the closed source policy; this binds it to the configured roots before any write."""
    from data_reset_inventory import keep_hashes, public_plan
    require(plan['id'] == settings['id'] == RESET_ID and plan['preimage'] == plan_digest(plan), 'RESET_CUT_PLAN_CHANGED')
    expected = {**settings['roots'], **{'baseline' + str(n): str(Path(p).resolve())
                                       for n, p in enumerate(settings.get('baselines', []))}}
    require(plan['roots'] == expected and 'cm1' not in plan['roots'], 'RESET_CUT_ROOTS_CHANGED')
    require(all(r['action'] in ('keep', 'clear', 'control', 'voiceprint', 'override', 'payment') for r in plan['files']),
            'RESET_POLICY_ACTION')
    return {'plan_digest': plan['preimage'], 'policy_validated': True, 'keep_links': plan['keep_links'],
            'keep_objects': len(keep_hashes(plan)), 'plan': public_plan(plan)}


def check(settings, plan, postgres=None, cold=None):
    """Re-walk every clear row and restat every other planned name; any write since the cut refuses."""
    from data_reset_history import objects
    require(plan['preimage'] == plan_digest(plan), 'RESET_CUT_PLAN_CHANGED')
    try:
        require(all(walk.stamp(Path(path).lstat()) == value for path, value in plan['observed'].items()), 'RESET_CUT_WRITTEN')
        for row in plan['files']:
            if row['action'] == 'clear':
                sealed = walk.seal(Path(plan['roots'][row['root']]) / row['path'], row['device'])
                require(all(sealed[k] == row[k] for k in ('files', 'directories', 'bytes', 'aliases', 'seal')), 'RESET_CUT_WRITTEN')
    except FileNotFoundError:
        raise ValueError('RESET_CUT_WRITTEN') from None
    require(all([str(p) for p in objects(role, Path(plan['roots'][role]))] == paths
                for role, paths in plan['selective'].items()), 'RESET_CUT_WRITTEN')
    require((postgres.fingerprints(plan['postgres']) if postgres else {}) ==
            {row['table']: row['sha256'] for row in plan['postgres']}, 'RESET_CUT_POSTGRES_WRITTEN')
    if plan['cold_seal'] is not None:
        require(cold is not None, 'RESET_CUT_COLD_WRITTEN')
        observed = {}
        rows = sorted(cold.listing(seal=observed) or [], key=lambda r: r['path'])
        require(rows == plan['cold'] and observed == plan['cold_seal'], 'RESET_CUT_COLD_WRITTEN')
