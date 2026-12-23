"""Real native skill loading and mutation against image skills and writable profiles."""
import json
from pathlib import Path
import posixpath
import re
import subprocess
import sys
from types import SimpleNamespace

import pytest
import yaml

ROOT = Path(__file__).parents[2]
PRODUCT = ROOT / 'integrations/hermes/personal_aios'


from test_skill_registry_proposal import setup_profile


@pytest.fixture
def profile(setup_profile, monkeypatch):
    home, _, read, dispatch = setup_profile(['errands', 'shared-skills'])
    monkeypatch.setitem(globals(), '_read', read)
    monkeypatch.setitem(globals(), '_dispatch', dispatch)
    return home


def read_skill(name, **kwargs):
    return json.dumps(_read(name, **kwargs), ensure_ascii=False)


def manage(action, name='personal_aios:cloud-phone', **kwargs):
    return _dispatch(action=action, name=name, **kwargs)


def test_skill_readers_receive_referenced_tool_names_and_missing_skill_errors(profile):
    skills = {
        'cloud-phone': ('phone_start', 'phone_status', 'phone_cancel'),
        'desktop-assistant': ('search_files', 'read_text_file', 'window_capture'),
        'failure-selfcheck': ('session_search', 'skill_manage'),
        'local-tools': ('skills_list', 'skill_view', 'mcp__owner_mac__computer_use'),
        'engineering-handbook': ('skills_hub', 'skill_manage'),
    }
    for name, tools in skills.items():
        result = json.loads(read_skill('personal_aios:' + name))
        assert result['success'], name
        for tool in tools:
            assert f'`{tool}`' in result['content'], (name, tool)
    assert not json.loads(read_skill('personal_aios:owner-mac-computer-use'))['success']
    assert not json.loads(read_skill('personal_aios:missing-contract-skill'))['success']
    package = (ROOT / 'capability/packages/owner-mac/skills/owner-mac/SKILL.md').read_text()
    assert 'mcp__owner_mac__computer_use' in package
    assert '后台能力缺失或执行失败时停止受影响的动作，报告未完成，不切换前台重试。' in package
    assert 'delivery_mode="foreground"' not in package and 'effect=' not in package


def test_reused_official_tool_skills_load_dynamically_with_apache_license(profile):
    handbook = json.loads(read_skill('personal_aios:engineering-handbook'))['content']
    validator = PRODUCT / 'shared-skills/skill-creator/scripts/quick_validate.py'
    for name, references in {
        'skill-creator': ['references/openai_yaml.md'],
        'cli-creator': ['references/agent-cli-patterns.md'],
        'mcp-builder': ['reference/mcp_best_practices.md', 'reference/python_mcp_server.md',
                        'reference/node_mcp_server.md', 'reference/node_mcp_server_v2.md', 'reference/evaluation.md'],
    }.items():
        skill = 'personal_aios:' + name
        assert skill in handbook
        result = json.loads(read_skill(skill))
        assert result['success'], result
        directory = Path(result['skill_dir'])
        subprocess.run([sys.executable, validator, directory], check=True)
        assert re.search(r'Apache License\s+Version 2\.0,', (directory / 'LICENSE.txt').read_text())
        for path in references:
            loaded = json.loads(read_skill(skill, file_path=path))
            assert loaded['success'], loaded
            assert loaded['content'] == (directory / path).read_text()
    local = json.loads(read_skill('personal_aios:local-tools'))['content']
    for tool in ('paios_sky_harness', 'mcp__owner_mac__computer_use', 'command -v freefall', 'freefall mcp', 'wechat-mac'):
        assert f'`{tool}`' in local
    candidate = profile / 'validated-workshop-skill'
    candidate.mkdir()
    (candidate / 'SKILL.md').write_text(
        '---\nname: validated-workshop-skill\ndescription: Synthetic workshop skill.\n'
        'adapter_modules: []\nbudget_reason: Synthetic fixture budget.\n---\nBody.\n')
    subprocess.run([sys.executable, validator, candidate], check=True)


def test_model_facing_persona_and_skills_do_not_expose_internal_turn_exit_reason():
    for path in [*PRODUCT.glob('persona/**/*.md'), *PRODUCT.rglob('SKILL.md')]:
        assert 'delegation_waiting' not in path.read_text(), str(path.relative_to(PRODUCT))


