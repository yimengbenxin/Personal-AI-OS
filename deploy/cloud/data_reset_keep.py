# AI_NATIVE_SPEC
# role: infra
# responsibility: Create and manage the root-only keep-snapshot safety net for owner-declined resets without cold-storage copies.
# invariants: Copies every reachable kept file, mixed-unit original, and kept PostgreSQL row with sha256/ownership metadata under 0700 directories before destructive stages.
# forbidden: Do not retain mixed originals after local verification proves rewritten units or weaken 0700 root-only permissions.
# entry_usage: Imported by data_reset_delete.py and release_data_reset.py to snapshot, verify, and prune keep-sets.
"""The owner-declined reset's safety net when cleared data is deleted without a cold-storage copy.

Inside the cut, before the first destructive stage, this host keeps a verified copy of every kept item that a
destructive stage could reach: every kept file in a root that also holds cleared data, every unit the mixed stage
rewrites in place (payment database with its WAL/SHM, voiceprint registries), and every kept PostgreSQL row. Roots
that hold no cleared row (models, projections, secrets, packages, archive settings, baselines) are never written by
any stage; their planned hashes are their cover, checked again by the local verification. The snapshot is the
keep-set recovery source and the receipt names it. The mixed originals also hold cleared history, so once the local
verification has proven the rewritten units, their copies are removed. The rest (it includes keys) is root-only
(0700 on every directory) and lives while the release that made it is current: the next release's prune, the
existing current+previous retention, removes it (release_data_reset.expired_keep_snapshot)."""
import hashlib
import json
import os
import stat
from pathlib import Path
import shutil

import data_reset_manifest as journal
from data_reset_inventory import MIXED, file_hash
from data_reset_policy import KEEP_ROOTS, RESET_ID, require

FORMAT = 'paios.rq102.keep-snapshot.v1'


def directory(settings):
    return Path(settings['state_dir']) / ('keep-snapshot-' + RESET_ID)


def items(plan):
    """(root, relative path, sha256, mixed, bytes) of every copied item."""
    for row in plan['files']:
        if row['action'] == 'keep' and row['root'] not in KEEP_ROOTS and not row['root'].startswith('baseline'):
            yield row['root'], row['path'], row['sha256'], False, row['bytes']
        elif row['action'] in MIXED:
            yield row['root'], row['path'], row['original_sha256'], True, row['bytes']
            for companion in row.get('companions', []):
                yield row['root'], companion['path'], companion['sha256'], True, companion['bytes']


def digest(path):
    return hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest() if path.is_symlink() else file_hash(path)


def owner(path):
    """uid, gid and permission bits of one name (not followed): what a restore gives back."""
    info = path.lstat()
    return [info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)]


def give(path, recorded):
    """The cut's owner and mode, like the other write-back paths (the plan row's uid/gid when run as root)."""
    uid, gid, mode = recorded
    if os.geteuid() == 0:
        os.chown(path, uid, gid, follow_symlinks=False)
    if not path.is_symlink():
        os.chmod(path, mode)


def take(settings, value, postgres):
    """Copy, then verify every copy against the plan; a refusal leaves the data as it was (nothing deleted yet)."""
    plan, target = value['plan'], directory(settings)
    shutil.rmtree(target, ignore_errors=True)  # An earlier attempt's copy of another cut.
    target.mkdir(mode=0o700, parents=True)  # Its bytes and inodes are in the plan's capacity (cut.keep_snapshot_charge).
    for root, relative, _, _, _ in items(plan):
        source, copy = Path(plan['roots'][root]) / relative, target / root / relative
        copy.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if source.is_symlink():
            os.symlink(os.readlink(source), copy)
        else:
            shutil.copy2(source, copy)
    for path in (target, *target.rglob('*')):  # parents made by mkdir(parents=True) get the default mode
        if path.is_dir() and not path.is_symlink():
            path.chmod(0o700)
    owners, directories = {}, {}  # each kept name's and each parent directory's owner and mode at the cut
    for root, relative, _, _, _ in items(plan):
        base = Path(plan['roots'][root])
        owners[root + ':' + relative] = owner(base / relative)
        for parent in list(Path(relative).parents)[:-1]:
            directories.setdefault(root + ':' + str(parent), owner(base / parent))
    receipt = {'format': FORMAT, 'path': str(target), 'plan': plan['preimage'], 'release': settings.get('release'),
               'items': sum(1 for _ in items(plan)), 'postgres': None, 'owners': owners, 'directories': directories}
    if postgres:
        receipt['postgres'] = postgres.write_dump(target / 'postgres-keep.jsonl', plan['postgres'], keep=True)
    journal.save(target / 'keep-snapshot.json', receipt)
    verify(settings, value, postgres)
    return receipt


def verify_receipt(target, plan):
    path = target / 'keep-snapshot.json'
    require(path.is_file(), 'RESET_KEEP_SNAPSHOT_MISSING')
    receipt = json.loads(path.read_text())
    require(receipt['format'] == FORMAT and receipt['plan'] == plan['preimage'], 'RESET_KEEP_SNAPSHOT_UNVERIFIED')
    return receipt


