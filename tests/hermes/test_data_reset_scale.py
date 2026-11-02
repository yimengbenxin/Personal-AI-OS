"""Deployment-scale shape: plan, journal, budget and peak memory must not grow per file.

Default sizes keep CI fast; RQ102_SCALE_NAMES (for example 500000 on a dedicated test host) runs the large measured drill and
RQ102_EVIDENCE_DIR receives its JSON evidence.
"""
import json
import os
from pathlib import Path
import random
import resource
import subprocess
import sys
import time
import tracemalloc

import pytest
from data_reset_fixtures import ROOT, Stores, kit
import data_reset
import data_reset_cut as cut
from data_reset_cold import Cold
from data_reset_inventory import inventory
from data_reset_policy import encoded

# 3,505,739 names: share of names per namespace, and the share of each namespace's names that are
# same-directory hardlink aliases (1,238,115 aliases overall, about 35%).
MIX = [('stream-revisions', 0.266, 0.50), ('media-source-progress', 0.139, 0.0), ('audio-consumer-attempts', 0.128, 0.45),
       ('audio-consumer-accepted', 0.127, 0.45), ('audio-consumer-results', 0.127, 0.45), ('objects', 0.123, 0.20),
       ('media-postarchive-admissions', 0.034, 0.0)]
SMALL = 100  # The remaining 5.6% spread over about one hundred small namespaces.


def production_tree(owner, names, seed=102):
    random.seed(seed)
    storage = owner / 'central-storage'
    plan = [(name, int(names * share), alias) for name, share, alias in MIX]
    rest = names - sum(n for _, n, _ in plan)
    plan += [('small-%03d' % n, rest // SMALL + (n < rest % SMALL), 0.0) for n in range(SMALL)]
    created = aliases = 0
    for name, count, alias in plan:
        directory = storage / name
        directory.mkdir(parents=True, exist_ok=True)
        unique = max(1, count - int(count * alias))
        keys = []
        for n in range(unique):
            key = '%064x' % random.getrandbits(256)
            path = directory / key
            with path.open('wb') as stream:
                if name == 'objects':
                    stream.write(b'\0' * 64)
            keys.append(key)
        for n in range(count - unique):
            os.link(directory / random.choice(keys), directory / ('%064x' % random.getrandbits(256)))
            aliases += 1
        created += count
    return {'names': created, 'aliases': aliases, 'namespaces': len(plan)}


def measured(settings, names, cold=None):
    """Peak Python allocation of planning and sealing, independent of what the fixture itself allocated."""
    tracemalloc.start()
    tracemalloc.reset_peak()
    started = time.monotonic()
    plan = inventory(settings, cold=cold)
    planned = time.monotonic()
    cut.check(settings, plan, cold=cold)
    checked = time.monotonic()
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    return plan, {'names': names, 'plan_bytes': len(encoded(plan)), 'peak_python_bytes': peak,
                  'inventory_seconds': planned - started, 'check_seconds': checked - planned,
                  'rows': len(plan['files']), 'clear_files': sum(r['files'] for r in plan['files'] if r['action'] == 'clear'),
                  'clear_aliases': sum(r.get('aliases', 0) for r in plan['files'] if r['action'] == 'clear')}


def stores_at(path):
    path.mkdir()
    return Stores(path)


def test_plan_journal_budget_and_memory_do_not_grow_per_file(tmp_path):
    results = []
    for names in (2_000, 20_000):
        stores = stores_at(tmp_path / str(names))
        shape = production_tree(Path(stores.roots['owner']), names)
        plan, row = measured(stores.settings, names)
        budget = cut.capacity(stores.settings, plan)
        row.update(shape, required_inodes=max(r['required_inodes'] for r in budget['per_filesystem']),
                   created_inodes=budget['created_inodes'], created_bytes=budget['created_bytes'])
        results.append(row)
    small, large = results
    assert large['clear_files'] >= 10 * small['clear_files'] // 2 and large['clear_aliases'] > 0.3 * large['names']
    assert small['rows'] == large['rows']
    assert abs(large['plan_bytes'] - small['plan_bytes']) < 4096  # Only digit widths of counts change.
    assert large['created_inodes'] == small['created_inodes'] and large['required_inodes'] == small['required_inodes']
    # The N15 formula reserved 2*(objects+1) inodes and 4096 bytes per file on every device.
    assert large['created_inodes'] < 64 and large['required_inodes'] == 100_000  # The configured floor, not per file.
    assert large['peak_python_bytes'] - small['peak_python_bytes'] < 4 * 1024**2


@pytest.mark.skipif(not os.environ.get('RQ102_SCALE_NAMES'), reason='Set RQ102_SCALE_NAMES for the large measured drill')
def test_large_production_shaped_delete_measures_rss_time_and_budget(tmp_path):
    names = int(os.environ['RQ102_SCALE_NAMES'])
    stores = stores_at(tmp_path / 'large')
    started = time.monotonic()
    shape = production_tree(Path(stores.roots['owner']), names)
    built = time.monotonic() - started
    settings = tmp_path / 'settings.json'
    settings.write_text(json.dumps({**stores.settings, 'cold': stores.cold.config, 'backup_command': kit(tmp_path / 'kit')}))
    # A fresh interpreter measures the operation's own peak RSS, not the fixture builder's.
    result = subprocess.run([sys.executable, __file__, str(settings)], capture_output=True, text=True,
                            env={**os.environ, 'PYTHONPATH': os.pathsep.join([str(ROOT / 'deploy/cloud'), str(ROOT / 'tests/hermes'),
                                                                            os.environ.get('PYTHONPATH', '')])})
    assert result.returncode == 0, result.stderr[-2000:]
    evidence = {**json.loads(result.stdout.splitlines()[-1]), **shape, 'fixture_seconds': built}
    if destination := os.environ.get('RQ102_EVIDENCE_DIR'):
        Path(destination).mkdir(parents=True, exist_ok=True)
        (Path(destination) / f'scale-{names}.json').write_text(json.dumps(evidence, indent=2))
    assert evidence['state'] == 'deleted' and not any((Path(stores.roots['owner']) / 'central-storage').glob('stream-revisions'))
    assert evidence['plan_bytes'] < 512 * 1024 and evidence['journal_bytes'] < 1024 * 1024
    assert evidence['peak_python_bytes'] < 64 * 1024**2 and evidence['max_rss_bytes'] < 256 * 1024**2


def measure_delete(path):
    settings = json.loads(Path(path).read_text())
    command = settings.pop('backup_command')
    cold = Cold(settings['cold'])
    plan, row = measured(settings, None, cold)
    started = time.monotonic()
    result = data_reset.delete(settings, None, cold, cold_mode='delete', backup_command=command)
    journal = Path(settings['state_dir']) / 'data-reset-RQ-102-N15.json'
    row.update(state=result['state'], delete_seconds=time.monotonic() - started, step_seconds=result['seconds'],
               journal_bytes=journal.stat().st_size, removed_names=result['removed_names'],
               max_rss_bytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == 'darwin' else 1024))
    print(json.dumps(row))


if __name__ == '__main__':
    measure_delete(sys.argv[1])