def test_wechat_usage_rules_live_only_in_the_package_skill():
    # One authority (PLAN-0008): a sub-agent that loads only wechat-mac must see every usage rule (11-09 RQ-305).
    package = (ROOT / 'capability/packages/wechat-mac/skills/wechat-mac/SKILL.md').read_text()
    errand = (PRODUCT / 'errands/wechat/SKILL.md').read_text()
    for rule in ('发送前不预告确认，只有平台实际弹出确认卡后才说明', '不主动说明对方是否收到或已读',
                 '只有主人问对方有没有读时，才说明看不到已读状态', '先用带 `recipient` 的 `wechat_read_recent` 读对方最近的消息',
                 '主人给了要发的原文时，`text` 一字不差照抄，标点、空格、表情都不改', '主人只给意思、要求代拟时才组织文字'):
        assert rule in package and rule not in errand
    for text in (package, errand):
        assert '首次向该人发送' not in text and '首次发送由平台确认' not in text
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    assert 'context 标明「要发的原文」并一字不差交给子代理' in main


def test_model_facing_undo_instructions_do_not_teach_a_fixed_trigger(monkeypatch):
    monkeypatch.syspath_prepend(str(PRODUCT.parent))
    from personal_aios import workshop
    texts = {str(path.relative_to(PRODUCT)): path.read_text()
             for path in [*PRODUCT.glob('persona/**/*.md'), *PRODUCT.rglob('SKILL.md')]}
    schemas = {}
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, fn: schemas.update({name: schema})))
    assert 'build' not in schemas['skills_hub']['parameters']['properties']['action']['enum']
    texts['skills_hub'] = json.dumps(schemas['skills_hub'], ensure_ascii=False)
    assert not [name for name, text in texts.items() if '改回去' in text]


def test_phone_closeout_rules_reach_native_skill_readers(profile):
    from tools.skills_tool import skill_view
    from tools.delegate_tool_progress import _build_child_system_prompt
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    cloud = json.loads(read_skill('personal_aios:cloud-phone'))['content']
    child = _build_child_system_prompt('核对手机跑腿', context=cloud)
    for text in (main, child):
        assert '已开始，job_id=X；结果将以 errand_result 返回' in text
        assert '没有证据，不推断结果或首次确认仍待处理' in text
        assert 'phone_status' in text and '最近 600 秒' in text
    assert 'errand_result 和 approval decision 是权威记录' in main
    assert '平台回执中的账户决定' in main
    assert '只报告记录支持的事实' in main
    assert 'tool_trace' in main and '不包含工具结果原文' in main
    assert 'context' in main



def test_background_preparation_prompt_preserves_front_priority_and_read_only_scope():
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    rules = [line for line in main.splitlines() if line.startswith('后台准备：')]
    assert len(rules) == 1
    for clause in ('paios_background_status', '`active_runs` 为空（没有在办的任务）',
                   '无主人前台任务', '`active_runs` 非空、查询失败或状态未知时不新增准备工人', '只读检索、整理草稿',
                   '来源、获取时间、有效期与未知', '过期不当作当前事实',
                   '主代理核验并交付', '不得发送、付款或修改主人文件',
                   '不代表 CPU 空闲', '不调用会写 checkpoint/通知的 `paios_watch_check`'):
        assert clause in rules[0], clause


def test_office_edit_method_reaches_native_skill_readers(profile):
    from tools.skills_tool import skill_view
    batch = json.loads(read_skill('personal_aios:code-batch-operation'))['content']
    desktop = json.loads(read_skill('personal_aios:desktop-assistant'))['content']
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    for phrase in ('### 修改已有 Office 文件', '保留原有内容和格式', 'Excel 或 WPS 原生接口',
                   'keep_vba=True', '不手拼 zip'):
        assert phrase in batch, phrase
    assert 'code-batch-operation' in desktop and '「修改已有 Office 文件」' in main
    assert 'zipfile' not in main and '保留原 Sheet 的 XML' not in main

@pytest.mark.parametrize('product', ['cloud-phone', 'code-batch-operation'])
def test_create_and_hub_same_bare_name_preserve_namespaced_image(profile, product):
    from tools.skills_hub_install import install_from_quarantine, quarantine_bundle
    from tools.skills_hub_models import SkillBundle
    from tools.skills_guard import scan_skill
    original = (Path(json.loads(read_skill('personal_aios:' + product))['skill_dir']) / 'SKILL.md').read_text()
    result = manage('create', product, content=original, category='errands')
    assert result['success'], result
    local = profile / 'skills/errands' / product / 'SKILL.md'
    assert local.read_text() == original
    bundle = SkillBundle(product, {'SKILL.md': original}, 'official', 'fixture/' + product, 'builtin')
    quarantine = quarantine_bundle(bundle)
    installed = install_from_quarantine(quarantine, product, 'local', bundle, scan_skill(quarantine))
    assert (installed / 'SKILL.md').read_text() == original
    assert local.read_text() == original
    image = Path(json.loads(read_skill('personal_aios:' + product))['skill_dir']) / 'SKILL.md'
    assert image.is_relative_to(PRODUCT) and image.read_text() == original


