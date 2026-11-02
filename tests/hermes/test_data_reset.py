"""RQ-102 delete drill: one copy survives off the host, history is gone, every retained authority is unchanged."""
import json
from pathlib import Path
import sqlite3

import pytest
from data_reset_fixtures import Stores, kit, write
from data_reset_pg_fixture import pg_server, postgres
import data_reset
import data_reset_manifest as journal
from data_reset_inventory import inventory, keep_hashes, voice
from data_reset_policy import EPOCH_PATH, VOICE_KEY

MARKER = b'synthetic-private-history-marker'


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def test_timeline_fixture_has_current_schema_and_history_for_both_principals(stores):
    with sqlite3.connect(Path(stores.roots['owner']) / 'central-storage/timeline/timeline.sqlite') as db:
        assert db.execute("SELECT value FROM meta WHERE key='schema'").fetchone() == ('paios.timeline-store.v3',)
        assert db.execute('SELECT principal_id,item_id,text,source_class FROM items ORDER BY principal_id').fetchall() == [
            (principal, principal, MARKER.decode(), 'iphone') for principal in ('guest', 'owner')]


def tree(root):
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in Path(root).rglob('*') if p.is_file() and not p.is_symlink()}


def everything(stores):
    return {role: tree(path) for role, path in stores.roots.items()}


def leftovers(stores):
    """Every byte of history the host still holds, anywhere under its roots or reset state."""
    found = []
    for base in [*stores.roots.values(), stores.settings['state_dir']]:
        for path in Path(base).rglob('*'):
            if path.is_file() and not path.is_symlink() and MARKER in path.read_bytes():
                found.append(str(path))
    return found


def run(stores, tmp_path, postgres=None, cold_mode='delete', mutation=''):
    return data_reset.delete(stores.settings, postgres, stores.cold,
                             cold_mode=cold_mode, backup_command=kit(tmp_path / 'kit', mutation))


def test_delete_keeps_settings_authorizations_training_and_system_and_leaves_no_history(stores, tmp_path, postgres):
    owner, hermes = Path(stores.roots['owner']), Path(stores.roots['hermes'])
    write(owner, 'central-storage/send-consents-v1/' + 'a' * 64, b'{"granted":true}')
    write(owner, 'central-storage/personality-zones/' + 'b' * 64, b'{"current":0}')
    write(owner, 'appearance-images/image-00000000-0000-4000-8000-000000000001.json', b'{"owner":"synthetic"}')
    stores.settings['appearance_images'] = 'appearance-images/'  # the Gateway's configured directory (settings())
    before = inventory(stores.settings, postgres)
    keep = keep_hashes(before)
    kept_bytes = {r['id']: (Path(before['roots'][r['root']]) / r['path']).read_bytes()
                  for r in before['files'] if r['action'] == 'keep' and not (Path(before['roots'][r['root']]) / r['path']).is_symlink()}
    drive = tree(tmp_path / 'stores/drive')
    epoch = (owner / EPOCH_PATH).read_text()
    result = run(stores, tmp_path, postgres)
    assert result['state'] == 'deleted' and result['verification']['clear_verified']
    after = inventory(stores.settings, postgres)
    assert keep_hashes(after) == keep
    assert {r['id']: (Path(after['roots'][r['root']]) / r['path']).read_bytes() for r in after['files'] if r['id'] in kept_bytes} == kept_bytes
    # Owner and assistant training and unprovable clusters survive; payment history and face people do not.
    assert stores.node(True) == {'owner_enrolled': True, 'samples': 5}
    state = voice(owner / 'central-storage/voiceprints' / VOICE_KEY, stores.settings)
    assert state['counts'] == {'owner_sets': 1, 'clusters': 1, 'face_people': 0, 'learned_owner': 1,
                               'conversation_owner': 1, 'call_owner': 1, 'assistant': 1}
    assert state['clear_counts'] == {'fields': 0}
    with sqlite3.connect(owner / 'central-storage/payment/payment.sqlite') as db:
        assert db.execute('SELECT count(*) FROM events').fetchone() == (0,)
        assert db.execute('SELECT count(*) FROM device_keys').fetchone() == (1,)
        assert db.execute("SELECT key FROM meta ORDER BY key").fetchall() == [('environment',), ('schema',)]
    # Every effect consent kind, persona preferences, avatar looks and send consents stay.
    assert len(list((owner / 'central-storage/effect-consents').iterdir())) == 2
    for path in ('central-storage/personality-zones/' + 'b' * 64, 'central-storage/send-consents-v1/' + 'a' * 64,
                 'appearance-images/image-00000000-0000-4000-8000-000000000001.json'):
        assert (owner / path).is_file()
    # History is gone from every root and from the reset's own state; no staging or archive survives on the host.
    assert leftovers(stores) == []
    assert not (hermes / 'state.db').exists() and not (owner / 'central-storage/objects').exists()
    assert not journal.work_for(stores.settings).exists()
    assert not list(Path(stores.settings['state_dir']).glob('.inspection-*'))
    for role in ('errands', 'core', 'desktop_in', 'desktop_out'):
        assert Path(stores.roots[role]).is_dir() and not any(Path(stores.roots[role]).iterdir())
    # The keep inode behind a clear hardlink alias is untouched; the alias names are gone.
    assert (hermes / 'skills/hardlink.txt').read_bytes() == b'synthetic shared inode'
    assert (hermes / 'skills/hardlink.txt').stat().st_nlink == 1
    # PostgreSQL: clear rows gone, pinned device leases and keep tables unchanged.
    tables = {r['table']: r for r in after['postgres']}
    assert tables['public.paios_l3_payloads']['rows'] == 0 and tables['public.paired_devices']['rows'] == 1
    assert tables['public.device_leases']['keep_rows'] == 2 and tables['public.device_leases']['clear_rows'] == 0
    # Clients drop local history; packages keep one recovery pin per enabled version.
    assert (owner / EPOCH_PATH).read_text() != epoch
    pins = next((owner / 'central-storage/capability-registry').glob('*.json'))
    assert [p['reason'] for p in json.loads(pins.read_text())] == ['RQ-102-N15']
    # Branch 2b: the whole cloud tier is copied to K before its originals and local index are deleted.
    assert tree(tmp_path / 'stores/drive') == {}
    assert tree(tmp_path / 'kit/K/cold') == drive
    assert not (owner / 'central-storage/cold.sqlite').exists()
    # The copy exists off the host and holds the history bytes.
    copied = b''.join(p.read_bytes() for p in (tmp_path / 'kit/K').rglob('*') if p.is_file())
    assert MARKER in copied
    assert run(stores, tmp_path, postgres) == result


