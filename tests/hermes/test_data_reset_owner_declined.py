"""RQ-102 owner-declined mode: cleared data is deleted without a cold-storage copy. The safety net is
a verified keep snapshot of this cut on this host, required before the first destructive stage."""
import json
import os
from pathlib import Path
import shutil

import pytest

from test_data_reset_finish_notice import WRITERS, compose_gateway, last_json
from test_data_reset_release import product, arguments  # noqa: F401  (fixture)
import data_reset_backup as backup
import data_reset_keep as keep
import data_reset_manifest as journal
import data_reset_walk as walk
import release_data_reset

AUTHORIZATION = {'quote': 'synthetic owner decision: delete the legacy data, keep the agreed settings',
                 'at': '2026-10-30T20:44+08:00', 'source': 'synthetic owner notebook'}


@pytest.fixture
def declined(product, monkeypatch):
    product.stores.settings['backup'] = {'mode': 'owner_declined', 'authorization': dict(AUTHORIZATION)}
    monkeypatch.setattr(backup, 'run', lambda *a, **k: pytest.fail('no offsite copy command may run in this mode'))
    return product


def delete(product):
    return arguments(product, backup_command=None)


def snapshot(product):
    return keep.directory(product.stores.settings)


def test_a_full_no_backup_reset_ends_deleted_with_the_keep_set_intact_and_the_authorization_in_the_receipt(declined, capsys):
    product = declined
    history = Path(product.stores.roots['hermes']) / 'state.db'
    release_data_reset.command(product.host, delete(product))
    receipt = last_json(capsys.readouterr().out)
    assert receipt['state'] == 'deleted' and receipt['verification']['keep_verified'] and not history.exists()
    assert receipt['backup']['mode'] == 'owner_declined' and receipt['backup']['authorization'] == AUTHORIZATION
    assert receipt['backup']['copy_created'] is False and receipt['cold_mode'] == 'delete'
    named = receipt['backup']['keep_snapshot']
    assert named['path'] == str(snapshot(product)) and named['items'] > 0
    state = journal.load(product.stores.settings)
    kept = [item for item in keep.items(state['plan']) if not item[3]]
    mixed = [item for item in keep.items(state['plan']) if item[3]]
    assert kept and mixed
    assert all(keep.digest(snapshot(product) / root / rel) == sha for root, rel, sha, _, _ in kept)
    assert not any((snapshot(product) / root / rel).exists() for root, rel, _, _, _ in mixed)  # history goes
    assert WRITERS <= product.active
    release_data_reset.guard_start(product.host)


@pytest.mark.parametrize('fault', ['capacity', 'unverified', 'missing'])
def test_a_missing_or_unverified_snapshot_refuses_before_any_deletion_and_starts_on_the_old_data(declined, monkeypatch, fault):
    product = declined
    history = Path(product.stores.roots['hermes']) / 'state.db'
    inside = lambda path: str(path).startswith(str(snapshot(product)))
    if fault == 'capacity':  # the plan's own budget, before anything is written
        import data_reset_cut
        monkeypatch.setattr(data_reset_cut, 'keep_snapshot_charge', lambda *a, **k: {'bytes': 10 ** 18, 'inodes': 1})
    elif fault == 'unverified':
        real = shutil.copy2
        def copy(source, target, *a, **k):
            result = real(source, target, *a, **k)
            if inside(target):
                Path(target).write_bytes(b'not the planned bytes')
            return result
        monkeypatch.setattr(shutil, 'copy2', copy)
    else:
        real = journal.save
        monkeypatch.setattr(journal, 'save', lambda path, value: None if inside(path) else real(path, value))
    code = {'capacity': 'RESET_CUT_CAPACITY', 'unverified': 'RESET_KEEP_SNAPSHOT_UNVERIFIED',
            'missing': 'RESET_KEEP_SNAPSHOT_MISSING'}[fault]
    with pytest.raises(RuntimeError, match='^' + code + '$'):
        release_data_reset.command(product.host, delete(product))
    assert history.exists() and journal.load(product.stores.settings) is None and not snapshot(product).exists()
    assert WRITERS <= product.active
    release_data_reset.guard_start(product.host)  # nothing deleted: no fence


