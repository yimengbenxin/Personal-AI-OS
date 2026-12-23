# AI_NATIVE_SPEC
# role: infra
# responsibility: Provide the RQ-102 one-time history deletion entry points for epoch rotation, read-only planning, deletion, and coverage.
# invariants: Rotates owner history epoch atomically with fsync/0600 permissions and delegates planning/deletion under release writer fences.
# forbidden: Do not start or stop services directly or delete data outside the release lifecycle writer fence.
# entry_usage: Imported by release_data_reset.py and deploy/cloud tests to plan, execute, and verify RQ-102 history resets.
"""RQ-102 one-time history deletion; the release lifecycle owns every writer fence."""
import json
import os
from pathlib import Path
from uuid import uuid4

from data_reset_policy import EPOCH_PATH, sync_directory


def epoch(settings):
    """Rotate the history epoch so every client drops its local history copy."""
    root = Path(settings['roots']['owner']); path = root/EPOCH_PATH
    path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    value = uuid4().hex; temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value)); temporary.chmod(0o600)
    if os.geteuid() == 0:
        info = root.stat(); os.chown(path.parent,info.st_uid,info.st_gid); os.chown(temporary,info.st_uid,info.st_gid)
    with temporary.open('rb') as stream:
        os.fsync(stream.fileno())
    temporary.replace(path); sync_directory(path.parent)
    return value


def plan(settings, postgres=None, cold=None):
    """Read-only preview: the same inventory, review and budget the delete operation uses."""
    from data_reset_cut import capacity, review
    from data_reset_inventory import inventory
    report = inventory(settings, postgres, cold)
    return {**review(settings, report)['plan'], 'capacity': capacity(settings, report, postgres, cold)}


def delete(settings, postgres=None, cold=None, *, cold_mode, backup_command=None, capacity_check=None):
    from data_reset_delete import delete as run
    value = run(settings, postgres, cold, cold_mode=cold_mode, backup_command=backup_command, capacity_check=capacity_check)
    keys = ('state', 'cold_mode', 'backup', 'verification', 'history_epoch', 'removed_names', 'cold_deleted', 'seconds',
            'inventory_seconds', 'planned_at', 'archived_at', 'backup_started_at', 'backup_finished_at', 'deleted_at',
            'capacity_check')
    return {**{k: value[k] for k in keys if k in value}, 'receipt': str(Path(settings['state_dir'])/('data-reset-RQ-102-N15.json')),
            'plan': value['review']['plan_digest'], 'capacity': value['capacity']}


def coverage(settings, postgres=None, cold=None, *, verify_hashes=False):
    from data_reset_coverage import coverage as run
    return run(settings, postgres, cold, verify_hashes=verify_hashes)
