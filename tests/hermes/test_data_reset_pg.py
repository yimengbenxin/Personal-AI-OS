"""Real PostgreSQL: the clear archive precedes deletion, the clear is one locked transaction, writers refuse."""
import json
from pathlib import Path
import subprocess
import time

import pytest
from data_reset_fixtures import Stores, kit
from data_reset_pg_fixture import pg_server, postgres
import data_reset
import data_reset_backup as backup
import data_reset_manifest as journal


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def delete(stores, tmp_path, postgres, mutation=''):
    return data_reset.delete(stores.settings, postgres, stores.cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit', mutation))


@pytest.mark.parametrize('source,target', [("'null'::jsonb", 'NULL'), ('NULL', "'null'::jsonb")], ids=['json-to-sql', 'sql-to-json'])
def test_json_null_flip_invalidates_the_archive_and_the_locked_plan(tmp_path, postgres, source, target):
    postgres.query('CREATE SCHEMA v7_seal; CREATE TABLE v7_seal.paios_l3_versions (j jsonb);'
                   'INSERT INTO v7_seal.paios_l3_versions VALUES(' + source + ');')
    before = postgres.inventory()
    postgres.query('UPDATE v7_seal.paios_l3_versions SET j=' + target + ';')
    archive = tmp_path / 'drift.jsonl'
    postgres.write_dump(archive, before)
    with pytest.raises(ValueError, match='^RESET_POSTGRES_DUMP_PLAN_CHANGED$'):
        postgres.verify_dump(archive, before)
    with pytest.raises(ValueError, match='^RESET_POSTGRES_CHANGED_SINCE_PLAN$'):
        postgres.clear(before)
    assert postgres.query('SELECT count(*) FROM v7_seal.paios_l3_versions;') == '1'


def test_the_archive_keeps_sql_null_and_json_null_distinct_for_a_human_restore(tmp_path, postgres):
    postgres.query("CREATE SCHEMA v7_text; CREATE TABLE v7_text.paios_l3_versions (j jsonb);"
                   "INSERT INTO v7_text.paios_l3_versions VALUES(NULL),('null'::jsonb);")
    before = postgres.inventory()
    archive = tmp_path / 'archive.jsonl'
    postgres.write_dump(archive, before)
    postgres.verify_dump(archive, before)
    rows = [json.loads(line) for line in archive.read_text().splitlines()[1:]]
    texts = sorted(r['row'] for r in rows if r.get('table') == 'v7_text.paios_l3_versions')
    assert texts == ['()', '(null)']


def test_a_committed_row_change_while_copying_refuses_and_deletes_nothing(stores, tmp_path, postgres, monkeypatch):
    real = backup.run
    def copy_then_write(*args):
        receipt = real(*args)
        postgres.query("DELETE FROM paios_l3_heads WHERE principal_id='guest';")
        return receipt
    monkeypatch.setattr(backup, 'run', copy_then_write)
    with pytest.raises(ValueError, match='^RESET_CUT_POSTGRES_WRITTEN$'):
        delete(stores, tmp_path, postgres)
    assert postgres.query('SELECT count(*) FROM paios_l3_payloads;') == '2'
    assert postgres.query("SELECT count(*) FROM paios_l3_heads WHERE principal_id='guest';") == '0'
    assert (Path(stores.roots['hermes']) / 'state.db').exists() and journal.load(stores.settings) is None


def test_a_receipt_with_another_archive_digest_refuses(stores, tmp_path, postgres):
    with pytest.raises(ValueError, match='^RESET_BACKUP_RECEIPT_POSTGRES$'):
        delete(stores, tmp_path, postgres, 'postgres')
    assert postgres.query('SELECT count(*) FROM paios_l3_payloads;') == '2'
    assert not journal.work_for(stores.settings).exists()


def test_a_lock_holder_refuses_the_clear_after_the_receipt_and_the_same_command_finishes_later(stores, tmp_path, postgres, monkeypatch):
    holder = {}
    real = backup.run
    def copy_then_lock(*args):
        receipt = real(*args)
        if len(args) > 4:
            return receipt
        process = subprocess.Popen(postgres.commands['query'] + ['-q'], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)
        process.stdin.write('BEGIN; LOCK TABLE public.paios_l3_versions IN ROW EXCLUSIVE MODE; SELECT 1;\n'); process.stdin.flush()
        deadline = time.monotonic() + 60
        while postgres.query("SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid=l.relation WHERE c.relname='paios_l3_versions' "
                             "AND l.mode='RowExclusiveLock' AND l.granted AND l.pid<>pg_backend_pid();") != '1':
            assert time.monotonic() < deadline, 'lock holder did not start'
            time.sleep(0.05)
        holder['process'] = process
        return receipt
    with monkeypatch.context() as patch:
        patch.setattr(backup, 'run', copy_then_lock)
        with pytest.raises(ValueError, match='^RESET_POSTGRES_WRITER_ACTIVE$'):
            delete(stores, tmp_path, postgres)
    value = journal.load(stores.settings)
    assert value['state'] == 'deleting' and value['pg_state'] == 'clearing'
    assert postgres.query('SELECT count(*) FROM paios_l3_payloads;') == '2'  # The transaction rolled back.
    holder['process'].stdin.close(); holder['process'].wait(timeout=15)  # The writer aborts.
    result = delete(stores, tmp_path, postgres)
    assert result['state'] == 'deleted' and postgres.query('SELECT count(*) FROM paios_l3_payloads;') == '0'
    assert postgres.query('SELECT count(*) FROM paired_devices;') == '1'


def test_owner_declined_keeps_every_kept_row_in_a_verified_snapshot_and_deletes_with_no_k_copy(stores, tmp_path, postgres,
                                                                                              monkeypatch):
    """Owner-declined mode creates no cold-storage copy. The keep snapshot holds every kept row of every planned table, bound to the cut's
    keep hashes; the clear transaction still runs with its own keep verification."""
    import data_reset_keep as keep
    stores.settings['backup'] = {'mode': 'owner_declined', 'authorization': {
        'quote': 'synthetic owner decision', 'at': '2026-10-30T20:44+08:00', 'source': 'synthetic owner notebook'}}
    monkeypatch.setattr(backup, 'run', lambda *a, **k: pytest.fail('no offsite copy command in this mode'))
    kept = postgres.query('SELECT count(*) FROM paired_devices;')
    result = data_reset.delete(stores.settings, postgres, stores.cold, cold_mode='delete')
    assert result['state'] == 'deleted' and result['backup']['mode'] == 'owner_declined'
    dump = result['backup']['keep_snapshot']['postgres']['pg_dump']
    plan = journal.load(stores.settings)['plan']['postgres']
    postgres.verify_keep_dump(dump, plan)  # every kept row, by the cut's own keep hashes
    rows = [json.loads(line) for line in Path(dump).read_text().splitlines()[1:]]
    assert sum(r.get('table') == 'public.paired_devices' for r in rows) == int(kept) > 0
    assert postgres.query('SELECT count(*) FROM paios_l3_payloads;') == '0'
    assert postgres.query('SELECT count(*) FROM paired_devices;') == kept
    with Path(dump).open('ab') as stream:
        stream.write(b'{"table":"public.paired_devices","row":"(forged)","hash":"00"}\n')
    with pytest.raises(ValueError, match='^RESET_KEEP_SNAPSHOT_UNVERIFIED$'):
        postgres.verify_keep_dump(dump, plan)
    assert Path(dump).parent == keep.directory(stores.settings)


def test_restore_keep_inserts_back_every_missing_kept_row_once(stores, tmp_path, postgres, monkeypatch):
    """RR13-P2-03 with real PostgreSQL: kept rows deleted after the reset come back from the keep dump, parents first;
    a second restore inserts nothing."""
    import data_reset_keep as keep
    stores.settings['backup'] = {'mode': 'owner_declined', 'authorization': {
        'quote': 'synthetic owner decision', 'at': '2026-10-30T20:44+08:00', 'source': 'synthetic owner notebook'}}
    monkeypatch.setattr(backup, 'run', lambda *a, **k: pytest.fail('no offsite copy command in this mode'))
    data_reset.delete(stores.settings, postgres, stores.cold, cold_mode='delete')
    value = journal.load(stores.settings)
    before = postgres.query('SELECT count(*) FROM paired_devices;') + '/' + postgres.query('SELECT count(*) FROM terminal_enrollments;')
    postgres.query('DELETE FROM terminal_enrollments; DELETE FROM paired_devices;')
    result = keep.restore(stores.settings, value, postgres, 'first')
    after = postgres.query('SELECT count(*) FROM paired_devices;') + '/' + postgres.query('SELECT count(*) FROM terminal_enrollments;')
    assert after == before and before != '0/0' and result['postgres']['inserted'] > 0
    keep.restore(stores.settings, value, postgres, 'second')
    assert postgres.query('SELECT count(*) FROM paired_devices;') + '/' + postgres.query(
        'SELECT count(*) FROM terminal_enrollments;') == before
    postgres.verify_keep_dump(value['keep_snapshot']['postgres']['pg_dump'], value['plan']['postgres'])


def test_rr14_restore_keep_puts_a_changed_and_a_deleted_kept_row_back_to_the_cut_in_one_transaction(stores, postgres, monkeypatch):
    """RR14-P2-02 (the reviewer's probe): a kept row updated after the reset no longer fails the whole restore; it gets
    the cut's values by primary key, the deleted row comes back, and the replaced row's prior values are logged."""
    import data_reset_keep as keep
    stores.settings['backup'] = {'mode': 'owner_declined', 'authorization': {
        'quote': 'synthetic owner decision', 'at': '2026-10-30T20:44+08:00', 'source': 'synthetic owner notebook'}}
    monkeypatch.setattr(backup, 'run', lambda *a, **k: pytest.fail('no offsite copy command in this mode'))
    data_reset.delete(stores.settings, postgres, stores.cold, cold_mode='delete')
    value = journal.load(stores.settings)
    paired = "SELECT paired_at::text FROM paired_devices WHERE device_id='00000000-0000-4000-8000-000000000001';"
    cut_paired, enrollments = postgres.query(paired), postgres.query('SELECT count(*) FROM terminal_enrollments;')
    postgres.query("UPDATE paired_devices SET paired_at=paired_at+interval '1 minute';")
    postgres.query('DELETE FROM terminal_enrollments;')
    changed = postgres.query(paired)
    result = keep.restore(stores.settings, value, postgres, 'rr14')
    assert result['verified'] and postgres.query(paired) == cut_paired
    assert postgres.query('SELECT count(*) FROM terminal_enrollments;') == enrollments != '0'
    assert (result['postgres']['inserted'], result['postgres']['updated']) == (int(enrollments), 1)
    log = Path(result['postgres']['replaced_log'])
    assert log.stat().st_mode & 0o777 == 0o600 and log.parent.parent == keep.directory(stores.settings)
    (replaced,) = [json.loads(line) for line in log.read_text().splitlines()]
    assert replaced['table'].endswith('paired_devices') and changed.split('+')[0][:16] in replaced['row']
    again = keep.restore(stores.settings, value, postgres, 'rr14-again')
    assert (again['postgres']['inserted'], again['postgres']['updated']) == (0, 0)