def test_without_the_authorization_the_k_path_is_the_only_path(product):
    with pytest.raises(RuntimeError, match='^RESET_DELETE_ARGUMENTS$'):
        release_data_reset.command(product.host, delete(product))
    for broken in ({'mode': 'owner_declined'}, {'mode': 'skip', 'authorization': AUTHORIZATION},
                   {'mode': 'owner_declined', 'authorization': {**AUTHORIZATION, 'quote': ' '}}):
        product.stores.settings['backup'] = broken
        with pytest.raises(RuntimeError, match='^RESET_BACKUP_AUTHORIZATION_INVALID$'):
            release_data_reset.command(product.host, delete(product))
    assert (Path(product.stores.roots['hermes']) / 'state.db').exists()


def test_an_interrupted_no_backup_reset_resumes_after_rereading_the_snapshot(declined, monkeypatch, capsys):
    product = declined
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    assert state['done'] == ['postgres', 'mixed'] and journal.fenced(state)
    with pytest.raises(ValueError, match='^RESET_RECOVERY_REQUIRED$'):
        release_data_reset.guard_start(product.host)
    reread = []  # a damaged snapshot here is the failure fact: test_rr13_a_damaged_snapshot_mid_delete_...
    real_verify = keep.verify
    monkeypatch.setattr(keep, 'verify', lambda *a: (reread.append(True), real_verify(*a))[1])
    product.stores.settings['backup'] = None  # the mode cannot change under a running reset
    with pytest.raises(RuntimeError, match='^RESET_BACKUP_MODE_CHANGED$'):
        release_data_reset.command(product.host, arguments(product))
    product.stores.settings['backup'] = {'mode': 'owner_declined', 'authorization': dict(AUTHORIZATION)}
    capsys.readouterr()
    release_data_reset.command(product.host, delete(product))
    assert last_json(capsys.readouterr().out)['state'] == 'deleted' and WRITERS <= product.active
    assert reread == [True]


def test_a_local_failure_in_this_mode_keeps_the_whole_snapshot_and_names_it_in_the_serious_alert(declined, monkeypatch, capsys):
    product = declined
    delivered, _ = compose_gateway(product)
    monkeypatch.setattr(release_data_reset.data_reset_delete, 'verify',
                        lambda *a, **k: (_ for _ in ()).throw(ValueError('RESET_KEEP_HASH_CHANGED')))
    with pytest.raises(RuntimeError, match='^RESET_KEEP_HASH_CHANGED$'):
        release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'backup_failed' and state['backup_failure']['check'] == 'local'
    missing = [(root, rel) for root, rel, _, _, _ in keep.items(state['plan'])
               if not (snapshot(product) / root / rel).exists() and not (snapshot(product) / root / rel).is_symlink()]
    assert missing == []
    assert len(delivered) == 1 and '本机保留数据快照' in delivered[0]['text'] and '很严重' in delivered[0]['text']
    assert '离线备份盘副本' not in delivered[0]['text']


def test_rr13_the_keep_snapshot_is_in_the_reset_budget_and_no_pg_export_is_charged(declined):
    """RR13-P2-01: the plan's capacity charges the keep snapshot's bytes and inodes on the state device, not the
    PG clear export this mode never writes; the kit's reset_peak reads exactly these rows."""
    import data_reset_cut as cut
    import data_reset_inventory
    settings = declined.stores.settings
    plan = data_reset_inventory.inventory(settings, None, declined.stores.cold)
    items = list(keep.items(plan))
    declined_charge = cut.capacity(settings, plan, database_bytes=10 ** 9)
    settings['backup'] = None
    k_charge = cut.capacity(settings, plan, database_bytes=10 ** 9)
    snapshot_bytes = sum(item[4] + 4096 for item in items) + 3 * 10 ** 9  # each copy, plus the PG keep dump bound
    assert declined_charge['keep_snapshot']['bytes'] == snapshot_bytes
    assert declined_charge['keep_snapshot']['inodes'] >= len(items) + 2
    # the offsite copy path charges a 3x DB clear export instead; the declined path charges the snapshot and no export
    assert declined_charge['created_bytes'] - k_charge['created_bytes'] == snapshot_bytes - 3 * 10 ** 9
    assert declined_charge['created_inodes'] - k_charge['created_inodes'] == declined_charge['keep_snapshot']['inodes']
    assert 'keep_snapshot' not in k_charge


