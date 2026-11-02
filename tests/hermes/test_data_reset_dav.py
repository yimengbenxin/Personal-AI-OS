"""Cold delete over a real WebDAV transport: exact planned objects only, sealed by ETag, never a collection."""
from pathlib import Path

import pytest
from data_reset_fixtures import Stores, kit, write
from data_reset_dav_fixture import drive
from data_reset_cold import Cold
import data_reset
import data_reset_backup as backup
import data_reset_manifest as journal


@pytest.fixture
def stores(tmp_path):
    (tmp_path / 'stores').mkdir()
    return Stores(tmp_path / 'stores')


def cold_at(stores, url):
    password = write(Path(stores.roots['secrets']), 'cold-webdav.password', b'synthetic')
    return Cold({'url': url, 'username': 'pci', 'password_file': str(password)})


def test_planned_objects_are_copied_then_deleted_one_by_one_and_confirmed_absent(stores, tmp_path):
    events = []
    with drive(tmp_path / 'stores/drive', events=events) as url:
        cold = cold_at(stores, url)
        result = data_reset.delete(stores.settings, None, cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
        assert result['cold_deleted'] == 3 and cold.inventory() == []
    assert events.count('DELETE') == 3 and 'MOVE' not in events and 'PUT' not in events and 'MKCOL' not in events
    assert sorted(p.name for p in (tmp_path / 'kit/K/cold').rglob('*') if p.is_file()) == sorted(
        ['legacy.l5pack', 'synthetic.jpg', next(p.name for p in (tmp_path / 'kit/K/cold').glob('*.l5pack'))])


def test_an_object_written_after_the_cut_is_never_deleted(stores, tmp_path, monkeypatch):
    real = backup.run
    def copy_then_upload(*args):
        receipt = real(*args)
        write(tmp_path / 'stores/drive', 'originals/2026-10-28/new.jpg', b'new')
        return receipt
    monkeypatch.setattr(backup, 'run', copy_then_upload)
    events = []
    with drive(tmp_path / 'stores/drive', events=events) as url:
        with pytest.raises(ValueError, match='^RESET_CUT_COLD_WRITTEN$'):
            data_reset.delete(stores.settings, None, cold_at(stores, url), cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
    assert 'DELETE' not in events and (tmp_path / 'stores/drive/originals/2026-10-28/new.jpg').exists()
    assert journal.load(stores.settings) is None


def test_webdav_without_etag_cannot_seal_a_cut(stores, tmp_path):
    events = []
    with drive(tmp_path / 'stores/drive', events=events, metadata=False) as url:
        cold = cold_at(stores, url)
        assert len(cold.inventory()) == 3
        with pytest.raises(ValueError, match='^RESET_COLD_ETAG_REQUIRED$'):
            data_reset.delete(stores.settings, None, cold, cold_mode='delete', backup_command=kit(tmp_path / 'kit'))
    assert 'DELETE' not in events and journal.load(stores.settings) is None