def test_wechat_linked_index_resolves_all_bundled_mac_sources(profile):
    from tools.skills_tool import skill_view
    skill = json.loads(read_skill('personal_aios:wechat'))
    index_path = 'references/scripts.md'
    assert index_path in skill['linked_files']['references']
    index = json.loads(read_skill('personal_aios:wechat', file_path=index_path))
    assert index['success'], index
    targets = {posixpath.normpath('references/' + target)
               for target in re.findall(r'\]\(([^)]+)\)', index['content'])}
    root = PRODUCT / 'errands/wechat'
    assert targets == {str(path.relative_to(root)) for path in (root / 'scripts').glob('*.swift')} | {
        'scripts/install.py', 'references/cache-key.txt', 'references/wechat-bridge-mac-LICENSE'}
    for target in targets:
        loaded = json.loads(read_skill('personal_aios:wechat', file_path=target))
        assert loaded['success'], loaded
        assert loaded['content'] == (root / target).read_text()


@pytest.mark.parametrize('origin', ['user', 'background_review'])
@pytest.mark.parametrize('action', ['edit', 'patch', 'batch'])
def test_product_improvements_are_applicable_release_patches(profile, tmp_path, origin, action):
    from tools.skills_tool import skill_view
    from tools.skill_provenance import set_current_write_origin, reset_current_write_origin
    original = (PRODUCT / 'errands/cloud-phone/SKILL.md').read_text()
    old = '# 云手机'
    assert old in original
    new = old + '\n\n只有 phone_status stage=ready 才算恢复完成，installing 返回 busy。'
    token = set_current_write_origin(origin)
    try:
        assert json.loads(read_skill('personal_aios:cloud-phone'))['success']  # Review reads the exact product source.
        if action == 'edit':
            result = manage(action, 'personal_aios:cloud-phone', content=original.replace(old, new))
        elif action == 'patch':
            result = manage(action, 'personal_aios:cloud-phone', old_string=old, new_string=new)
        else:
            result = manage('patch', operations=[
                {'action': 'patch', 'old_string': old, 'new_string': new},
                {'action': 'patch', 'old_string': 'installing 返回 busy', 'new_string': 'installing 仍返回 busy'}])
    finally:
        reset_current_write_origin(token)
    assert result['success'] and result['applied'] is False, result
    patch = Path(result['release_candidate'])
    assert patch.is_file() and 'self-release' in result['message']
    assert result['patch'] == patch.read_text()
    assert json.loads(patch.with_name('reason.json').read_text())['origin'] == origin
    assert not list((profile / 'skills').rglob('SKILL.md'))
    assert (PRODUCT / 'errands/cloud-phone/SKILL.md').read_text() == original
    checkout = tmp_path / 'release-workspace'
    target = checkout / 'integrations/hermes/personal_aios/errands/cloud-phone/SKILL.md'
    target.parent.mkdir(parents=True)
    target.write_text(original)
    subprocess.run(['git', 'apply', str(patch)], cwd=checkout, check=True, capture_output=True)
    assert 'phone_status stage=ready' in target.read_text()
    assert ('installing 仍返回 busy' in target.read_text()) == (action == 'batch')


