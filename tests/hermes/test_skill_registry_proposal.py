"""Bounded proposal probes; run only in an isolated candidate with synthetic profiles.

These call real native registry/read/preload/cron/proposal code. Captured registration
callbacks avoid starting the whole product provider or making service requests.
They do not constitute full CLI, executor-hook, delegated-worker or production acceptance.
"""
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

ROOT = Path(os.environ.get('P1_PRODUCT_ROOT', Path(__file__).resolve().parents[2]))
PRODUCT = ROOT / 'integrations/hermes/personal_aios'


@pytest.fixture
def setup_profile(tmp_path, monkeypatch):
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
    monkeypatch.syspath_prepend(str(PRODUCT.parent))
    from personal_aios.skill_registry import register
    active = []
    def setup(groups):
        home = tmp_path / ('profile-' + str(len(active)))
        home.mkdir()
        (home / 'plugins').mkdir()
        (home / 'plugins/personal_aios').symlink_to(PRODUCT, target_is_directory=True)
        (home / 'config.yaml').write_text(yaml.safe_dump({
            'skills': {'external_dirs': [], 'inline_shell': False},
            'personal_aios': {'skill_groups': groups},
            'plugins': {'enabled': [], 'entries': {'personal_aios': {'allow_tool_override': True}}}}))
        token = set_hermes_home_override(home)
        active.append(token)
        manager = PluginManager()
        monkeypatch.setattr(plugins, 'get_plugin_manager', lambda: manager)
        monkeypatch.setattr(plugins, 'discover_plugins', lambda *a, **kw: manager)
        context = PluginContext(PluginManifest(name='personal_aios', key='personal_aios'), manager)
        handlers, hooks = {}, {}
        register(SimpleNamespace(register_skill=context.register_skill,
            register_tool=lambda name, toolset, schema, handler, **kw: handlers.update({name: handler}),
            register_hook=lambda name, callback: hooks.update({name: callback})))
        def read(name, **kwargs):
            from tools.skills_tool import skill_view
            args = {'name': name, **kwargs}
            raw = skill_view(**args)
            hooks['post_tool_call']('skill_view', args, raw)
            return json.loads(raw)
        def manage(**args):
            return json.loads(handlers['skill_manage'](args))
        return home, manager, read, manage
    yield setup
    for token in reversed(active):
        reset_hermes_home_override(token)


@pytest.mark.parametrize('groups,count', [(['errands', 'shared-skills'], 11), (['shared-skills'], 3), ([], 0)])
def test_actual_registry_selection_and_full_metadata(setup_profile, groups, count):
    _, manager, _, _ = setup_profile(groups)
    metadata = manager.list_plugin_skill_metadata()
    assert len(metadata) == count
    for entry in metadata:
        path = manager.find_plugin_skill(entry['name'])
        frontmatter = yaml.safe_load(path.read_text().split('---', 2)[1])
        assert entry['name'] == 'personal_aios:' + frontmatter['name']
        assert entry['frontmatter'] == frontmatter
        assert entry['description'] == frontmatter['description']


def test_read_supporting_cli_loader_and_native_cron_injected_bytes(setup_profile):
    _, _, read, _ = setup_profile(['errands', 'shared-skills'])
    name = 'personal_aios:wechat'
    result = read(name, file_path='references/scripts.md')
    assert result['success'], result
    assert result['content'] == (PRODUCT/'errands/wechat/references/scripts.md').read_text()
    from agent.skill_commands import _load_skill_payload
    loaded, directory, identity = _load_skill_payload('personal_aios:cloud-phone')
    original = (PRODUCT/'errands/cloud-phone/SKILL.md').read_text()
    assert identity == 'personal_aios:cloud-phone'
    assert directory == PRODUCT/'errands/cloud-phone'
    assert original in loaded['content']
    from cron.scheduler_prompt import _load_cron_skill_parts
    # Native cron has always stripped only the outer whitespace when assembling skill parts.
    assert original.strip() in '\n'.join(_load_cron_skill_parts({'id': 'synthetic'}, ['personal_aios:cloud-phone']))


