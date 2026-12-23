# AI_NATIVE_SPEC
# role: infra
# responsibility: Execute the RQ-102 forward-only deletion state machine after writers stop and surviving copies are verified.
# invariants: Deletes nothing before verified cold coverage or validated offsite receipt; fences service start via durable journal and resumes forward only.
# forbidden: Do not restore cleared history onto the host or swallow post-deletion local verification failures.
# entry_usage: Imported by data_reset.py and reset tests to drive the staged deletion and finishing verification phases.
"""RQ-102 delete: plan with writers stopped, verify the surviving copy, then delete forward.

Before verified complete cold coverage or a validated offsite copy receipt nothing is deleted. A failure discards
the operation's own files. After verification,
the journal fences service start and every retry resumes forward; nothing is ever restored on this host.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import time
from datetime import datetime, timezone

import data_reset_backup as backup
import data_reset_cut as cut
import data_reset_keep as keep
import data_reset_manifest as journal
import data_reset_walk as walk
from data_reset_inventory import MIXED, file_hash, inventory, keep_hashes, mixed_state
from data_reset_policy import GUARD, RESET_ID, declined, require, sync_directory
from http.client import HTTPException
from urllib.error import URLError

# Only a store that could not be reached may leave the local check owed (retryable; unverifiable once a writer ran).
CONNECTION = (ConnectionError, TimeoutError, URLError, HTTPException)
from data_reset_sqlite import cleanup_payment_scratch, companions, reset_payment

COLD_MODES = ('untouched', 'delete')


def now():
    return time.time()


def save(settings, value):
    journal.save(journal.path_for(settings), value)


def delete(settings, postgres=None, cold=None, *, cold_mode, backup_command=None, capacity_check=None):
    value = deleting(settings, postgres, cold, cold_mode, backup_command, capacity_check)
    if value['state'] == 'deleted':
        return value
    return checked(settings, value, postgres, cold, backup_command)


def checked(settings, value, postgres, cold, backup_command):
    """`finishing`: only post-deletion checks remain. A passed check is kept; a local verification failure
    (kept data changed, cleared data remains) or offsite copy damage becomes the one failure fact with its own code. Any other
    local error than an unreachable store is kept data that no longer reads as planned: RESET_LOCAL_VERIFY_ERROR."""
    if 'verification' not in value and 'writers_started_at' in value:
        # The service ran before the check could finish: comparing live data would only report its new writes.
        value['verification'] = {'unverifiable': 'WRITERS_STARTED_BEFORE_LOCAL_CHECK', 'at': now()}
        save(settings, value)
    if 'verification' not in value:  # Writers are still stopped since the cut: the one meaningful local check.
        try:
            value['verification'] = verify(settings, value, postgres, cold)
        except CONNECTION:
            raise
        except Exception as error:
            code = str(error) if isinstance(error, ValueError) and str(error).startswith('RESET_') else 'RESET_LOCAL_VERIFY_ERROR'
            failed(settings, value, [{'rel': 'local verification', 'problem': code}], 'local')
            raise ValueError(code) from None
        save(settings, value)
    if value.get('owner_declined') and value['verification'].get('keep_verified'):
        keep.release_mixed(settings, value)  # proven: the originals' cleared history goes too (idempotent)
    if value['cold_mode'] == 'delete' and not value.get('owner_declined'):
        try:
            value['backup'] = backup.reverify(backup_command, settings, value)
        except backup.BackupIntegrityError as error:
            failed(settings, value, error.failed)
            raise
    value.update(state='deleted', deleted_at=now())
    save(settings, value)
    return value


def failed(settings, value, artifacts, check='k'):
    """The one persisted failure: what failed (`check` is k, local, host or snapshot, the owner-declined keep snapshot),
    and the stages done and not done."""
    value.update(state='backup_failed', backup_failure={'failed': artifacts, 'at': now(), 'check': check,
                                                        'done': list(value.get('done', [])),
                                                        'remaining': journal.remaining(value)})
    save(settings, value)


def stored_failure(value):
    failure = value['backup_failure']
    if failure.get('check') in ('local', 'snapshot'):
        return ValueError(failure['failed'][0]['problem'])
    return backup.BackupIntegrityError(failure['failed'])


def keep_remaining(settings):
    """The owner's final choice while destructive stages remain (an offsite copy failure, or an offsite copy that stays unreachable or
    unreadable): the reset ends as `kept_remaining` with the stages done and not done, and the service starts.
    Once it has run, the old plan no longer describes the data; removing the rest takes a new reset attempt."""
    value = journal.load(settings)
    stages = value is not None and value['state'] in ('deleting', 'backup_failed') and bool(journal.remaining(value))
    require(stages or bool(value and value.get('keep_restore_failure')), 'RESET_OWNER_DECISION_NOT_APPLICABLE')
    if value.get('keep_restore_failure'):  # he keeps the data as it is instead of the failed keep restore
        value['keep_restore_declined'] = {**value.pop('keep_restore_failure'), 'kept_at': now()}
    if stages:
        value.update(state='kept_remaining', kept={'at': now(), 'from': value['state'], 'done': list(value['done']),
                                                    'remaining': journal.remaining(value)})
    save(settings, value)
    return value


def recheck(settings, backup_command, resume=False):
    """Read-only owner exit after an offsite copy failure: the same offsite copy binding as every recheck, never a destructive step.
    Verified with no stage left is `deleted`. With stages left it returns to `deleting` only on the owner's
    confirmation and only while the journal shows no writer start since the cut; otherwise a new reset."""
    value = journal.load(settings)
    require(value is None or value['state'] != 'kept_remaining', 'RESET_KEPT_REMAINING_FINAL')
    require(value is not None and value['cold_mode'] == 'delete' and value['state'] == 'backup_failed'
            and value['backup_failure'].get('check', 'k') == 'k', 'RESET_RECHECK_NOT_APPLICABLE')
    value['backup'] = backup.reverify(backup_command, settings, value)  # A failure leaves the journal unchanged.
    if journal.remaining(value) and not resume:
        return value
    require(not journal.stale(value), 'RESET_WRITERS_RAN_SINCE_CUT')
    value.pop('backup_failure')
    if journal.remaining(value):
        value['state'] = 'deleting'
    else:
        value.update(state='deleted', deleted_at=now())
    save(settings, value)
    return value


def deleting(settings, postgres, cold, cold_mode, backup_command, capacity_check):
    require(cold_mode in COLD_MODES and cold is not None, 'RESET_COLD_MODE')
    # The owner's authorization replaces the offsite copy of the cleared data by a keep snapshot on this host.
    authorization = declined(settings) if cold_mode == 'delete' else None
    require(bool(backup_command) == (cold_mode == 'delete' and not authorization), 'RESET_DELETE_ARGUMENTS')
    journal.cleanup_scratch(settings)
    value = journal.load(settings)
    if value is not None and value['state'] == 'backup_failed':
        raise stored_failure(value)
    require(value is None or value['state'] != 'kept_remaining', 'RESET_KEPT_REMAINING_FINAL')  # a new reset, if any
    if value is not None and value['state'] == 'deleting' and not journal.remaining(value):
        value['state'] = 'finishing'; save(settings, value)  # Killed between the last stage and its record.
    if value is not None and value['state'] in ('finishing', 'deleted'):
        # No capacity gate and no pre-delete offsite copy gate: only the post-deletion checks remain.
        require(value['cold_mode'] == cold_mode, 'RESET_COLD_MODE')
        require(value.get('owner_declined') == authorization, 'RESET_BACKUP_MODE_CHANGED')
        return value
    if value is not None and value['state'] == 'deleting':
        require(not journal.stale(value), 'RESET_WRITERS_RAN_SINCE_CUT')
        require(value['cold_mode'] == cold_mode, 'RESET_COLD_MODE')
        require(value.get('owner_declined') == authorization, 'RESET_BACKUP_MODE_CHANGED')
        projection = cut.remaining_names(value['plan'], 'local' in value['done']) if capacity_check else None
        refresh_capacity(settings, value, postgres, cold, capacity_check, projection)
        if authorization:
            try:  # The safety net still reads back before any further stage; if not, the remaining originals stay.
                keep.verify(settings, value, postgres)
            except Exception as error:
                code = str(error) if str(error).startswith('RESET_KEEP_SNAPSHOT_') else 'RESET_KEEP_SNAPSHOT_UNVERIFIED'
                failed(settings, value, [{'rel': 'keep snapshot', 'problem': code}], 'snapshot')
                raise ValueError(code) from None
        elif cold_mode == 'delete':
            try:
                value['backup'] = backup.reverify(backup_command, settings, value)
            except backup.BackupIntegrityError as error:
                failed(settings, value, error.failed)  # No further stage runs; the remaining originals stay.
                raise
            refresh_capacity(settings, value, postgres, cold, capacity_check, projection)
        save(settings, value)
        return finish(settings, value, postgres, cold)
    if value is not None:
        # A crash while the copy ran. Reuse the cut only if nothing changed since; never delete on a stale plan.
        try:
            require(value['state'] == 'backing_up' and value['cold_mode'] == cold_mode
                    and value.get('owner_declined') == authorization, 'RESET_CUT_PLAN_CHANGED')
            cut.check(settings, value['plan'], postgres, cold)
            require(value.get('archive') is None or file_hash(value['archive']['path']) == value['archive']['sha256'],
                    'RESET_POSTGRES_DUMP_CHANGED')
        except (ValueError, OSError):
            discard(settings)
            value = None
    try:
        if value is None:
            value = prepare(settings, postgres, cold, cold_mode, authorization)
        work = journal.work_for(settings)
        value.update(state='backing_up', backup_started_at=now()); save(settings, value)
        if authorization:
            value['keep_snapshot'] = keep.take(settings, value, postgres)  # taken: no longer charged as to come
            accepted = {'mode': 'owner_declined', 'copy_created': False, 'authorization': authorization,
                        'keep_snapshot': value['keep_snapshot']}
        elif cold_mode == 'delete':
            document = json.loads((work / 'backup-plan.json').read_text())
            receipt = backup.run(backup_command, work / 'backup-receipt.json',
                                 Path(settings['state_dir']) / 'data-reset-backup.log', work / 'backup-plan.json')
            accepted = backup.validate(document, receipt)
            value['backup_receipt'] = receipt
        else:
            from data_reset_coverage import coverage
            covered = coverage(settings, postgres, cold, verify_hashes=True)
            require(covered['complete'], 'RESET_COVERAGE_INCOMPLETE')
            accepted = {'mode': 'cold', 'copy_created': False, 'complete': True,
                        'verified_at': datetime.now(timezone.utc).isoformat(), 'local': covered['local'],
                        'cold_objects': len(covered['cold']['objects']), 'evidence': covered['evidence']}
        cut.check(settings, value['plan'], postgres, cold)  # The surviving copy covers this exact cut.
        refresh_capacity(settings, value, postgres, cold, capacity_check)
        if cold_mode == 'delete' and not authorization:
            accepted = backup.reverify(backup_command, settings, value)
            refresh_capacity(settings, value, postgres, cold, capacity_check)
    except BaseException:
        discard(settings)
        raise
    value.update(state='deleting', backup=accepted, backup_finished_at=now(), done=[], mixed={})
    save(settings, value)  # The point of no return: from here a retry only moves forward.
    return finish(settings, value, postgres, cold)


def discard(settings):
    """Nothing was deleted: the operation's files go, and with them any keep snapshot of that cut."""
    journal.discard(settings)
    shutil.rmtree(keep.directory(settings), ignore_errors=True)


