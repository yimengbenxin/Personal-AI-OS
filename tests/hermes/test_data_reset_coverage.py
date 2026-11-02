"""Read-only coverage of the to-be-deleted set by the cold tier, through ColdStorage's own index and objects."""
import gzip
import json
import hashlib
from pathlib import Path
import sqlite3
import struct

import pytest
from data_reset_fixtures import Stores, write
from data_reset_cold import Cold
from data_reset_dav_fixture import drive
import data_reset
from data_reset_policy import encoded


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def everything(stores):
    return {str(p): p.read_bytes() for r in stores.roots.values() for p in Path(r).rglob('*') if p.is_file() and not p.is_symlink()}


def tiered(stores, namespace, payloads):
    """Pack hot records exactly as cold-storage.ts move() does, then index them, leaving the hot copies."""
    owner, directory = Path(stores.roots['owner']), Path(stores.cold.folder)
    blob, items = b'', []
    for key, value in payloads.items():
        write(owner, f'central-storage/{namespace}/{key}', value)
        items.append({'namespace': namespace, 'key': key, 'hash': hashlib.sha256(value).hexdigest(), 'size': len(value),
                      'offset': len(blob), 'block': 0})
        blob += value
    block = gzip.compress(blob, mtime=0)
    header = gzip.compress(encoded({'schema': 'paios.cold.v1', 'items': items, 'blocks': [
        {'codec': 'gzip', 'offset': 0, 'size': len(block), 'decoded': len(blob), 'hash': hashlib.sha256(block).hexdigest()}]}), mtime=0)
    pack = b'L5P1' + struct.pack('!I', len(header)) + header + block
    key = hashlib.sha256(pack).hexdigest()
    (directory / (key + '.l5pack')).write_bytes(pack)
    with sqlite3.connect(owner / 'central-storage/cold.sqlite') as db:
        db.execute('INSERT INTO packs VALUES(?,?)', (key, len(pack)))
        for item in items:
            db.execute('INSERT INTO locations VALUES(?,?,?,?,?)', (namespace, item['key'], key, item['size'], item['hash']))
    return key


def classes(result):
    return {c['class']: c for c in result['classes']}


@pytest.mark.parametrize('verify', [False, True])
def test_only_indexed_records_with_a_present_pack_count_and_everything_else_is_a_gap(stores, verify):
    keys = {hashlib.sha256(bytes([n])).hexdigest(): bytes([n]) * (n + 1) for n in range(3)}
    tiered(stores, 'objects', keys)
    before = everything(stores)
    result = data_reset.coverage(stores.settings, None, stores.cold, verify_hashes=verify)
    objects = classes(result)['owner:central-storage/objects']
    # The fixture's own 'b'*64 object is hot only; the three tiered records are covered.
    assert objects['mapping'] == 'cold-index' and objects['covered_files'] == 3 and objects['gap_files'] == 1
    assert classes(result)['hermes:state.db']['mapping'] == 'none' and classes(result)['hermes:state.db']['covered_files'] == 0
    assert result['complete'] is False and result['local']['gap_files'] > 0
    assert everything(stores) == before
    assert result['cold']['access'] == {'directory': str(stores.cold.folder)}
    assert {o['path'] for o in result['cold']['objects']} >= {'backups/legacy.l5pack', 'originals/2026-10-25/synthetic.jpg'}


def test_hash_verification_rejects_a_changed_hot_copy_and_a_corrupted_pack(stores):
    keys = {hashlib.sha256(b'a').hexdigest(): b'aaaa', hashlib.sha256(b'b').hexdigest(): b'bbbb'}
    pack = tiered(stores, 'objects', keys)
    first = next(iter(keys))
    write(Path(stores.roots['owner']), f'central-storage/objects/{first}', b'AAAA')  # Same size, other bytes.
    result = data_reset.coverage(stores.settings, None, stores.cold, verify_hashes=True)
    assert classes(result)['owner:central-storage/objects']['covered_files'] == 1
    assert classes(data_reset.coverage(stores.settings, None, stores.cold))['owner:central-storage/objects']['covered_files'] == 2
    path = Path(stores.cold.folder) / (pack + '.l5pack')
    data = bytearray(path.read_bytes()); data[-1] ^= 1; path.write_bytes(bytes(data))
    result = data_reset.coverage(stores.settings, None, stores.cold, verify_hashes=True)
    assert classes(result)['owner:central-storage/objects']['covered_files'] == 0


def test_missing_remote_pack_or_size_mismatch_is_a_gap(stores):
    keys = {hashlib.sha256(b'c').hexdigest(): b'cccc'}
    pack = tiered(stores, 'objects', keys)
    (Path(stores.cold.folder) / (pack + '.l5pack')).unlink()
    assert classes(data_reset.coverage(stores.settings, None, stores.cold))['owner:central-storage/objects']['covered_files'] == 0


def test_complete_only_when_every_class_is_covered(tmp_path):
    (tmp_path / 'stores').mkdir()
    stores = Stores(tmp_path / 'stores')
    # Remove every hot item without a cold mapping, leaving only tiered records in the to-be-deleted set.
    from data_reset_inventory import rows
    import data_reset_walk as walk
    _, planned, _, _, _ = rows(stores.settings, hashes=False)
    for row in planned:
        if row['action'] == 'clear':
            walk.remove(Path(stores.roots[row['root']]) / row['path'], keep_root=row['path'] == '.')
    owner = Path(stores.roots['owner'])
    with sqlite3.connect(owner / 'central-storage/cold.sqlite') as db:
        db.executescript('CREATE TABLE locations(namespace TEXT,key TEXT,pack TEXT,size INTEGER,hash TEXT);CREATE TABLE packs(key TEXT,size INTEGER);')
    tiered(stores, 'objects', {hashlib.sha256(b'd').hexdigest(): b'dddd'})
    for path in ('central-storage/voiceprints', 'central-storage/payment'):
        walk.remove(owner / path)
    result = data_reset.coverage(stores.settings, None, stores.cold, verify_hashes=True)
    gaps = {c['class']: c['gap_files'] for c in result['classes'] if c['gap_files']}
    # The index itself is clear history with no cold copy: by construction coverage cannot be complete while it exists.
    assert gaps == {'owner:central-storage/cold.sqlite': 1} and result['complete'] is False


def test_webdav_coverage_streams_packs_and_reports_access_without_the_password(stores, tmp_path):
    keys = {hashlib.sha256(b'e').hexdigest(): b'eeee'}
    tiered(stores, 'objects', keys)
    password = write(Path(stores.roots['secrets']), 'cold-webdav.password', b'synthetic')
    events = []
    with drive(tmp_path / 'stores/drive', events=events) as url:
        cold = Cold({'url': url, 'username': 'pci', 'password_file': str(password)})
        result = data_reset.coverage(stores.settings, None, cold, verify_hashes=True)
    assert classes(result)['owner:central-storage/objects']['covered_files'] == 1
    assert result['cold']['access'] == {'url': url, 'username': 'pci', 'password_file': str(password)}
    assert '"synthetic"' not in json.dumps(result['cold']) and 'password' not in result['cold']['access']
    assert set(events) <= {'PROPFIND', 'GET'} and 'GET' in events and 'DELETE' not in events