def test_local_same_name_and_product_proposals_have_separate_authority(setup_profile):
    home, _, read, manage = setup_profile(['errands'])
    original = (PRODUCT/'errands/cloud-phone/SKILL.md').read_text()
    local = '---\nname: cloud-phone\ndescription: Local procedure.\n---\n\nLocal procedure.\n'
    assert manage(action='create', name='cloud-phone', content=local)['success']
    assert read('cloud-phone')['content'] == local
    assert original in read('personal_aios:cloud-phone')['content']
    saved = (home/'skills/cloud-phone/SKILL.md').read_bytes()
    candidate = manage(action='patch', name='personal_aios:cloud-phone', old_string='# 云手机', new_string='# 云手机\nA verified lesson.')
    assert candidate['success'] and candidate['applied'] is False, candidate
    assert Path(candidate['release_candidate']).read_text() == candidate['patch']
    assert (PRODUCT/'errands/cloud-phone/SKILL.md').read_text() == original
    assert (home/'skills/cloud-phone/SKILL.md').read_bytes() == saved
    mixed = manage(operations=[{'action': 'patch', 'name': 'personal_aios:cloud-phone', 'content': original+'\nLesson.\n'},
                               {'action': 'patch', 'name': 'cloud-phone', 'content': local+'\nOther.\n'}])
    assert not mixed['success'] and 'separately' in mixed['error']
    assert (home/'skills/cloud-phone/SKILL.md').read_bytes() == saved


def test_background_proposal_requires_actual_read_and_keeps_provenance(setup_profile):
    _, _, read, manage = setup_profile(['errands'])
    from tools.skill_provenance import set_current_write_origin, reset_current_write_origin
    from tools.skill_manager_guards import _reset_background_review_read_marks
    token = set_current_write_origin('background_review')
    _reset_background_review_read_marks()
    try:
        args = dict(action='patch', name='personal_aios:cloud-phone', old_string='# 云手机', new_string='# 云手机\nChecked lesson.')
        refused = manage(**args)
        assert not refused['success'] and refused['_read_before_write_required']
        assert read(args['name'])['success']
        result = manage(**args)
        assert result['success'] and result['applied'] is False, result
        reason = json.loads(Path(result['release_candidate']).with_name('reason.json').read_text())
        assert reason['origin'] == 'background_review'
        assert reason['skills'] == ['personal_aios:cloud-phone']
    finally:
        reset_current_write_origin(token)


def test_qualified_batch_keeps_clobber_and_path_guards(setup_profile):
    home, _, _, manage = setup_profile(['errands'])
    original = (PRODUCT/'errands/cloud-phone/SKILL.md').read_text()
    result = manage(operations=[{'action':'patch', 'name':'personal_aios:cloud-phone', 'old_string':'# 云手机', 'new_string':'# Improved'},
                               {'action':'patch', 'name':'personal_aios:cloud-phone', 'content': original+'\nOther.\n'}])
    assert not result['success'] and 'silently discard' in result['error']
    result = manage(action='write_file', name='personal_aios:cloud-phone', file_path='../outside.md', file_content='bad')
    assert not result['success'], result
    assert not (home/'release-workspace').exists()


def test_trusted_numeric_limits_restore_normal_limits_after_failure(setup_profile):
    setup_profile([])
    from tools import skill_manager_tool as manager
    from tools.skill_manager_batch import _BATCH_MAX_OPS
    limits = {'content_chars': 140000, 'file_bytes': 1200000, 'batch_ops': 21}
    invalid = {'operations': [{'action':'write_file', 'name':'absent', 'file_path':'references/a.txt', 'file_content':'x'}]}
    assert not json.loads(manager.apply_skill_pending(invalid, limits=limits))['success']
    assert manager._skill_replay_limit('content_chars', manager.MAX_SKILL_CONTENT_CHARS) == manager.MAX_SKILL_CONTENT_CHARS
    assert manager._skill_replay_limit('batch_ops', _BATCH_MAX_OPS) == 20
    ordinary = {'operations': [{'action':'create', 'name':f'item-{i}', 'content':f'---\nname: item-{i}\ndescription: Fixture.\n---\n\nFixture.\n'} for i in range(21)]}
    assert not json.loads(manager.apply_skill_pending(ordinary))['success']
    with pytest.raises(ValueError, match='positive integer'):
        manager.apply_skill_pending(invalid, limits={**limits, 'batch_ops': True})
