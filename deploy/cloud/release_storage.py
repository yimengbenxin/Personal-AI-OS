"""The prospective independent hot-snapshot charge shared by release preflight and records activation."""
import json
import os
from pathlib import Path
import subprocess

SNAPSHOT_AUTHORITY = '01-product-half-finished/backend/services/personal-aios-integration/src/archive-snapshot.ts'


def hot_snapshot_budget(config, authority=None):
    root = Path(os.path.expandvars(config['storage_root'])).resolve()
    if authority is None:
        authority = (Path(__file__).resolve().parents[2] / SNAPSHOT_AUTHORITY).read_text()
    code = authority + '\nconsole.log(JSON.stringify(await snapshotCharge(' + json.dumps(str(root)) + \
        ',true,(ok,code)=>{if(!ok)throw Error(code)})));\n'
    charge = json.loads(subprocess.run(['node', '--input-type=module-typescript'], input=code,
                        check=True, capture_output=True, text=True).stdout)
    target = Path(charge['target'])
    target = target if target.exists() else root
    size, inodes = charge['bytes'] + 4096 * charge['inodes'], charge['inodes']
    volume = os.statvfs(target)
    free = volume.f_bavail * volume.f_frsize
    tier = config.get('archive_tiering', {})
    reserve = max(tier.get('min_free_bytes', 0), 12884901888)
    reserve_inodes = tier.get('min_free_inodes', charge['reserve_inodes'])
    return {'hot_copy_bytes': size, 'hot_copy_inodes': inodes, 'free_bytes': free,
            'reserve_bytes': reserve, 'reserve_inodes': reserve_inodes, 'required_bytes': size + reserve,
            'required_inodes': inodes + reserve_inodes,
            'passed': free >= size + reserve and volume.f_favail >= inodes + reserve_inodes,
            'filesystem': {'path': str(target), 'device': target.stat().st_dev,
                'bytes_free': free, 'bytes_total': volume.f_blocks * volume.f_frsize,
                'inodes_free': volume.f_favail, 'inodes_total': volume.f_files}}