def test_cold_delete_removes_exactly_the_planned_objects_after_the_copy(stores, tmp_path):
    drive = tmp_path / 'stores/drive'
    planned = sorted(tree(drive))
    result = run(stores, tmp_path, cold_mode='delete')
    assert result['cold_deleted'] == len(planned) == 3
    assert tree(drive) == {}
    assert sorted(p.relative_to(tmp_path / 'kit/K/cold').as_posix() for p in (tmp_path / 'kit/K/cold').rglob('*') if p.is_file()) == planned


def test_unchanged_data_and_no_deletion_when_the_backup_fails(stores, tmp_path):
    original = everything(stores)
    with pytest.raises(ValueError, match='^RESET_BACKUP_COMMAND_FAILED$'):
        run(stores, tmp_path, mutation='exit')
    assert everything(stores) == original
    assert journal.load(stores.settings) is None and not journal.work_for(stores.settings).exists()


def test_payment_wal_keep_rows_survive_and_history_in_the_wal_is_deleted(stores, tmp_path):
    import shutil
    payment = Path(stores.roots['owner']) / 'central-storage/payment/payment.sqlite'
    wal, saved = Path(str(payment) + '-wal'), tmp_path / 'saved'
    saved.mkdir()
    db = sqlite3.connect(payment)
    db.execute('PRAGMA journal_mode=WAL'); db.execute('PRAGMA wal_autocheckpoint=0')
    db.execute("INSERT INTO device_keys VALUES('watch','device','owner','synthetic-watch-key',2,NULL)")
    db.execute("INSERT INTO events(at_ms,principal_id,kind,actor,data,prev_hash,hash) VALUES(2,'owner','history','owner','{}','b','c')")
    db.commit()
    shutil.copyfile(payment, saved / 'db'); shutil.copyfile(wal, saved / 'wal')
    db.close()  # Closing checkpoints; put back the crash-consistent pair whose new rows live only in the WAL.
    shutil.copyfile(saved / 'db', payment); shutil.copyfile(saved / 'wal', wal)
    with sqlite3.connect(saved / 'db') as plain:
        assert plain.execute("SELECT count(*) FROM device_keys WHERE device_id='watch'").fetchone() == (0,)
    row = next(r for r in inventory(stores.settings)['files'] if r['action'] == 'payment')
    assert [c['path'] for c in row['companions']] == ['central-storage/payment/payment.sqlite-wal']
    result = run(stores, tmp_path)
    assert result['state'] == 'deleted' and not wal.exists()
    with sqlite3.connect(payment) as live:
        assert sorted(r[0] for r in live.execute('SELECT device_id FROM device_keys')) == ['phone', 'watch']
        assert live.execute('SELECT count(*) FROM events').fetchone() == (0,)
    copies = sorted(p.read_bytes() for p in (tmp_path / 'kit/K').glob('mixed-*'))
    assert (saved / 'wal').read_bytes() in copies  # The whole original WAL went to the copy, not lost.
