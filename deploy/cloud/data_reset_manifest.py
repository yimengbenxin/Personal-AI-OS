# AI_NATIVE_SPEC
# role: infra
# responsibility: Persist and query the private durable RQ-102 deletion journal across planned, backing_up, deleting, finishing, and backup_failed states.
# invariants: Writes journal JSON atomically with 0600 permissions and fsync; accurately reports fenced, held, and stale writer conditions.
# forbidden: Do not permit resuming a stale plan after writers have started or bypass atomic fsync persistence.
# entry_usage: Imported by data_reset_delete.py, data_reset_keep.py, and release lifecycle checks to inspect and update reset journal state.
"""Private durable journal of the one delete operation. Size is O(rows + cold objects), saved per phase."""
import json
import os
from pathlib import Path
import shutil

from data_reset_policy import RESET_ID, require, sync_directory

FORMAT = 'rq102.delete.v1'
PREPARED = ('planned', 'backing_up')  # Nothing deleted: a failure discards these, data stays as it was.
FORWARD = ('deleting', 'finishing', 'backup_failed')   # A validated receipt exists: retries only move forward.
STAGES = ('postgres', 'mixed', 'local', 'packages', 'epoch', 'cold', 'artifacts')


def remaining(value):
    return [name for name in STAGES if name not in value.get('done', [])]


def fenced(value):
    """Services wait only while a destructive stage is left: `deleting`, or an offsite copy failure before the last stage.
    Once the last one is done (persisted at once as `finishing`) every check is a post-deletion check: it decides
    the owner alert and the receipt, never the service. `keep-remaining` ends the reset as `kept_remaining`."""
    return value is not None and value['state'] in ('deleting', 'backup_failed') and bool(remaining(value))


def held(value):
    """Service start waits while a destructive stage is left (fenced) and while the owner's keep restore found the
    snapshot unusable (nothing changed) until he chooses: restore again, or keep-remaining."""
    return fenced(value) or bool(value is not None and value.get('keep_restore_failure'))


def stale(value):
    """Writers ran since the cut while destructive stages were left: the old plan never resumes (a new reset does)."""
    return fenced(value) and 'writers_started_at' in value


def save(path, value):
    path = Path(path); path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_suffix('.tmp')
    with temporary.open('w') as stream:
        os.chmod(temporary, 0o600); json.dump(value, stream, sort_keys=True)
        stream.flush(); os.fsync(stream.fileno())
    temporary.replace(path); sync_directory(path.parent)


def path_for(settings):
    return Path(settings['state_dir']) / ('data-reset-' + RESET_ID + '.json')


def work_for(settings):
    """Operation files that hold owner data (the PG clear archive) or describe it; removed when finished."""
    return Path(settings['state_dir']) / RESET_ID


def load(settings):
    path = path_for(settings)
    if not path.exists():
        return None
    require(not path.is_symlink(), 'RESET_RECEIPT_SCOPE')
    row = json.loads(path.read_text())
    if row.get('format') != FORMAT:
        # An N15 quarantine journal has no supported persisted contract; refuse rather than guess its state.
        raise ValueError('RESET_JOURNAL_FORMAT')
    require(row['id'] == RESET_ID and row['roots'] == settings['roots'], 'RESET_RECEIPT_BINDING')
    return row


def discard(settings):
    """Remove an unfinished pre-receipt operation: its archive, plan and receipt. Product data is untouched."""
    work = work_for(settings)
    if work.exists():
        require(work.is_dir() and not work.is_symlink(), 'RESET_WORK_UNSAFE')
        shutil.rmtree(work)
    path_for(settings).unlink(missing_ok=True)
    sync_directory(Path(settings['state_dir']))


def cleanup_scratch(settings):
    for path in Path(settings['state_dir']).glob('.inspection-*'):
        if path.is_symlink():
            path.unlink()
        elif path.is_dir():
            shutil.rmtree(path)
