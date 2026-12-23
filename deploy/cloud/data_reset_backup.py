# AI_NATIVE_SPEC
# role: infra
# responsibility: Generate RQ-102 backup plans and validate write-once offsite backup receipts and trusted backup executables.
# invariants: Enforces absolute, root-or-self-owned non-group/world-writable backup commands and exact plan_digest/schema receipt verification.
# forbidden: Do not accept unverified receipts, relative/untrusted backup binaries, or mutate accepted backup artifacts.
# entry_usage: Imported by data_reset_delete.py and data_reset tests to gate destructive reset stages on verified backups.
"""The backup boundary accepts only a verified receipt covering exactly what the product must copy.
Accepted artifacts are write-once. The same receiver re-verifies them before and after deletion."""
import json
import os
from pathlib import Path
import re
import stat as kind
import subprocess
import time

from data_reset_policy import RESET_ID, require

PLAN = 'paios.rq102.backup-plan.v1'
RECEIPT = 'paios.rq102.backup-receipt.v1'
HEX = re.compile(r'[0-9a-f]{64}')
RECEIPT_KEYS = {'schema', 'reset_id', 'plan_digest', 'verified', 'verified_at', 'destination', 'volume',
                'manifest_sha256', 'local', 'postgres', 'mixed_originals', 'cold'}
MAX_RECEIPT = 64 << 20
SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'


def document(settings, plan, archive, cold_mode, cold_access):
    roots = plan['roots']
    local = [{'row': r['id'], 'root': r['root'], 'path': str(Path(roots[r['root']]) / r['path']), 'type': r['type'],
              'files': r['files'], 'directories': r['directories'], 'bytes': r['bytes'], 'device': r['device']}
             for r in plan['files'] if r['action'] == 'clear']
    mixed = []
    for r in plan['files']:
        if r['action'] in ('voiceprint', 'payment'):
            original = Path(roots[r['root']]) / r['path']
            mixed.append({'path': str(original), 'bytes': r['bytes'], 'sha256': r['original_sha256']})
            mixed += [{'path': str(Path(roots[r['root']]) / c['path']), 'bytes': c['bytes'], 'sha256': c['sha256']}
                      for c in r.get('companions', [])]
    seal = plan['cold_seal'] or {}
    return {'schema': PLAN, 'reset_id': RESET_ID, 'plan_digest': plan['preimage'], 'created_at': time.time(),
            'local': local, 'postgres': archive,
            'mixed_originals': mixed,
            'cold': {'mode': cold_mode, **({'access': cold_access} if cold_mode == 'delete' else {}),
                     'objects': [{'path': o['path'], 'size': o['bytes'], 'etag': seal[o['path']][0]} for o in plan['cold']]}}


def trusted(command):
    """The operator names an absolute executable that only root or this user can change."""
    path = Path(command)
    require(path.is_absolute(), 'RESET_BACKUP_COMMAND_UNSAFE')
    info = path.lstat()
    require(kind.S_ISREG(info.st_mode) and info.st_mode & 0o111 and not info.st_mode & 0o022
            and info.st_uid in (0, os.geteuid()), 'RESET_BACKUP_COMMAND_UNSAFE')
    return str(path)


def run(command, receipt_path, log_path, *arguments):
    """`COMMAND PLAN RECEIPT` copies, `COMMAND --verify VOLUME RECEIPT` rescans that volume. It waits as long as
    the copy takes; no product secret crosses argv or the environment."""
    Path(receipt_path).unlink(missing_ok=True)
    descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as log:
        result = subprocess.run([trusted(command), *map(str, arguments), str(receipt_path)], stdin=subprocess.DEVNULL,
                                stdout=log, stderr=subprocess.STDOUT, close_fds=True,
                                env={'PATH': SAFE_PATH, 'LANG': 'C.UTF-8', 'HOME': os.environ.get('HOME', '/')})
    require(result.returncode == 0, 'RESET_BACKUP_COMMAND_FAILED')
    return read_receipt(receipt_path)


def read_receipt(receipt_path):
    path = Path(receipt_path)
    require(path.is_file() and not path.is_symlink(), 'RESET_BACKUP_RECEIPT_MISSING')
    require(path.stat().st_size <= MAX_RECEIPT, 'RESET_BACKUP_RECEIPT_SCHEMA')
    try:
        return json.loads(path.read_bytes())
    except ValueError:
        raise ValueError('RESET_BACKUP_RECEIPT_SCHEMA') from None


class BackupIntegrityError(ValueError):
    """An executed K verification named damaged or missing accepted artifacts."""
    def __init__(self, failed):
        super().__init__('RESET_BACKUP_INTEGRITY')
        self.failed = failed


