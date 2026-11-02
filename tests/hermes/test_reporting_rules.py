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
    for task in ('', _build_child_system_prompt('自检：投递报告')):
        agent = AIAgent(api_key='fixture', base_url='http://127.0.0.1:1/v1', model='fixture',
                        platform='api_server', enabled_toolsets=[], skip_context_files=True,
                        skip_memory=True, skip_background_review=True, quiet_mode=True,
                        ephemeral_system_prompt=task or None)
        try:
            assert agent._build_system_prompt().count(rules) == 1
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
    for rule in ('模型说法不是事实', '账户批准不证明实体点击',
                 '未变化的事实不是新进展', '读取 report 不产生 ACK',
                 '只有 OUT 验证的设备显示或播放 ACK 才推进已送达事实记录',
                 'ACK 未知不把同一事实变成新事实', '已经说过的内容不重复总结',
                 '报告投递失败不撤销原任务成功', 'task_retry_allowed=false',
                 'unknowns 和已鉴权原始来源中的未知均须保留',
                 '不补造数值或单位', '101 ms 就是 101 ms',
                 '已鉴权 task_failure D 中的 execution、delivery、request_context'):
        assert rule in reporting, rule
    assert '平台根据已鉴权失败观察' in main
    assert '由原生层分派' not in main
