"""The owner's keep list: settings, authorizations, training and the system itself survive the reset."""
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from data_reset_fixtures import write
from data_reset_policy import appearance_directory, classify, tree_kind
import data_reset_host

APPEARANCE_IMAGES = 'appearance-images/'  # the documented PAIOS_APPEARANCE_IMAGE_DIR below /var/lib/paios
PRODUCTION_IMAGES = 'state/appearance-images/'  # configured deployment directory
OWNER_MOUNTS = [{'type': 'bind', 'source': '/owner', 'target': '/var/lib/paios'},
                {'type': 'volume', 'source': 'errands', 'target': '/var/lib/paios/state/errands'}]
KINDS = ('send', 'login', 'delete', 'external', 'file_edit', 'read')


@pytest.mark.parametrize('kind', KINDS)
def test_every_effect_consent_kind_is_an_owner_authorization(kind):
    # effect-consent.ts persists one grant per consent key; the policy decides by path, never by reading grants.
    relative = 'central-storage/effect-consents/' + hashlib.sha256(kind.encode()).hexdigest()
    assert tree_kind('owner', 'central-storage/effect-consents') in ('keep', 'mixed')
    assert classify('owner', relative) == 'keep'


@pytest.mark.parametrize('relative,appearance', [
    ('central-storage/personality-zones/' + 'a' * 64, None),  # personality/zone.ts: 依米's persona preference document
    (APPEARANCE_IMAGES + 'image-00000000-0000-4000-8000-000000000000.json', APPEARANCE_IMAGES),  # avatar looks
    (PRODUCTION_IMAGES + 'image-00000000-0000-4000-8000-000000000000.json', PRODUCTION_IMAGES),
])
def test_persona_preferences_and_avatar_looks_are_kept(relative, appearance):
    assert classify('owner', relative, appearance) == 'keep'
    assert tree_kind('owner', relative.split('/')[0], appearance) in ('keep', 'mixed')


def test_history_next_to_kept_authorities_is_still_cleared():
    for relative in ('central-storage/scope-grants/' + 'a' * 64, 'central-storage/voiceprint-evaluations/' + 'b' * 64,
                     'state/other/x.json', 'central-storage/objects/' + 'c' * 64):
        assert classify('owner', relative, PRODUCTION_IMAGES) == 'clear'
    # Looks are kept only where the Gateway stores them: the other directory is not an avatar authority.
    assert classify('owner', APPEARANCE_IMAGES + 'x.json', PRODUCTION_IMAGES) == 'clear'
    assert tree_kind('owner', 'state', PRODUCTION_IMAGES) == 'mixed' and tree_kind('owner', 'state') == 'clear'


@pytest.mark.parametrize('directory,expected', [
    ('', None), ('/var/lib/paios/appearance-images', APPEARANCE_IMAGES), ('/var/lib/paios/state/appearance-images', PRODUCTION_IMAGES),
    ('/srv/avatars', 'refused'), ('/var/lib/paios', 'refused'), ('/var/lib/paios/state/errands/looks', 'refused'),
    ('/var/lib/paios/central-storage', 'refused'), ('/var/lib/paios/central-storage/payment/looks', 'refused'),
    ('/var/lib/paios/../srv/avatars', 'refused'), ('relative/looks', 'refused')])
def test_the_configured_avatar_directory_is_the_one_authority_inside_the_owner_data(directory, expected):
    if expected == 'refused':
        with pytest.raises(ValueError, match='^RESET_APPEARANCE_IMAGE_DIR_UNMAPPED$'):
            appearance_directory(directory, OWNER_MOUNTS)
    else:
        assert appearance_directory(directory, OWNER_MOUNTS) == expected


@pytest.mark.parametrize('directory,refused', [('', False), ('/var/lib/paios/appearance-images', False),
                                               ('/var/lib/paios/state/appearance-images', False), ('/srv/avatars', True)])
def test_avatar_image_directory_outside_the_kept_path_refuses_before_any_inventory(tmp_path, directory, refused):
    owner = tmp_path / 'owner'; owner.mkdir()
    definition = {'services': {'gateway': {'environment': {'PAIOS_APPEARANCE_IMAGE_DIR': directory},
                                           'volumes': [{'type': 'bind', 'source': str(owner), 'target': '/var/lib/paios'}]}}}
    host = SimpleNamespace(config={'data_reset': {'id': 'RQ-102-N15'}}, suffix='', definition=lambda release: definition)
    with pytest.raises(Exception) as raised:
        data_reset_host.settings(host, tmp_path)
    # A mapped directory proceeds past the guard and only then fails on this deliberately incomplete Compose model.
    assert (str(raised.value) == 'RESET_APPEARANCE_IMAGE_DIR_UNMAPPED') is refused


@pytest.mark.parametrize('images', [APPEARANCE_IMAGES, PRODUCTION_IMAGES])
def test_inventory_keeps_all_consents_persona_and_avatar_bytes(tmp_path, images):
    from data_reset_fixtures import Stores
    from data_reset_inventory import inventory
    stores = Stores(tmp_path)
    stores.settings['appearance_images'] = images
    APPEARANCE_IMAGES = images
    owner = Path(stores.roots['owner'])
    for kind in KINDS:
        write(owner, 'central-storage/effect-consents/' + hashlib.sha256(kind.encode()).hexdigest(),
              json.dumps({'kind': kind, 'run_id': 'synthetic'}))
    write(owner, 'central-storage/personality-zones/' + 'e' * 64, '{"current":0,"previous":null,"history":[]}')
    write(owner, APPEARANCE_IMAGES + 'image-00000000-0000-4000-8000-000000000001.json', '{"owner":"synthetic"}')
    rows = {r['path']: r['action'] for r in inventory(stores.settings)['files'] if r['root'] == 'owner'}
    consents = [p for p in rows if p.startswith('central-storage/effect-consents/')]
    assert len(consents) == len(KINDS) + 2 and {rows[p] for p in consents} == {'keep'}
    assert rows['central-storage/personality-zones/' + 'e' * 64] == 'keep'
    assert rows[APPEARANCE_IMAGES + 'image-00000000-0000-4000-8000-000000000001.json'] == 'keep'


def test_named_native_profile_settings_survive_the_actual_reset_inventory(tmp_path):
    from data_reset_fixtures import Stores
    from data_reset_inventory import inventory
    stores = Stores(tmp_path)
    home = Path(stores.roots['hermes'])
    selected = ('profiles/yimi-build/config.yaml', 'profiles/yimi-build/plugins/plugin.py',
                'profiles/yimi-build/skills/own/SKILL.md', 'profiles/yimi-guest/config.yaml')
    history = ('profiles/yimi-build/cron/jobs.json', 'profiles/yimi-build/sessions/old.jsonl',
               'profiles/yimi-guest/memories/MEMORY.md')
    for relative in (*selected, *history):
        write(home, relative, 'synthetic native profile boundary')
    rows = [row for row in inventory(stores.settings)['files'] if row['root'] == 'hermes']
    def actions(relative):
        return {row['action'] for row in rows if row['path'] == relative or relative.startswith(row['path'] + '/')}
    for relative in selected:
        assert actions(relative) == {'keep'}, (relative, actions(relative))
    for relative in history:
        assert actions(relative) == {'clear'}, (relative, actions(relative))
    assert tree_kind('hermes', 'profiles') == 'mixed'
    assert tree_kind('hermes', 'profiles/yimi-build') == 'mixed'
    assert classify('owner', 'central-storage/admissions/synthetic') == 'clear'
    assert classify('hermes', 'cron/jobs.json') == 'clear'