def test_all_product_skills_are_qualified_and_local_tier_keeps_native_precedence(profile):
    from tools.skill_manager_tool import _find_skill
    from tools.skills_tool import skills_list
    products = [*PRODUCT.glob('errands/*/SKILL.md'), *PRODUCT.glob('shared-skills/*/SKILL.md')]
    for path in products:
        declared = yaml.safe_load(path.read_text().split('---', 2)[1])['name']
        local = profile / 'skills/errands' / declared / 'SKILL.md'
        local.parent.mkdir(parents=True, exist_ok=True)
        local.write_text(path.read_text().replace('description:', 'description: Local shadow ', 1) + '\nLocal shadow must remain local.\n')
        result = json.loads(read_skill('personal_aios:' + declared))
        assert result['success'] and Path(result['skill_dir']) == path.parent, result
        assert 'Local shadow' not in result['content']
        bare = json.loads(read_skill(declared))
        assert bare['success'] and Path(bare['skill_dir']) == local.parent, bare
        assert _find_skill('errands/' + declared)['path'] == local.parent
    listing = json.loads(skills_list())
    assert listing['success'], listing
    listed = {s['name']: s for s in listing['skills']}
    for path in products:
        declared = yaml.safe_load(path.read_text().split('---', 2)[1])['name']
        assert 'Local shadow' not in listed['personal_aios:' + declared]['description']
        assert 'Local shadow' in listed[declared]['description']
    shadow = profile / 'skills/errands/cloud-phone/SKILL.md'
    saved = shadow.read_bytes()
    result = manage('patch', old_string='# 云手机', new_string='# 云手机\nProduct improvement.')
    assert result['success'] and result['applied'] is False, result
    assert shadow.read_bytes() == saved
    external = profile.parent / 'third-party'
    for root, text in [(profile / 'skills', 'local'), (external, 'external')]:
        path = root / 'third-party/SKILL.md'
        path.parent.mkdir(parents=True)
        path.write_text('---\nname: third-party\ndescription: Independent procedure.\n---\n' + text)
    config = yaml.safe_load((profile / 'config.yaml').read_text())
    config['skills']['external_dirs'].append(str(external))
    (profile / 'config.yaml').write_text(yaml.safe_dump(config))
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(profile)
    try:
        result = json.loads(read_skill('third-party'))
        assert result['success'] and Path(result['skill_dir']) == profile / 'skills/third-party', result
        assert result['content'].endswith('local')
    finally:
        reset_hermes_home_override(token)


def test_ordinary_learning_is_immediate_and_profile_bound(profile, tmp_path):
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from tools.skills_tool import skill_view
    content = '---\nname: new-method\ndescription: Use a new method.\n---\nFirst draft.\n'
    assert manage('create', 'new-method', content=content)['success']
    assert manage('patch', 'new-method', old_string='First draft.', new_string='Improved.')['success']
    assert 'Improved.' in json.loads(read_skill('new-method'))['content']
    renamed = manage('patch', 'new-method', old_string='name: new-method', new_string='name: cloud-phone')
    assert renamed['success'], renamed
    assert 'name: cloud-phone' in (profile / 'skills/new-method/SKILL.md').read_text()
    assert Path(json.loads(read_skill('personal_aios:cloud-phone'))['skill_dir']).is_relative_to(PRODUCT)
    other = tmp_path / 'other'
    other.mkdir()
    (other / 'config.yaml').write_text('skills: {external_dirs: []}\n')
    token = set_hermes_home_override(other)
    try:
        assert manage('create', 'cloud-phone', content=content.replace('new-method', 'cloud-phone'))['success']
    finally:
        reset_hermes_home_override(token)
    assert (Path(json.loads(read_skill('personal_aios:cloud-phone'))['skill_dir']) / 'SKILL.md').is_relative_to(PRODUCT)


def test_product_batch_rejects_clobber_and_invalid_shape_without_a_partial_proposal(profile):
    original = (PRODUCT / 'errands/cloud-phone/SKILL.md').read_text()
    result = manage('patch', operations=[
        {'action': 'patch', 'name': 'personal_aios:cloud-phone', 'old_string': '# 云手机', 'new_string': '# 云手机\nImprovement A.'},
        {'action': 'patch', 'name': 'personal_aios:cloud-phone', 'content': original + '\nImprovement B.\n'}])
    assert not result['success'] and 'silently discard' in result['error'], result
    result = manage('patch', operations={'action': 'patch'}, old_string='# 云手机', new_string='# changed')
    assert not result['success'] and 'non-empty array' in result['error'], result
    assert not (profile / 'release-workspace').exists()


def test_background_product_attachment_proposal_can_add_a_new_file(profile, tmp_path):
    from tools.skill_provenance import BACKGROUND_REVIEW, set_current_write_origin, reset_current_write_origin
    token = set_current_write_origin(BACKGROUND_REVIEW)
    try:
        result = manage('write_file', file_path='references/learned-step.md', file_content='A new procedure.\n')
    finally:
        reset_current_write_origin(token)
    assert result['success'] and not result['applied'], result
    patch = Path(result['release_candidate'])
    assert patch.read_text() == result['patch']
    checkout = tmp_path / 'release-workspace'
    checkout.mkdir()
    subprocess.run(['git', 'apply', str(patch)], cwd=checkout, check=True, capture_output=True)
    target = checkout / 'integrations/hermes/personal_aios/errands/cloud-phone/references/learned-step.md'
    assert target.read_text() == 'A new procedure.\n'
    assert not list((profile / 'skills').rglob('SKILL.md'))