def test_rr13_a_damaged_snapshot_mid_delete_is_the_failure_fact_with_the_owner_alert(declined, monkeypatch, capsys):
    """RR13-P2-02 (the reviewer's probe): past the point of no return, a snapshot that no longer reads back stops the
    remaining stages like offsite copy damage does: one failure fact, the alert, and keep-remaining as the owner's exit."""
    from types import SimpleNamespace
    product = declined
    delivered, _ = compose_gateway(product)
    with monkeypatch.context() as fault:
        fault.setattr(walk, 'remove', lambda *a, **k: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(RuntimeError):
            release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    root, rel, _, _, _ = next(item for item in keep.items(state['plan']) if not item[3])
    (snapshot(product) / root / rel).write_bytes(b'damaged while fenced')
    with pytest.raises(RuntimeError, match='^RESET_KEEP_SNAPSHOT_UNVERIFIED$'):
        release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    receipt = last_json(capsys.readouterr().out)
    assert state['state'] == 'backup_failed' and state['backup_failure']['check'] == 'snapshot'
    assert state['backup_failure']['remaining'] and journal.fenced(state) and state['done'] == ['postgres', 'mixed']
    assert receipt['owner_alert'] and 'keep-remaining' not in receipt['owner_alert']
    assert '保留剩余数据并启动' in receipt['owner_alert'] and '快照' in receipt['owner_alert']
    with pytest.raises(RuntimeError, match='^RESET_KEEP_SNAPSHOT_UNVERIFIED$'):  # the same fact, never a new run
        release_data_reset.command(product.host, delete(product))
    release_data_reset.command(product.host, SimpleNamespace(action='keep-remaining', owner_confirmed=True))
    assert journal.load(product.stores.settings)['state'] == 'kept_remaining' and WRITERS <= product.active
    assert [row['text'] for row in delivered] == [receipt['owner_alert']]


def test_rr13_restore_keep_puts_a_deleted_or_changed_kept_item_back_from_the_snapshot(declined, capsys):
    """RR13-P2-03: one owner-confirmed command restores the kept set; the restored bytes are the cut's own."""
    from types import SimpleNamespace
    product = declined
    release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    kept = [item for item in keep.items(state['plan']) if not item[3] and not (
        Path(state['plan']['roots'][item[0]]) / item[1]).is_symlink()]
    (gone_root, gone, gone_sha, _, _), (changed_root, changed, changed_sha, _, _) = kept[0], kept[1]
    live = lambda root, rel: Path(state['plan']['roots'][root]) / rel
    live(gone_root, gone).unlink()
    live(changed_root, changed).write_bytes(b'changed after the reset')
    with pytest.raises(RuntimeError, match='^RESET_OWNER_CONFIRMATION_REQUIRED$'):
        release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=False))
    assert not live(gone_root, gone).exists()
    capsys.readouterr()
    release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))
    result = last_json(capsys.readouterr().out)
    assert sorted(result['restored_files']) == sorted([gone_root + ':' + gone, changed_root + ':' + changed])
    assert keep.digest(live(gone_root, gone)) == gone_sha and keep.digest(live(changed_root, changed)) == changed_sha
    assert result['mixed_copies_not_restored'] == []  # released after the local check: no history comes back
    assert WRITERS <= product.active
    release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))
    assert last_json(capsys.readouterr().out)['restored_files'] == []  # nothing differs any more


def kept_files(state):
    return [item for item in keep.items(state['plan']) if not item[3] and not (
        Path(state['plan']['roots'][item[0]]) / item[1]).is_symlink()]


