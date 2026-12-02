"""One product reporting contract reaches main and selfcheck native prompts."""
from pathlib import Path
from test_consent_nonblocking import consent
from test_provider_context import schemas, native_runtime
import pytest


PRODUCT = Path(__file__).parents[2] / 'integrations/hermes/personal_aios'


def test_shared_reporting_contract_reaches_native_parent_and_child(consent):
    from run_agent import AIAgent
    from tools.delegate_tool_progress import _build_child_system_prompt
    heading = '### 只报告记录支持的事实'
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    rules = (heading + main.split(heading, 1)[1].split('\n### ', 1)[0]).strip()
    heading = '### 子代理需要主人介入'
    owner_input = (heading + main.split(heading, 1)[1].split('\n### ', 1)[0]).strip()
    for task in ('', _build_child_system_prompt('自检：投递报告')):
        agent = AIAgent(api_key='fixture', base_url='http://127.0.0.1:1/v1', model='fixture',
                        platform='api_server', enabled_toolsets=[], skip_context_files=True,
                        skip_memory=True, skip_background_review=True, quiet_mode=True,
                        ephemeral_system_prompt=task or None)
        try:
            prompt = agent._build_system_prompt()
            assert prompt.count(rules) == 1 and prompt.count(owner_input) == 1
        finally:
            agent.close()
    for file in ('skills/personal-aios-main/SKILL.md', 'errands/failure-selfcheck/SKILL.md'):
        assert '只报告记录支持的事实' in (PRODUCT / file).read_text()


@pytest.mark.parametrize('consent', ['general-first', 'memory-first'], indirect=True)
def test_native_dual_loader_owns_one_shared_reporting_section(consent):
    sections = [section for section in consent.manager.render_system_prompt_sections({})
                if section.id == 'personal-aios.reporting']
    assert len(sections) == 1
    assert '只报告记录支持的事实' in sections[0].content
    assert consent.manager.unload('personal_aios')
    assert consent.manager.render_system_prompt_sections({}) == []
    assert not consent.manager._memory_hook_registrations


@pytest.mark.parametrize('consent', ['general-first', 'memory-first'], indirect=True)
def test_native_reporting_section_uses_current_platform_receipt_contract(consent):
    sections = [section for section in consent.manager.render_system_prompt_sections({})
                if section.id == 'personal-aios.reporting']
    assert len(sections) == 1
    reporting = sections[0].content
    assert 'report={refs,deferred_count,model_view}' in reporting
    assert 'ReceiptLedger' in reporting and 'carry' in reporting and 'novelty' in reporting
    main = (PRODUCT / 'skills/personal-aios-main/SKILL.md').read_text()
    for obsolete in ('task_records', 'confirmation_receipts', 'prior_reports',
                     'local_reports', 'report_delta', 'observation_facts'):
        assert obsolete not in main, obsolete
    for rule in ('只报告本轮可报告的事实', '旧对话只用来判断新旧', '不复述旧结果',
                 '读取或生成报告不是发布或 ACK', '发布也不是 ACK',
                 '主体、目标、动作、范围和时间', '实际影响及其核验',
                 '不能据此补出实体行为、界面显示', '明确保留 unknown 的对象及范围',
                 '数值、单位、内容、来源和记录时间沿用回执',
                 '执行结果、结果投递和各自的因果分开报告',
                 '结果确实未知时只读查询一次', '不重复原动作'):
        assert rule in reporting, rule
    assert '平台根据已鉴权失败观察' in main
    assert '由原生层分派' not in main