def verify(settings, value, postgres):
    """The receipt for this cut exists and every copy still reads back to the plan's own hashes."""
    plan, target = value['plan'], directory(settings)
    receipt = verify_receipt(target, plan)
    for root, relative, sha256, _, _ in items(plan):
        copy = target / root / relative
        require((copy.is_symlink() or copy.is_file()) and digest(copy) == sha256, 'RESET_KEEP_SNAPSHOT_UNVERIFIED')
    if postgres:
        require(receipt['postgres'] is not None and file_hash(receipt['postgres']['pg_dump']) == receipt['postgres']['pg_sha256'],
                'RESET_KEEP_SNAPSHOT_UNVERIFIED')
        postgres.verify_keep_dump(receipt['postgres']['pg_dump'], plan['postgres'])
    return receipt


def restore(settings, value, postgres, at):
    """The owner's restore of the kept set from this cut's snapshot, all or nothing: first every copy and the PG keep
    dump are verified and nothing changes while any of them fails (the bad items come back). Then the kept PG rows
    go back in one transaction, and every kept file that is missing or differs is replaced atomically from its copy;
    the version it replaces is first kept in `<snapshot>/before-restore-<at>/` (root-only, pruned with the snapshot),
    so a legitimate change after the cut is never silently lost. Mixed originals are never put back by this command,
    since they also hold the cleared history; any copies still present are listed for the owner."""
    plan, target = value['plan'], directory(settings)
    receipt = verify_receipt(target, plan)
    work, bad, mixed = [], [], []
    for root, relative, sha256, is_mixed, _ in items(plan):
        copy, live = target / root / relative, Path(plan['roots'][root]) / relative
        if is_mixed:
            mixed += [str(copy)] if copy.exists() else []
        elif not ((copy.is_symlink() or copy.is_file()) and digest(copy) == sha256):
            bad.append({'rel': root + ':' + relative, 'problem': 'RESET_KEEP_SNAPSHOT_UNVERIFIED'})
        elif not (live.is_symlink() or not live.exists() or live.is_file()):
            bad.append({'rel': root + ':' + relative, 'problem': 'RESET_KEEP_RESTORE_BLOCKED'})
        elif root + ':' + relative not in receipt.get('owners', {}):
            bad.append({'rel': root + ':' + relative, 'problem': 'RESET_KEEP_SNAPSHOT_OWNER_MISSING'})
        elif not ((live.is_symlink() or live.is_file()) and digest(live) == sha256):
            work.append((root, relative, copy, live))
    dump = receipt['postgres'] if postgres else None
    if dump:
        try:
            require(file_hash(dump['pg_dump']) == dump['pg_sha256'], 'RESET_KEEP_SNAPSHOT_UNVERIFIED')
            postgres.verify_keep_dump(dump['pg_dump'], plan['postgres'])
        except (ValueError, OSError) as error:
            bad.append({'rel': 'postgres keep dump', 'problem': str(error) if str(error).startswith('RESET_')
                        else 'RESET_KEEP_SNAPSHOT_UNVERIFIED'})
    result = {'verified': not bad, 'bad': bad, 'restored_files': [], 'set_aside': [], 'postgres': None,
              'mixed_copies_not_restored': mixed}
    if bad:
        return result  # nothing changed
    aside = target / ('before-restore-' + at)
    if dump:
        result['postgres'] = postgres.restore_keep(dump['pg_dump'], plan['postgres'], aside / 'postgres-replaced.jsonl')
    for root, relative, copy, live in work:
        if live.is_symlink() or live.exists():
            kept = aside / root / relative
            kept.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if live.is_symlink():
                os.symlink(os.readlink(live), kept)
            else:
                shutil.copy2(live, kept)
            result['set_aside'].append(str(kept))
        base = Path(plan['roots'][root])
        for parent in reversed(list(Path(relative).parents)[:-1]):  # top down, each with the cut's owner and mode
            if not (base / parent).exists():
                (base / parent).mkdir()
                give(base / parent, receipt['directories'][root + ':' + str(parent)])
        temporary = live.with_name('.rq102-restore-' + live.name)
        temporary.unlink(missing_ok=True)
        if copy.is_symlink():
            os.symlink(os.readlink(copy), temporary)
        else:
            shutil.copy2(copy, temporary)
        give(temporary, receipt['owners'][root + ':' + relative])
        os.replace(temporary, live)
        result['restored_files'].append(root + ':' + relative)
    for path in (aside, *aside.rglob('*')) if aside.exists() else ():
        if path.is_dir() and not path.is_symlink():
            path.chmod(0o700)
    return result


def release_mixed(settings, value):
    """After the local verification proved the rewritten units: their originals' copies (with cleared history) go."""
    target = directory(settings)
    for root, relative, _, mixed, _ in items(value['plan']):
        if mixed:
            (target / root / relative).unlink(missing_ok=True)