def test_rr14_a_bad_copy_changes_nothing_holds_the_service_and_raises_one_alert(declined, capsys):
    """RR14-P2-01 (the reviewer's probe): one damaged copy late in the set. Nothing is restored, the owner's later
    change stays, the writers stay stopped behind the failure fact with one alert, and keep-remaining is his exit."""
    from types import SimpleNamespace
    product = declined
    delivered, _ = compose_gateway(product)
    release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    (root0, rel0, _, _, _), (root1, rel1, _, _, _) = kept_files(state)[0], kept_files(state)[-1]
    live = Path(state['plan']['roots'][root0]) / rel0
    live.write_bytes(b'owner changed this after the reset')
    (snapshot(product) / root1 / rel1).write_bytes(b'damaged copy')
    capsys.readouterr()
    with pytest.raises(RuntimeError) as failure:
        release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))
    assert live.read_bytes() == b'owner changed this after the reset'  # nothing changed
    assert not WRITERS & product.active
    assert str(failure.value) == 'RESET_KEEP_RESTORE_UNVERIFIED'
    result = last_json(capsys.readouterr().out)
    assert result['verified'] is False and result['restored_files'] == [] and result['set_aside'] == []
    assert result['bad'] == [{'rel': root1 + ':' + rel1, 'problem': 'RESET_KEEP_SNAPSHOT_UNVERIFIED'}]
    state = journal.load(product.stores.settings)
    assert state['keep_restore_failure']['bad'] == result['bad'] and journal.held(state)
    assert not WRITERS & product.active
    with pytest.raises(ValueError, match='^RESET_RECOVERY_REQUIRED$'):
        release_data_reset.guard_start(product.host)
    queued = sorted((product.state / 'notices').glob('reset-keep-restore-failed-*.json'))
    assert len(queued) == 1 and '没有改动任何数据' in json.loads(queued[0].read_text())['text']
    release_data_reset.command(product.host, SimpleNamespace(action='keep-remaining', owner_confirmed=True))
    state = journal.load(product.stores.settings)
    assert 'keep_restore_failure' not in state and state['keep_restore_declined']['bad'] == result['bad']
    assert state['state'] == 'deleted' and WRITERS <= product.active
    assert [row['id'].split(':')[0] for row in delivered] == ['reset-keep-restore-failed']


def test_rr14_a_restore_after_the_copy_is_mended_resolves_the_fact_and_sets_aside_what_it_replaces(declined, capsys):
    """RR14-P2-01: replacing only after every copy verifies; the replaced version is kept, root-only, in the snapshot."""
    from types import SimpleNamespace
    product = declined
    compose_gateway(product)
    release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    (root0, rel0, sha0, _, _), (root1, rel1, sha1, _, _) = kept_files(state)[0], kept_files(state)[-1]
    live = Path(state['plan']['roots'][root0]) / rel0
    live.write_bytes(b'owner changed this after the reset')
    copy = snapshot(product) / root1 / rel1
    good = copy.read_bytes(); copy.write_bytes(b'damaged copy')
    with pytest.raises(RuntimeError, match='^RESET_KEEP_RESTORE_UNVERIFIED$'):
        release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))
    copy.write_bytes(good)
    capsys.readouterr()
    release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))
    result = last_json(capsys.readouterr().out)
    assert result['verified'] and result['restored_files'] == [root0 + ':' + rel0] and keep.digest(live) == sha0
    (aside,) = result['set_aside']
    assert Path(aside).read_bytes() == b'owner changed this after the reset'
    assert Path(aside).relative_to(snapshot(product)).parts[0].startswith('before-restore-')
    top = snapshot(product) / Path(aside).relative_to(snapshot(product)).parts[0]
    assert all(p.stat().st_mode & 0o777 == 0o700 for p in (top, *top.rglob('*')) if p.is_dir())
    state = journal.load(product.stores.settings)
    assert 'keep_restore_failure' not in state and state['keep_restore']['set_aside'] == [aside]
    assert not journal.held(state) and WRITERS <= product.active
    assert not list((product.state / 'notices').glob('reset-keep-restore-failed-*.json'))  # withdrawn, undelivered


