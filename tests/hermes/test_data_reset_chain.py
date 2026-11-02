"""P1-12: real N15 producers -> N16 migrations/records -> verified cut -> interrupted reset -> authority reads.

Opt in with RQ102_PG_BIN (PG18) and RQ102_CHAIN_N15_SOURCE (an archive of the pinned N15 commit).
The legacy source has its normal Node dependencies. External authentication, models, capability transport
and the offsite copy receiver are synthetic. No persisted product row, vector or receipt is fabricated here.
"""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
from uuid import uuid4

import pytest
from data_reset_fixtures import ROOT, kit
from data_reset_pg_fixture import pg_server
from data_reset_cold import Cold
from data_reset_postgres import Postgres
from data_reset_inventory import inventory, keep_hashes
import data_reset
import data_reset_delete
import data_reset_manifest as journal

N15 = '07846c83538f9a98db397996b651158b3fe3c2e9'
BACKEND = Path('01-product-half-finished/backend')
ROLES = ('owner', 'hermes', 'errands', 'models', 'projections', 'secrets', 'packages',
         'release_dumps', 'snapshot_spool', 'core', 'desktop_in', 'desktop_out', 'release_spool')


def node(script, *args, document=None):
    result = subprocess.run(['node', str(ROOT / 'tests/hermes' / script), *map(str, args)],
                            input=json.dumps(document) if document else None, text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.fixture
def chain_pg(pg_server):
    binary, socket = pg_server
    version = subprocess.check_output([str(binary / 'postgres'), '--version'], text=True)
    assert 'PostgreSQL) 18.' in version, 'P1-12 requires PostgreSQL 18; an older PG pass is insufficient'
    name = 'chain_' + uuid4().hex
    common = ['-h', str(socket), '-p', '6543', '-U', 'rq102']
    subprocess.run([str(binary / 'createdb'), *common, name], check=True, capture_output=True)
    args = [*common, '-d', name]
    pg = Postgres({'query': [str(binary / 'psql'), '-XAt', '--set', 'ON_ERROR_STOP=1', *args],
                   'dump': [str(binary / 'pg_dump'), '-Fc', '--no-owner', '--no-acl', *args],
                   'restore': [str(binary / 'pg_restore'), '--data-only', '--single-transaction',
                               '--exit-on-error', '--no-owner', '--no-acl', *args]})
    try:
        yield pg, dict(host=str(socket), port=6543, user='rq102', database=name)
    finally:
        subprocess.run([str(binary / 'dropdb'), *common, '--force', name], check=True, capture_output=True)


def test_n15_n16_chain_keeps_authorities_copies_real_records_and_resumes_reset(tmp_path, chain_pg, monkeypatch):
    legacy_value = os.environ.get('RQ102_CHAIN_N15_SOURCE')
    if not legacy_value:
        pytest.skip('Set RQ102_CHAIN_N15_SOURCE to the pinned N15 source archive for the integrated drill')
    legacy = Path(legacy_value)
    assert (legacy / '.chain-source-commit').read_text().strip() == N15
    pg, configuration = chain_pg
    roots = {role: str(tmp_path / 'host' / role) for role in ROLES}
    for root in roots.values():
        Path(root).mkdir(parents=True, mode=0o700)
    prepared = subprocess.run([sys.executable, str(ROOT / 'deploy/cloud/prepare-secrets.py'), '--staging',
        '--secrets-dir', roots['secrets'], '--public-host', 'synthetic.invalid', '--public-ipv4', '127.0.0.1'], capture_output=True)
    assert prepared.returncode == 0, 'synthetic keys could not be prepared'
    node('data_reset_chain_watch.ts', 'migrate', legacy, json.dumps(configuration))
    central = Path(roots['owner']) / 'central-storage'
    appearance = Path(roots['owner']) / 'appearance-images'
    watch_state, storage_state, keep_state = (tmp_path / name for name in ('watch.json', 'storage.json', 'keepers.json'))
    node('data_reset_chain_watch.ts', 'legacy', legacy, json.dumps(configuration), watch_state, appearance)
    identity = json.loads(watch_state.read_text())['auth']
    principal, device = identity['userId'], identity['deviceId']
    node('data_reset_chain_storage.ts', 'legacy', legacy, central, storage_state, principal, device)
    node('data_reset_chain_keepers.ts', document=dict(mode='seed', root=str(legacy), roots=roots, stateFile=str(keep_state), principal=principal, device=device))
    # A real v2 snapshot, taken with writers stopped. The N16 open below is the only migration writer.
    with sqlite3.connect(central / 'timeline/timeline.sqlite') as source, sqlite3.connect(tmp_path / 'v2-cut.sqlite') as cut:
        source.backup(cut)
        assert cut.execute("SELECT value FROM meta WHERE key='schema'").fetchone() == ('paios.timeline-store.v2',)
    node('data_reset_chain_watch.ts', 'migrate', ROOT, json.dumps(configuration))
    node('data_reset_chain_watch.ts', 'migrated', ROOT, json.dumps(configuration), watch_state, appearance)
    node('data_reset_chain_storage.ts', 'candidate', ROOT, central, storage_state, principal, device)
    node('data_reset_chain_storage.ts', 'cut', ROOT, central, storage_state, principal, device)
    segments = list((central / 'l5_segments').glob('*.l5seg'))
    assert segments and (central / 'session-records.sqlite').is_file()
    assert any((central / 'objects').iterdir()), 'N15 loose originals must coexist with N16 records'
    with sqlite3.connect(central / 'visual-memory/visual.sqlite') as db:
        # No vector extension is needed to check lineage in the ordinary authoritative frame table.
        assert db.execute("SELECT count(*) FROM frames WHERE state='ready' AND raw_ref IS NOT NULL").fetchone() == (1,)
    drive = tmp_path / 'cold'; drive.mkdir()
    state = tmp_path / 'state'; state.mkdir()
    settings = dict(id='RQ-102-N15', roots=roots, state_dir=str(state), baselines=[],
        appearance_images='appearance-images/',  # the Gateway's configured directory, as settings() derives it
        capacity=dict(reserve_bytes=1024**3, reserve_inodes=100000, margin_bytes=2*1024**3),
        voice_command=['node', str(ROOT / BACKEND / 'services/personal-aios-integration/tools/data-reset-voiceprint.ts')])
    cold = Cold({'directory': str(drive)})
    before = inventory(settings, pg, cold)
    kept = keep_hashes(before)
    tables = {row['table']: row for row in before['postgres']}
    assert tables['public.paired_devices']['rows'] == 1
    assert tables['public.realtime_sessions']['clear_rows'] > 0
    assert tables['public.idempotency_ledger']['rows'] > 0
    calls, real_backup = [], data_reset_delete.backup.run

    def backup(*args):
        calls.append((args[3], args[4]) if len(args) > 4 else ('copy', None))
        return real_backup(*args)

    monkeypatch.setattr(data_reset_delete.backup, 'run', backup)
    command = kit(tmp_path / 'receiver')
    real_remove = data_reset_delete.remove

    def interrupt(row, path):
        count = real_remove(row, path)
        if path == central / 'l5_segments':
            raise KeyboardInterrupt('synthetic interruption after segment unlink, before local-stage commit')
        return count

    with monkeypatch.context() as fault:
        fault.setattr(data_reset_delete, 'remove', interrupt)
        with pytest.raises(KeyboardInterrupt):
            data_reset.delete(settings, pg, cold, cold_mode='delete', backup_command=command)
    pending = journal.load(settings)
    assert pending['state'] == 'deleting' and 'local' not in pending['done']
    assert pending['backup']['destination'].startswith('synthetic-k:')
    assert not (central / 'l5_segments').exists(), 'the interruption must cross an actual destructive stage'
    result = data_reset.delete(settings, pg, cold, cold_mode='delete', backup_command=command)
    assert result['state'] == 'deleted' and result['verification']['clear_verified']
    assert calls == [('copy', None)] + [('--verify', pending['backup_receipt']['volume'])] * 3
    assert keep_hashes(inventory(settings, pg, cold)) == kept
    assert not journal.work_for(settings).exists()
    for path in ('session-records.sqlite', 'session-records.sqlite-wal', 'session-records.sqlite-shm',
                 'l5_segments', 'timeline', 'objects', 'visual-memory'):
        assert not (central / path).exists(), path
    after = pg.inventory()
    assert all(row['clear_rows'] == (1 if row['table'] == 'public.memory_authority_clock' else 0)
               for row in after if row['action'] != 'keep')
    # Read the copied old/new timeline and originals through the real N16 authorities on a separate restore root.
    restored = tmp_path / 'offhost-readback'; restored.mkdir()
    for pack in (tmp_path / 'receiver/K').glob('local-*.tar'):
        with tarfile.open(pack) as archive:
            archive.extractall(restored, filter='data')
    copied = restored / 'owner/central-storage'
    assert (copied / 'session-records.sqlite').is_file() and list((copied / 'l5_segments').glob('*.l5seg'))
    node('data_reset_chain_storage.ts', 'cut', ROOT, copied, storage_state, principal, device)
    node('data_reset_chain_keepers.ts', document=dict(mode='verify', root=str(ROOT), roots=roots, stateFile=str(keep_state), principal=principal, device=device))
    node('data_reset_chain_storage.ts', 'empty', ROOT, central, storage_state, principal, device)
    node('data_reset_chain_watch.ts', 'after', ROOT, json.dumps(configuration), watch_state, appearance)
