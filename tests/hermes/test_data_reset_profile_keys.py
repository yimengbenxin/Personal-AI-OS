"""Profile gateway keys are authorization data and must survive the owner-declined reset."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'deploy/cloud'))
import data_reset_keep as keep
from data_reset_inventory import inventory
from data_reset_policy import RESET_ID


def test_profile_gateway_keys_are_inventoried_snapshotted_and_restored(tmp_path):
    tmp_path = tmp_path.resolve()
    roots = {role: tmp_path / role for role in ('owner', 'hermes', 'errands', 'secrets')}
    for path in roots.values():
        path.mkdir()
    state = tmp_path / 'state'
    state.mkdir()
    settings = {'id': RESET_ID, 'roots': {role: str(path) for role, path in roots.items()}, 'state_dir': str(state)}
    originals = {}
    for n in range(4):
        relative = f'profiles/synthetic-{n}/gateway-internal.key'
        path = roots['hermes'] / relative
        path.parent.mkdir(parents=True)
        value = f'synthetic-profile-key-{n}'.encode()
        path.write_bytes(value)
        originals[relative] = value
    neighbor = roots['hermes'] / 'profiles/synthetic-0/gateway-internal.key.old'
    neighbor.write_bytes(b'synthetic old data')

    plan = inventory(settings)
    entries = {row['path']: row for row in plan['files'] if row['root'] == 'hermes'}
    assert all(entries[path]['action'] == 'keep' for path in originals)
    assert entries['profiles/synthetic-0/gateway-internal.key.old']['action'] == 'clear'
    value = {'plan': plan}
    receipt = keep.take(settings, value, None)
    keep.verify(settings, value, None)
    for relative, expected in originals.items():
        assert (Path(receipt['path']) / 'hermes' / relative).read_bytes() == expected
    for n, relative in enumerate(originals):
        path = roots['hermes'] / relative
        if n % 2:
            path.write_bytes(b'synthetic changed value')
        else:
            path.unlink()
    restored = keep.restore(settings, value, None, 'synthetic')
    assert restored['verified'] and len(restored['restored_files']) == 4
    assert all((roots['hermes'] / path).read_bytes() == expected for path, expected in originals.items())