def test_rr14_restored_files_and_created_directories_carry_the_cuts_owner_and_mode(declined, monkeypatch, capsys):
    """RR14-P2-03 (the reviewer's probe): run as root, a restore gives every file it writes and every directory it
    creates the owner and mode recorded at the cut (here the containers' uid 10000), never root's."""
    from types import SimpleNamespace
    product = declined
    compose_gateway(product)
    release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    receipt_path = snapshot(product) / 'keep-snapshot.json'
    receipt = json.loads(receipt_path.read_text())
    assert set(receipt['owners']) == {root + ':' + rel for root, rel, *_ in keep.items(state['plan'])}
    root, rel = next((r, p) for r, p, *_ in kept_files(state) if '/' in p)
    base = Path(state['plan']['roots'][root])
    shutil.rmtree(base / Path(rel).parts[0])  # the restore has to create the directories again
    receipt['owners'] = {key: [10000, 10000, 0o640] for key in receipt['owners']}  # the cut, as the containers own it
    receipt['directories'] = {key: [10000, 10000, 0o750] for key in receipt['directories']}
    receipt_path.write_text(json.dumps(receipt))
    chowned = []
    with monkeypatch.context() as as_root:
        as_root.setattr(keep.os, 'geteuid', lambda: 0)
        as_root.setattr(keep.os, 'chown', lambda path, uid, gid, follow_symlinks=True: chowned.append(
            (Path(path).name, uid, gid, follow_symlinks)))
        capsys.readouterr()
        release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))
    result = last_json(capsys.readouterr().out)
    restored = [base / r.split(':', 1)[1] for r in result['restored_files'] if r.startswith(root + ':')]
    created = sorted({base / d for d in map(Path, (r.relative_to(base) for r in restored)) for d in list(d.parents)[:-1]})
    assert base / rel in restored and (base / rel).parent in created
    assert all(uid == gid == 10000 and follow is False for _, uid, gid, follow in chowned)
    names = [name for name, *_ in chowned]
    assert all(names.count(path.name) >= 1 for path in created)  # every created directory got the cut's owner
    assert len(chowned) == len(result['restored_files']) + len(created)
    assert all(path.stat().st_mode & 0o777 == 0o750 for path in created)
    assert all(path.lstat().st_mode & 0o777 == 0o640 for path in restored if not path.is_symlink())


def test_reset_policy_avatar_looks_at_the_configured_production_directory_survive_and_are_in_the_snapshot(declined):
    """The deployed gateway stores avatar looks at PAIOS_APPEARANCE_IMAGE_DIR=/var/lib/paios/state/appearance-images: they
    are planned keep, copied into the keep snapshot and still there after the reset; history beside them goes."""
    product = declined
    product.stores.settings['appearance_images'] = 'state/appearance-images/'
    owner = Path(product.stores.roots['owner'])
    looks = ['state/appearance-images/image-00000000-0000-4000-8000-00000000000%d.json' % n for n in (1, 2)]
    for relative in looks:
        (owner / relative).parent.mkdir(parents=True, exist_ok=True)
        (owner / relative).write_text('{"look":"synthetic"}')
    (owner / 'state/old-history.json').write_text('{"history":"synthetic"}')
    release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    planned = {row['path']: row['action'] for row in state['plan']['files'] if row['root'] == 'owner'}
    assert all(planned[relative] == 'keep' for relative in looks)
    assert all((snapshot(product) / 'owner' / relative).is_file() for relative in looks)
    assert all((owner / relative).read_text() == '{"look":"synthetic"}' for relative in looks)
    assert not (owner / 'state/old-history.json').exists()


def unix_socket(path, monkeypatch):
    """A bound unix socket at `path` (bound by its short relative name: AF_UNIX paths are limited to ~104 bytes)."""
    import socket
    path.parent.mkdir(parents=True, exist_ok=True)
    with monkeypatch.context() as here:
        here.chdir(path.parent)
        server = socket.socket(socket.AF_UNIX); server.bind(path.name); server.close()
    assert path.is_socket()


