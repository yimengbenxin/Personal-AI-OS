"""Operator-only RQ-102 commands on the current release, under release.lock with stop_writers and start's boundary.

plan      read-only preview: policy rows, counts and the per-device budget.
coverage  read-only: the to-be-deleted set against the cold tier's index and objects.
delete    drain, stop writers and watchdog, migrate, then the delete operation, then start services.
keep-remaining  owner-confirmed final exit while destructive stages remain: kept_remaining, the service starts.
restore-volume  owner-confirmed repair of a lost offsite copy volume marker with the receipt's id.
restore-keep    owner-confirmed restore of the kept set from the owner-declined keep snapshot, writers stopped.
recheck   read-only offsite copy recheck of an offsite copy failure: verified with no stage left resolves to deleted; with stages left
          --owner-confirmed returns to deleting only if no writer has started since the cut.

A writer start since the cut is read from Docker's own record (started or created after the cut, running, or gone),
not only from ours: a manual `docker compose up` counts the same as a start through release.py.
"""
import json
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import re
from pathlib import Path
import time

import data_reset
import data_reset_delete
import data_reset_host
import data_reset_manifest as journal
import release_notice
from data_reset_policy import RESET_ID, declined, require
from staging_snapshot_stack import writers


def state_dir(host):
    return host.lock_path().parent / 'data-reset'


def current(host):
    """The operation's journal as stored, for the release lifecycle's own decisions (the engine binds its roots)."""
    path = state_dir(host) / ('data-reset-' + RESET_ID + '.json')
    return json.loads(path.read_text()) if path.exists() else None


NEW_RESET = 'start a new reset attempt: a new cut, a new K: copy and a new plan'
KEEP_THEN_NEW = 'keep-remaining --owner-confirmed, then ' + NEW_RESET  # writers ran while stages were left
UNVERIFIABLE = ('RQ-102 删除已完成。删除后的本机验证没能在服务启动前做完；服务启动后已无法再核对，所以记为"无法验证"，'
                '不是失败。')


def guard_start(host):
    """Only an unfinished destructive stage fences service start (data_reset_manifest.fenced). Every owner notice
    the journal implies is queued again first, fenced or not (same id: the outbox and the gateway deduplicate), and
    every start it lets through after the cut is recorded in the journal before the writers run."""
    if 'data_reset' not in host.config:
        return
    journal.cleanup_scratch({'state_dir': str(state_dir(host))})
    value = current(host)
    notify(host, value)
    require(not journal.held(value), 'RESET_RECOVERY_REQUIRED')
    record_start(host, value, time.time())


def record_start(host, value, at):
    """The first writer start after the cut, kept in the journal: from then on the old plan no longer describes the data."""
    if value is not None and value['state'] not in journal.PREPARED and 'writers_started_at' not in value:
        value['writers_started_at'] = at
        journal.save(state_dir(host) / ('data-reset-' + RESET_ID + '.json'), value)
    return value


def notify(host, value):
    """The notices are projections of the persisted journal: any failure fact (also one kept by keep-remaining)."""
    from release import notice
    if value is not None and 'backup_failure' in value:
        queue_alert(host, value)
    if value is not None and value.get('keep_restore_failure'):
        failure = value['keep_restore_failure']
        notice(host, 'reset-keep-restore-failed', restore_id(value), restore_alert(failure), fixed=True,
               captured_at=stamp(failure['at']))
    if value is not None and (value.get('verification') or {}).get('unverifiable'):
        notice(host, 'reset-local-unverifiable', value['plan']['preimage'], UNVERIFIABLE + (
            '本机保留数据快照仍在。' if value.get('owner_declined') else '离线备份盘保留副本另行核对，不受影响。'), fixed=True,
               captured_at=stamp(value['verification']['at']))


def expired_keep_snapshot(host):
    """The owner-declined keep snapshot lives while the release that made it is current. The next release's prune
    (the current+previous retention) removes it; a fenced reset keeps it for its remaining originals."""
    path = state_dir(host) / ('keep-snapshot-' + RESET_ID)
    if 'data_reset' not in host.config or not path.is_dir() or journal.held(current(host)):
        return None
    receipt = path / 'keep-snapshot.json'
    made = json.loads(receipt.read_text()).get('release') if receipt.is_file() else None
    return None if made == str(host.release('current').resolve()) else str(path)