def refresh_capacity(settings, value, postgres, cold, capacity_check=None, projection=None):
    value['capacity'] = cut.capacity(settings, value['plan'], postgres, cold, progress=value)
    cut.require_capacity(value['capacity'])
    if capacity_check is not None:
        value['capacity_check'] = capacity_check(projection or value['plan'], value['capacity'])


def prepare(settings, postgres, cold, cold_mode, authorization=None):
    started = now()
    plan = inventory(settings, postgres, cold)
    reviewed = cut.review(settings, plan)
    budget = cut.capacity(settings, plan, postgres, cold)
    cut.require_capacity(budget)
    work = journal.work_for(settings)
    require(not work.exists(), 'RESET_WORK_EXISTS')
    value = {'format': journal.FORMAT, 'id': RESET_ID, 'roots': settings['roots'], 'state': 'planned', 'cold_mode': cold_mode,
             'plan': plan, 'review': {k: v for k, v in reviewed.items() if k != 'plan'}, 'capacity': budget,
             'planned_at': started, 'inventory_seconds': now() - started, 'archive': None, 'owner_declined': authorization}
    save(settings, value)  # Intent precedes the archive, so a crash leaves a record of what to discard.
    work.mkdir(mode=0o700)
    if postgres and cold_mode == 'delete' and not authorization:  # the clear archive exists only for the offsite copy
        archive = postgres.write_dump(work / 'postgres-clear.jsonl', plan['postgres'])
        postgres.verify_dump(archive['pg_dump'], plan['postgres'])
        value['archive'] = {'path': archive['pg_dump'], 'sha256': archive['pg_sha256'], 'bytes': archive['pg_bytes']}
    if cold_mode == 'delete' and not authorization:
        document = backup.document(settings, plan, value['archive'], cold_mode, cold.access())
        journal.save(work / 'backup-plan.json', document)
    value['archived_at'] = now(); save(settings, value)
    return value