def reverify(command, settings, value):
    """Bind the receiver's read-only rescan to the one original acceptance receipt: the single binding authority."""
    original = value['backup_receipt']
    require('volume' in original, 'RESET_RECEIPT_PREDATES_VOLUME')  # accepted before the offsite copy marker: a new attempt
    plan = document(settings, value['plan'], value['archive'], 'delete', {})
    state = Path(settings['state_dir'])  # The latest proof stays beside the backup log as evidence.
    proof = run(command, state / 'data-reset-verify.json', state / 'data-reset-backup.log', '--verify', original['volume'])
    if proof.get('verified') is False:
        require(proof['destination'] == original['destination'] and proof['failed'], 'RESET_BACKUP_RECEIPT_SCHEMA')
        raise BackupIntegrityError(proof['failed'])
    count = sum(len(original[key]) for key in ('local', 'mixed_originals', 'cold')) + (original['postgres'] is not None)
    if not (proof['verified'] is True and proof['destination'] == original['destination'] and
            proof['plan_digest'] == plan['plan_digest'] and proof['manifest_sha256'] == original['manifest_sha256'] and proof['count'] == count):
        raise BackupIntegrityError([{'rel': 'accepted receipt', 'problem': 'BINDING_CHANGED'}])
    value['backup_receipt'] = {**original, 'verified_at': proof['verified_at']}
    return validate(plan, value['backup_receipt'])


def items(values, key, code):
    require(isinstance(values, list) and all(isinstance(v, dict) and isinstance(v.get(key), str) for v in values), code)
    result = {v[key]: v for v in values}
    require(len(result) == len(values), code)
    return result


def exact(value, keys, code):
    require(isinstance(value, dict) and set(value) == set(keys), code)


def validate(plan, receipt):
    """Same operation, every planned item exactly once with the facts the product knows, and verified."""
    require(isinstance(receipt, dict) and set(receipt) == RECEIPT_KEYS and receipt['schema'] == RECEIPT, 'RESET_BACKUP_RECEIPT_SCHEMA')
    require(receipt['reset_id'] == RESET_ID and receipt['plan_digest'] == plan['plan_digest'], 'RESET_BACKUP_RECEIPT_PLAN')
    require(receipt['verified'] is True and isinstance(receipt['verified_at'], str) and receipt['verified_at']
            and isinstance(receipt['destination'], str) and receipt['destination']
            and isinstance(receipt['manifest_sha256'], str) and HEX.fullmatch(receipt['manifest_sha256'])
            and isinstance(receipt['volume'], str) and re.fullmatch(r'[0-9a-f]{32}', receipt['volume']),
            'RESET_BACKUP_RECEIPT_UNVERIFIED')
    local = items(receipt['local'], 'row', 'RESET_BACKUP_RECEIPT_LOCAL')
    planned = {r['row']: r for r in plan['local']}
    require(local.keys() == planned.keys(), 'RESET_BACKUP_RECEIPT_LOCAL')
    for row, value in local.items():
        expected = planned[row]
        exact(value, ('row', 'files', 'bytes', 'pack_sha256', 'members'), 'RESET_BACKUP_RECEIPT_LOCAL')
        require(value['files'] == expected['files'] and value['bytes'] == expected['bytes']
                and value['members'] == expected['files'] + expected['directories']
                and isinstance(value['pack_sha256'], str) and HEX.fullmatch(value['pack_sha256']), 'RESET_BACKUP_RECEIPT_LOCAL')
    if plan['postgres'] is None:
        require(receipt['postgres'] is None, 'RESET_BACKUP_RECEIPT_POSTGRES')
    else:
        exact(receipt['postgres'], ('sha256', 'bytes'), 'RESET_BACKUP_RECEIPT_POSTGRES')
        require(receipt['postgres']['sha256'] == plan['postgres']['sha256'] and receipt['postgres']['bytes'] == plan['postgres']['bytes'],
                'RESET_BACKUP_RECEIPT_POSTGRES')
    mixed = items(receipt['mixed_originals'], 'path', 'RESET_BACKUP_RECEIPT_MIXED')
    planned = {m['path']: m for m in plan['mixed_originals']}
    require(mixed.keys() == planned.keys() and all(set(v) == {'path', 'sha256'} and v['sha256'] == planned[k]['sha256']
                                                  for k, v in mixed.items()), 'RESET_BACKUP_RECEIPT_MIXED')
    cold = items(receipt['cold'], 'path', 'RESET_BACKUP_RECEIPT_COLD')
    planned = {o['path']: o for o in plan['cold']['objects']}
    require(cold.keys() == planned.keys(), 'RESET_BACKUP_RECEIPT_COLD')
    for path, value in cold.items():
        exact(value, ('path', 'size', 'sha256'), 'RESET_BACKUP_RECEIPT_COLD')
        pack = re.fullmatch(r'([0-9a-f]{64})\.l5pack', path)
        require(value['size'] == planned[path]['size'] and isinstance(value['sha256'], str) and HEX.fullmatch(value['sha256'])
                and (not pack or value['sha256'] == pack[1]), 'RESET_BACKUP_RECEIPT_COLD')
    return {'destination': receipt['destination'], 'manifest_sha256': receipt['manifest_sha256'],
            'verified_at': receipt['verified_at'], 'local_rows': len(local), 'cold_objects': len(cold),
            'mixed_originals': len(mixed), 'postgres': plan['postgres'] is not None}