def stamp(at):
    return datetime.fromtimestamp(at, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def inspect(container):
    """Docker's own record of one container: its state (with StartedAt) and its creation time."""
    import subprocess
    return json.loads(subprocess.run(['docker', 'inspect', '--format', '{"State":{{json .State}},"Created":'
                                      '{{json .Created}}}', container], check=True, capture_output=True, text=True).stdout)


def writer_services(host):
    release = host.release('current')
    return writers(release, host.definition(release)['services'], suffix=host.suffix)


def writer_records(host, run):
    """Every writer container's Docker record, or None for a writer whose container does not exist."""
    rows = {}
    for service in writer_services(host):
        found = run(['ps', '-aq', service], capture_output=True, text=True).stdout.strip()
        key = service.removesuffix(host.suffix) if host.suffix else service
        rows[key] = inspect(found) if found else None
    return rows


def seconds(text):
    """Docker's RFC 3339 UTC time with nanoseconds, as epoch seconds."""
    whole, _, fraction = text.rstrip('Z').partition('.')
    return datetime.fromisoformat(whole).replace(tzinfo=timezone.utc).timestamp() + float('0.' + (fraction or '0'))


def writers_ran(host, run, value):
    """Docker's record against the cut (`backup_started_at`): a writer running, started or (re)created after the cut,
    or gone since, ran. Writers are stopped at the cut, so only a start after it can explain any of these."""
    if value is None or value['state'] in journal.PREPARED + ('kept_remaining', 'deleted'):
        return value
    cut = value['backup_started_at']
    for row in writer_records(host, run).values():
        if row is None or row['State']['Running'] or max(seconds(row['State']['StartedAt']), seconds(row['Created'])) > cut:
            return record_start(host, value, time.time())
    return value


def stopped(host, run):
    active = run(['ps', '--status', 'running', '--services'], capture_output=True, text=True).stdout.split()
    require(not set(active) & set(writer_services(host)), 'RESET_WRITERS_NOT_STOPPED')
    # Also reject a forced/failed exit; a partially flushed native WAL is not an acceptable cut.
    for row in writer_records(host, run).values():
        if row is not None:
            state = row['State']
            require(state['Status'] == 'exited' and state['ExitCode'] in (0, 143), 'RESET_WRITER_EXIT_UNCLEAN')


@contextmanager
def snapshot_fence(settings):
    if not settings.get('snapshot_lock'):
        yield; return
    with Path(settings['snapshot_lock']).open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('RESET_SNAPSHOT_BUSY') from None
        yield


def alert(value):
    """The owner alert, built only from the persisted failure fact; the outbox and the receipt carry the same text."""
    failure = value['backup_failure']
    names = ', '.join(row['rel'] for row in failure['failed'][:20])
    if failure.get('check') == 'snapshot':
        return ('RQ-102 删除中途复核本机保留数据快照失败（' + failure['failed'][0]['problem'] + '）：已停止后续删除，'
                '尚未删除的原件全部保留，服务暂停到主人确认「保留剩余数据并启动」。快照不会被自动删除。')
    if failure.get('check') == 'local':
        source = ('本机保留数据快照仍在，可用于恢复保留的设置。' if value.get('owner_declined') else '离线备份盘副本不会被自动删除。')
        return ('RQ-102 删除已全部完成，但删除后的本机验证失败（' + failure['failed'][0]['problem'] + '）：保留的数据可能'
                '已被改变，或应删的数据仍在。这很严重，请主人尽快检查。服务已照常启动，' + source)
    head = ('RQ-102 删除中途复验 离线备份盘保留副本失败：已停止后续删除，尚未删除的原件全部保留，服务暂停到主人确认'
            '「保留剩余数据并启动」。' if failure['remaining'] else
            'RQ-102 删除已全部完成，但 离线备份盘保留副本复验失败；服务已照常启动。')
    return (head + '离线备份盘副本不会被自动删除。请主人检查产物：' + names[:3000]
            + f'（共 {len(failure["failed"])} 项，完整清单在本次重置回执中。）')


def restore_alert(failure):
    names = ', '.join(row['rel'] for row in failure['bad'][:20])
    return ('RQ-102 恢复保留数据前的核对没有通过（' + failure['bad'][0]['problem'] + '）：没有改动任何数据，服务暂停。'
            '请主人选择：修好快照后再次「恢复保留数据」，或确认「保留剩余数据并启动」。核对未通过的项目：' + names[:3000]
            + f'（共 {len(failure["bad"])} 项）。')


def restore_id(value):
    fact = json.dumps(value['keep_restore_failure'], sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return value['plan']['preimage'] + ':' + hashlib.sha256(fact.encode()).hexdigest()[:16]


def failure_id(value):
    """The identity of the persisted failure fact: the same fact is the same notice, a new fact is a new one."""
    fact = json.dumps(value['backup_failure'], sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return value['plan']['preimage'] + ':' + hashlib.sha256(fact.encode()).hexdigest()[:16]


def queue_alert(host, value):
    """Through the existing owner outbox; delivered once gateway and hermes are healthy (release.deliver_notices).
    The gateway answers 409 to one id with other bytes, so a new fact gets a new id, and the alerts and the
    resolution an older fact left undelivered are withdrawn: he is never told the stale story."""
    from release import notice
    fact, directory = failure_id(value), host.lock_path().parent / 'notices'
    for kind in ('reset-backup-failed', 'reset-backup-resolved'):
        release_notice.withdraw(directory, kind, value['plan']['preimage'], keep=f'reset-backup-failed:{fact}')
    notice(host, 'reset-backup-failed', fact, alert(value), fixed=True,
           captured_at=stamp(value['backup_failure']['at']))


def host_copy_failed(host, settings, artifacts):
    """The kit's offsite copy recheck after deleting host legacy trees found damage: the same failure fact and alert."""
    value = journal.load(settings)
    require(value is not None and value['state'] == 'deleted', 'RESET_HOST_FAILURE_STATE')
    data_reset_delete.failed(settings, value, artifacts, 'host')
    queue_alert(host, value)


def code_of(error, prefix='RESET_'):
    """Only a fixed code crosses the CLI: subprocess and parser exceptions can carry credentials or row text."""
    text = str(error)
    return text if re.fullmatch(prefix + r'[A-Z0-9_]+', text) else 'RESET_OPERATION_FAILED'


def report(host, code):
    """The switch receipt after a failure past the point of no return, printed before any recovery start:
    the original error code, the state and, if failed, the owner alert."""
    value = current(host)
    if value and value['state'] in journal.FORWARD:
        print(json.dumps({'error': code, 'state': value['state'], 'fenced': journal.fenced(value),
                          'plan': value['review']['plan_digest'],
                          'receipt': str(state_dir(host) / ('data-reset-' + RESET_ID + '.json')),
                          **({'backup_failure': value['backup_failure'], 'owner_alert': alert(value)}
                             if value['state'] == 'backup_failed' else {})}, sort_keys=True, ensure_ascii=False))


def hook(host, release, run, receipt, args, capacity_check=None):
    stopped(host, run)
    settings, pg, cold = data_reset_host.context(host, release, cold=True)
    with snapshot_fence(settings):
        try:
            receipt['data_reset'] = data_reset.delete(settings, pg, cold, cold_mode=args.cold,
                                                    backup_command=args.backup_command, capacity_check=capacity_check)
        finally:
            notify(host, journal.load(settings))  # Every persisted failure fact or note reaches the owner.


def resume_watchdog(host, release, run, stopped):
    guard_start(host)
    # The armed contract is the authority; reset cannot recreate an owner-retired watchdog.
    if (stopped and stopped.get('watchdog_was_running')
            and (host.lock_path().parent / 'release.json').exists()):
        run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'release-watchdog' + host.suffix], capture_output=True)


def keep_remaining(host, release):
    """The owner-confirmed exit while destructive stages remain: record his choice, start, deliver any alert."""
    from release import deliver_notices, start
    settings, _, _ = data_reset_host.context(host, release, cold=False)
    value = data_reset_delete.keep_remaining(settings)
    run = host.runner(release)
    start(host, release, run, {})
    resume_watchdog(host, release, run, {'watchdog_was_running': True})  # The failed run stopped it.
    deliver_notices(host)
    print(json.dumps({'state': value['state'], 'fenced': journal.fenced(value), 'kept': value.get('kept'), 'next': NEW_RESET,
                      **({'keep_restore_declined': value['keep_restore_declined']} if 'keep_restore_declined' in value else {}),
                      **({'backup_failure': value['backup_failure'], 'owner_alert': alert(value)}
                         if 'backup_failure' in value else {})}, sort_keys=True, ensure_ascii=False))


def recheck(host, release, args):
    """Read-only: the same offsite copy recheck; a resolved failure tells the owner, more deletion needs his confirmation."""
    from release import deliver_notices, notice
    settings, _, _ = data_reset_host.context(host, release, cold=False)
    writers_ran(host, host.runner(release), journal.load(settings))  # Docker's record, before any resume decision.
    value = data_reset_delete.recheck(settings, args.backup_command, getattr(args, 'owner_confirmed', False))
    if value['state'] == 'deleted':
        notice(host, 'reset-backup-resolved', value['plan']['preimage'],
               'RQ-102 离线备份盘保留副本复验已通过，此前的告警已解除；删除已确认完成。', fixed=True)
        deliver_notices(host)
    nxt = (None if value['state'] == 'deleted' else 'delete' if value['state'] == 'deleting' else
           KEEP_THEN_NEW if 'writers_started_at' in value else 'recheck --owner-confirmed')
    print(json.dumps({'state': value['state'], 'fenced': journal.fenced(value), 'k_check': 'verified', 'next': nxt},
                     sort_keys=True))


def restore_volume(host, release, args):
    """The owner's repair of a lost offsite copy volume marker (see data-reset.md): the receipt's id goes back only where the
    accepted copy bound to it still verifies; the receiver decides and nothing else changes."""
    from data_reset_backup import run
    settings, _, _ = data_reset_host.context(host, release, cold=False)
    value = journal.load(settings)
    require(value is not None and 'volume' in (value.get('backup_receipt') or {}), 'RESET_RECEIPT_PREDATES_VOLUME')
    state = Path(settings['state_dir'])
    print(json.dumps(run(args.backup_command, state / 'data-reset-volume.json', state / 'data-reset-backup.log',
                         '--restore-volume', value['backup_receipt']['volume']), sort_keys=True))


def restore_keep(host, release, args):
    """The owner's restore of the kept set from the owner-declined keep snapshot (see data-reset.md), writers stopped."""
    from release import deliver_notices, start, stop_writers
    from release_checks import drain
    import data_reset_keep
    settings, pg, _ = data_reset_host.context(host, release, cold=False)
    value = journal.load(settings)
    require(value is not None and value.get('owner_declined'), 'RESET_KEEP_SNAPSHOT_MISSING')
    run = host.runner(release)
    require(drain(run, host.suffix)['passed'], 'RESET_DRAIN_FAILED')
    stopped_writers = stop_writers(host, run, stop_watchdog=True)
    if journal.held(value):  # the run that holds the service stopped the watchdog too; a start resumes it
        stopped_writers['watchdog_was_running'] = True
    try:
        stopped(host, run)
        at = time.time()
        result = data_reset_keep.restore(settings, value, pg, datetime.fromtimestamp(at, timezone.utc).strftime('%Y%m%dT%H%M%SZ'))
        value = journal.load(settings)
        if result['verified']:  # a later success resolves an earlier failed attempt
            value.pop('keep_restore_failure', None)
            value['keep_restore'] = {'at': at, **{key: result[key] for key in ('restored_files', 'set_aside', 'postgres')}}
            release_notice.withdraw(host.lock_path().parent / 'notices', 'reset-keep-restore-failed', value['plan']['preimage'])
        else:  # nothing changed: the fact holds the service until the owner chooses (journal.held)
            value['keep_restore_failure'] = {'at': at, 'bad': result['bad']}
        journal.save(journal.path_for(settings), value)
        notify(host, value)
    finally:
        if not journal.held(current(host)):  # An unfinished stage or a failed keep restore keeps the writers stopped.
            start(host, release, run, {})
            resume_watchdog(host, release, run, stopped_writers)
            deliver_notices(host)
    print(json.dumps(result, sort_keys=True, ensure_ascii=False))
    require(result['verified'], 'RESET_KEEP_RESTORE_UNVERIFIED')


def command(host, args, *, capacity_check=None):
    try:
        if args.action == 'keep-remaining':
            require(getattr(args, 'owner_confirmed', False), 'RESET_OWNER_CONFIRMATION_REQUIRED')
        if args.action in ('recheck', 'restore-volume'):
            require(bool(getattr(args, 'backup_command', None)), 'RESET_RECHECK_ARGUMENTS')
        if args.action in ('restore-volume', 'restore-keep'):
            require(getattr(args, 'owner_confirmed', False), 'RESET_OWNER_CONFIRMATION_REQUIRED')
        if args.action == 'delete':
            require(getattr(args, 'operator_apply_rq102', False), 'RESET_OPERATOR_FLAG_REQUIRED')
            k_copy = args.cold == 'delete' and not declined(host.config.get('data_reset') or {})
            require(args.cold in ('untouched', 'delete') and bool(args.backup_command) == k_copy, 'RESET_DELETE_ARGUMENTS')
        with host.locked():
            release = host.release('current')
            if args.action in ('plan', 'coverage'):
                cold = args.action == 'coverage' or getattr(args, 'cold', None) == 'delete'
                settings, pg, cold = data_reset_host.context(host, release, cold=cold)
                result = (data_reset.plan(settings, pg, cold) if args.action == 'plan' else
                          data_reset.coverage(settings, pg, cold, verify_hashes=getattr(args, 'verify_hashes', False)))
                print(json.dumps(result, sort_keys=True)); return
            if args.action == 'keep-remaining':
                return keep_remaining(host, release)
            if args.action == 'recheck':
                return recheck(host, release, args)
            if args.action == 'restore-volume':
                return restore_volume(host, release, args)
            if args.action == 'restore-keep':
                return restore_keep(host, release, args)
            # A final `kept_remaining` refuses before any drain or stop; the engine refuses it the same way.
            require((current(host) or {}).get('state') != 'kept_remaining', 'RESET_KEPT_REMAINING_FINAL')
            from release import deliver_notices, start, stop_writers
            from release_checks import drain
            recovering = (current(host) or {}).get('state') in journal.FORWARD
            run = host.runner(release)
            # Writers that ran while stages were left wrote data the old plan would delete: refuse, never drain on.
            require(not journal.stale(writers_ran(host, run, current(host))), 'RESET_WRITERS_RAN_SINCE_CUT')
            active = set(run(['ps', '--status', 'running', '--services'], capture_output=True, text=True).stdout.split()) \
                if recovering else set()
            # A fenced operation stopped its writers; live ones after the last stage still need the release drain.
            if not recovering or active & set(writer_services(host)):
                require(drain(run, host.suffix)['passed'], 'RESET_DRAIN_FAILED')
            stopped_writers = stop_writers(host, run, stop_watchdog=True)
            if recovering:
                # The interrupted run stopped the watchdog; finishing forward restores the normal stack.
                stopped_writers['watchdog_was_running'] = stopped_writers['watchdog_stopped']
            receipt = {}
            try:
                if recovering:
                    hook(host, release, run, receipt, args, capacity_check)
                    start(host, release, run, receipt)
                else:
                    start(host, release, run, receipt,
                          before_services=lambda: hook(host, release, run, receipt, args, capacity_check))
            except BaseException as error:
                code = code_of(error) if isinstance(error, ValueError) else 'RESET_OPERATION_FAILED'
                report(host, code)  # First: a failing recovery start must never hide this failure.
                try:
                    guard_start(host)
                except ValueError as fence:
                    # An unfinished destructive stage keeps writers stopped; report the operation's own error.
                    if str(fence) != 'RESET_RECOVERY_REQUIRED':
                        raise
                else:
                    try:  # Nothing was deleted, or every stage is done: the service runs, then the outbox delivers.
                        start(host, release, run, {})
                        resume_watchdog(host, release, run, stopped_writers)
                        deliver_notices(host)
                    except Exception as failure:
                        raise ValueError(code + ';RECOVERY_START_' + code_of(failure, '')) from None
                raise
            resume_watchdog(host, release, run, stopped_writers)
            deliver_notices(host)
            print(json.dumps(receipt['data_reset'], sort_keys=True))
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) and re.fullmatch(
            r'RESET_[A-Z0-9_]+(;RECOVERY_START_[A-Z0-9_]+)?', str(error)) else 'RESET_OPERATION_FAILED'
        if code in ('RESET_KEPT_REMAINING_FINAL', 'RESET_WRITERS_RAN_SINCE_CUT', 'RESET_RECEIPT_PREDATES_VOLUME'):
            print(json.dumps({'error': code, 'next': KEEP_THEN_NEW if code == 'RESET_WRITERS_RAN_SINCE_CUT' else NEW_RESET},
                             sort_keys=True))
        raise RuntimeError(code) from None