def step(settings, value, name, work):
    if name in value['done']:
        return
    started = now()
    work()
    value['done'].append(name)
    value.setdefault('seconds', {})[name] = now() - started
    save(settings, value)


def finish(settings, value, postgres, cold):
    plan = value['plan']
    roots = {k: Path(v) for k, v in plan['roots'].items()}

    def clear_postgres():
        if not postgres:
            return
        resuming = value.get('pg_state') == 'clearing'
        value['pg_state'] = 'clearing'; save(settings, value)
        postgres.clear(plan['postgres'], resume=resuming)
        value['pg_state'] = 'cleared'

    def mixed():
        for row in plan['files']:
            if row['action'] in MIXED:
                project(settings, value, row, roots[row['root']] / row['path'])

    def local():
        removed = 0
        for row in plan['files']:
            if row['action'] == 'clear':
                removed += remove(row, roots[row['root']] / row['path'])
        os.sync()
        value['removed_names'] = removed

    def packages():
        from data_reset_packages import seed
        seed(settings['roots']['owner'])

    def rotate():
        from data_reset import epoch
        value['history_epoch'] = epoch(settings)

    def remote():
        if value['cold_mode'] != 'delete':
            return
        planned = {o['path'] for o in plan['cold']}
        for path in sorted(planned):
            cold.delete(path)
        listed = {o['path'] for o in cold.inventory()}
        require(not planned & listed, 'RESET_COLD_DELETE_NOT_CONFIRMED')
        value['cold_deleted'] = len(planned)

    def artifacts():
        work = journal.work_for(settings)
        if work.exists():
            shutil.rmtree(work)
        sync_directory(Path(settings['state_dir']))

    stages = {'postgres': clear_postgres, 'mixed': mixed, 'local': local, 'packages': packages, 'epoch': rotate,
              'cold': remote, 'artifacts': artifacts}
    for name in journal.STAGES:
        step(settings, value, name, stages[name])
    value['state'] = 'finishing'; save(settings, value)  # The last destructive stage is done: checks only.
    return value