def test_reset_policy_a_stale_ssh_control_socket_goes_with_its_cleared_tree_and_is_never_kept(declined, monkeypatch):
    """Hermes leaves ssh control sockets at cache/scratch/hermes-ssh/<id>.sock on deployed hosts. The plan passes,
    the socket is no owner data (no file, byte or snapshot), the delete leaves nothing there; one in a kept
    directory is left as it is."""
    product = declined
    home = Path(product.stores.roots['hermes'])
    stale = home / 'cache/scratch/hermes-ssh/80090e490ef656eb.sock'
    unix_socket(stale, monkeypatch)
    kept_dir_socket = home / '.ssh/agent.sock'
    unix_socket(kept_dir_socket, monkeypatch)
    release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    rows = [row for row in state['plan']['files'] if row['root'] == 'hermes']
    assert not any(row['path'].endswith('.sock') and row['action'] != 'clear' for row in rows)
    assert not any(p.name.endswith('.sock') for p in snapshot(product).rglob('*'))
    assert not stale.exists() and not (home / 'cache/scratch/hermes-ssh').exists()
    assert kept_dir_socket.is_socket()  # not kept, not copied, not cleared: a kept directory is left as it is
    assert state['state'] == 'deleted'


@pytest.mark.parametrize('special', ['fifo', 'socket-in-mixed'])
def test_reset_policy_a_fifo_still_refuses_the_plan(product, monkeypatch, special):
    import data_reset
    home = Path(product.stores.roots['hermes'])
    if special == 'fifo':
        (home / 'cache/scratch/hermes-ssh').mkdir(parents=True)
        os.mkfifo(home / 'cache/scratch/hermes-ssh/control.fifo')
        with pytest.raises(ValueError, match='^RESET_SPECIAL_FILE_REFUSED$'):
            data_reset.plan(product.stores.settings, None, product.stores.cold)
    else:  # a socket where a mixed unit must be (the payment database) is no content either: still a refusal
        payment = Path(product.stores.roots['owner']) / 'central-storage/payment/payment.sqlite'
        payment.unlink()
        unix_socket(payment, monkeypatch)
        with pytest.raises(ValueError, match='RESET_'):
            data_reset.plan(product.stores.settings, None, product.stores.cold)


def test_rr13_restore_keep_needs_this_modes_snapshot(product):
    from types import SimpleNamespace
    with pytest.raises(RuntimeError, match='^RESET_KEEP_SNAPSHOT_MISSING$'):
        release_data_reset.command(product.host, SimpleNamespace(action='restore-keep', owner_confirmed=True))


def test_rr13_the_snapshot_is_root_only_and_a_kill_never_strands_the_mixed_history(declined, monkeypatch, capsys):
    """RR13-P2-04: 0700 on every snapshot directory; the mixed originals' copies go whenever the local check has
    passed, also on the run after a kill between that check and their removal."""
    product = declined
    with monkeypatch.context() as killed:
        killed.setattr(keep, 'release_mixed', lambda *a: (_ for _ in ()).throw(SystemExit(137)))
        with pytest.raises(SystemExit):
            release_data_reset.command(product.host, delete(product))
    state = journal.load(product.stores.settings)
    assert state['state'] == 'finishing' and state['verification']['keep_verified']
    directories = [snapshot(product)] + [p for p in snapshot(product).rglob('*') if p.is_dir() and not p.is_symlink()]
    assert all(path.stat().st_mode & 0o777 == 0o700 for path in directories)
    mixed = [snapshot(product) / root / rel for root, rel, _, is_mixed, _ in keep.items(state['plan']) if is_mixed]
    assert mixed and all(path.exists() for path in mixed)
    release_data_reset.command(product.host, delete(product))
    assert not any(path.exists() for path in mixed)
    assert journal.load(product.stores.settings)['state'] == 'deleted'
