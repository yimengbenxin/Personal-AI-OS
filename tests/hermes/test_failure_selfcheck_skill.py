"""Failure recovery uses native skill authority and the existing repair boundary."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from test_skill_authority import setup_profile, profile, manage, PRODUCT, read_skill


def test_selfcheck_is_native_product_skill(profile):
    from tools.skills_tool import skill_view
    from tools.delegate_tool_progress import _build_child_system_prompt
    result = json.loads(read_skill('personal_aios:failure-selfcheck'))
    assert result['success'], result
    assert (Path(result['skill_dir']) / 'SKILL.md') == PRODUCT / 'errands/failure-selfcheck/SKILL.md'
    child = _build_child_system_prompt('自检：查店铺', context=result['content'])
    for required in ('phone_status', 'session_search', 'CheckoutStop', 'build_input_ref',
                     'cancelled_by_user', '只读核对', 'skill_manage', 'applied=false'):
        assert required in child


def test_delivery_failure_selfcheck_reads_the_recorded_cause_not_log_channel(profile):
    from tools.skills_tool import skill_view
    from tools.delegate_tool_progress import _build_child_system_prompt
    app = {'kind': 'errand_delivery_failed', 'job_id': 'job-63e081726062', 'title': '在 fixture 微信中给联系人', 'task': '发送文本',
           'terminal_reason': 'failed', 'error_code': 'ERRAND_REPORT_NOT_DELIVERED', 'stage': 'report_run',
           'reason': 'report run run-1 ended failed before recipient selection',
           'evidence_ref': {'tool': 'phone_status', 'job_id': 'job-63e081726062'}}
    content = json.loads(read_skill('personal_aios:failure-selfcheck'))['content']
    child = _build_child_system_prompt('自检：' + app['title'],
        context=content + '\nSource failure observation:\n' + json.dumps(app, ensure_ascii=False))
    assert app['error_code'] in child and app['stage'] in child and app['reason'] in child
    assert app['evidence_ref']['job_id'] in child
    assert 'request_context_complete 不为 true' in child
    assert '禁止任何复跑' in child
    assert 'execution、delivery、task_retry_allowed' in child
    assert '只报告记录支持的事实' in child
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    assert '只报告记录支持的事实' in main
    assert '活动自检接收其结果，不开启独立主人汇报' in main
    assert '进入本轮的 errand_result 都须用 text/voice 汇报' in main
    assert 'ERRAND_REPORT_REQUIRED' in main



def test_recovery_tools_are_registered_native_contracts(profile):
    from tools import skills_tool, skill_manager_tool, session_search_tool
    from tools.registry import registry
    for name in ('skill_view', 'skill_manage', 'session_search'):
        assert registry.get_entry(name), name
    schema = registry.get_schema('session_search')['parameters']['properties']
    assert 'session_id' in schema  # Native session-read mode; no invented session_read tool.
    assert registry.get_entry('skill_product.propose') is None
    assert registry.get_entry('session_read') is None


def test_selfcheck_product_lesson_is_candidate_and_repair_rejects_child(profile, monkeypatch):
    from tools.skills_tool import skill_view
    from integrations.hermes.personal_aios import workshop
    from hermes_cli import config
    result = json.loads(read_skill('personal_aios:failure-selfcheck'))
    assert result['success'], result
    original = result['content']
    proposal = manage('patch', 'personal_aios:failure-selfcheck', old_string='# 失败自检',
                      new_string='# 失败自检\n已验证的通用经验。')
    assert proposal['success'] and proposal['applied'] is False, proposal
    assert Path(proposal['release_candidate']).is_file()
    assert json.loads(read_skill('personal_aios:failure-selfcheck'))['content'] == original

    ids = {'session_id': 'session-a', 'task_id': 'task-a', 'turn_id': 'turn-a',
           'tool_call_id': 'call-a', 'api_request_id': 'request-a'}
    admitted_origin = {'kind': 'system_selfcheck', 'failed_card': 'failed:0',
                       'principal_id': 'owner-a', 'origin_processed_event_id': 'event-a'}
    current = {'origin': None}
    calls, builds, registered = [], [], {}
    from integrations.hermes import yimi_call_context as yimi_gateway
    monkeypatch.setattr(yimi_gateway, 'current_call', lambda call=None: dict(ids))
    provider = SimpleNamespace(_gateway_request=lambda path, body, **kwargs:
        calls.append((path, body)) or dict(current))
    monkeypatch.setattr(config, 'load_config', lambda: {'personal_aios': {'builder_url': 'https://builder.invalid'}})
    monkeypatch.setattr(workshop, 'builder_request', lambda path, body, service, **kwargs:
        builds.append((path, body)) or {'status': 'queued'})
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, handler:
                                      registered.update({name: (schema, handler)})), provider)
    schema, hub = registered['skills_hub']
    assert 'repair' in schema['parameters']['properties']['action']['enum']
    with pytest.raises(ValueError, match='admitted build origin'):
        hub({'action': 'repair', 'value': 'Data-free executor timeout defect.'})
    current['origin'] = admitted_origin
    assert json.loads(hub({'action': 'repair', 'value': 'Data-free executor timeout defect.'})) == {'status': 'queued'}
    assert calls == [('tool-context', ids), ('tool-context', ids)]
    assert builds == [('/repair', {'input': 'Data-free executor timeout defect.', 'origin': admitted_origin})]