def remove(row, path):
    """Delete one planned row. A gone row is done; a different object at its path is never touched."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return 0
    require((info.st_dev, info.st_ino) == (row['device'], row['inode']), 'RESET_DELETE_TARGET_CHANGED')
    return walk.remove(path, keep_root=row['path'] == '.')


def project(settings, value, row, original):
    """Replace one mixed file with its keep-only projection; crash-safe through a journalled stage inode."""
    state = value['mixed'].setdefault(row['id'], {})
    if state.get('published'):
        return
    stage = original.with_name('.rq102-keep-' + original.name)
    built = 'inode' in state and stage.exists() and stage.lstat().st_ino == state['inode']
    if 'inode' in state and not built and original.lstat().st_ino == state['inode']:
        state['published'] = True; save(settings, value); return  # Renamed before the journal save.
    if not built:
        require(original.lstat().st_ino == row['inode'], 'RESET_DELETE_TARGET_CHANGED')
        for path in (stage, *companions(stage)):
            require(not path.is_symlink(), 'RESET_MIXED_STAGE_UNSAFE')
            path.unlink(missing_ok=True)
        require(shutil.disk_usage(stage.parent).free > GUARD + 3 * row['bytes'], 'RESET_MIXED_CAPACITY')
        shutil.copy2(original, stage)
        if row['action'] == 'payment':
            for source, target in zip(companions(original), companions(stage)):
                if source.exists():
                    shutil.copyfile(source, target)
            cleanup_payment_scratch(stage)
            reset_payment(stage, settings['state_dir'])
        else:
            from data_reset_inventory import voice
            voice(stage, settings, apply=True)
        if os.geteuid() == 0:
            os.chown(stage, row['uid'], row['gid'])
        with stage.open('rb') as stream:
            os.fsync(stream.fileno())
        projected = mixed_state(stage, row['action'], settings)
        require(keep_hashes({'files': [{**row, **projected}], 'postgres': []}) == keep_hashes({'files': [row], 'postgres': []})
                and cleared(row['action'], projected), 'RESET_MIXED_PROJECTION_MISMATCH')
        state['inode'] = stage.lstat().st_ino; save(settings, value)
    for path in companions(original):
        path.unlink(missing_ok=True)  # Its rows are inside the projection; never replay the old WAL over it.
    os.replace(stage, original)
    sync_directory(original.parent)
    state['published'] = True; save(settings, value)


def cleared(action, state):
    if action == 'payment':
        return all(t['clear_rows'] == 0 for t in state['tables'])
    return all(n == 0 for n in state['voiceprint']['clear_counts'].values())


def verify(settings, value, postgres=None, cold=None):
    """After deletion: no planned clear row remains, every retained authority is byte- or row-equal."""
    from data_reset_packages import selections, verify as verify_packages
    plan = value['plan']
    roots = {k: Path(v) for k, v in plan['roots'].items()}
    registry = Path(settings['roots']['owner']) / 'central-storage/capability-registry'
    pins = {registry / (key + '.json') for key, _ in selections(settings['roots']['owner'])}  # Re-seeded below.
    for row in plan['files']:
        path = roots[row['root']] / row['path']
        if row['action'] == 'clear' and path not in pins:
            require(not path.exists() or row['path'] == '.' and not any(path.iterdir()), 'RESET_CLEAR_FILE_REMAINS')
        elif row['action'] == 'keep':
            require(path.is_symlink() or path.exists(), 'RESET_KEEP_MISSING')
            actual = (hashlib.sha256(os.fsencode(os.readlink(path))).hexdigest() if path.is_symlink() else file_hash(path))
            require(actual == row['sha256'], 'RESET_KEEP_HASH_CHANGED')
        elif row['action'] in MIXED:
            require(path.exists(), 'RESET_KEEP_MISSING')
            state = mixed_state(path, row['action'], settings)
            require(keep_hashes({'files': [{**row, **state}], 'postgres': []}) == keep_hashes({'files': [row], 'postgres': []}),
                    'RESET_KEEP_HASH_CHANGED')
            require(cleared(row['action'], state), 'RESET_PEOPLE_REMAIN')
            require(not any(p.exists() for p in companions(path)), 'RESET_CLEAR_FILE_REMAINS')
    if postgres:
        after = {r['table']: r for r in postgres.inventory()}
        for row in plan['postgres']:
            live = after.get(row['table'])
            require(live is not None, 'RESET_KEEP_TABLE_MISSING')
            require(live['keep_sha256'] == row['keep_sha256'], 'RESET_KEEP_HASH_CHANGED')
            if row['action'] != 'keep':
                require(live['clear_rows'] == (1 if row['table'] == 'public.memory_authority_clock' else 0),
                        'RESET_POSTGRES_HISTORY_REMAINS')
        if 'public.memory_authority_clock' in after:
            require(postgres.query('SELECT watermark FROM public.memory_authority_clock WHERE clock_id=true;') == '1',
                    'RESET_POSTGRES_CLOCK_NOT_FRESH')
    if value['cold_mode'] == 'delete':
        require(not {o['path'] for o in plan['cold']} & {o['path'] for o in cold.inventory()}, 'RESET_COLD_REMAINS')
    else:
        seal = {}
        require(cold.inventory(seal=seal) == plan['cold'] and seal == plan['cold_seal'], 'RESET_CUT_COLD_WRITTEN')
    verify_packages(settings['roots']['owner'])
    require(not journal.work_for(settings).exists(), 'RESET_ARCHIVE_REMAINS')
    return {'clear_verified': True, 'keep_verified': True, 'keep_objects': len(keep_hashes(plan)),
            'rows_deleted': sum(r['action'] == 'clear' for r in plan['files']),
            'files_deleted': sum(r['files'] for r in plan['files'] if r['action'] == 'clear'),
            'cold_objects_deleted': len(plan['cold']) if value['cold_mode'] == 'delete' else 0}
