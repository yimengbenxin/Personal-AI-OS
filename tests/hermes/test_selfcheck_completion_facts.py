"""Native model claims never become platform execution or delivery evidence.

Source retention/isolation is exercised by Integration errand-delivery tests.
"""
import pytest
from types import SimpleNamespace

from tools.delegate_tool_child_run import _build_result_entry, _SchemaOutcome


def result_entry(child, index=0, **result):
    return _build_result_entry(child, {'completed': True, 'final_response': 'The original task failed.', **result},
                               index, 0.1, _SchemaOutcome(None, None, [], 0))


def test_ordinary_delegate_keeps_terminal_failure_and_model_cannot_supply_source_context(monkeypatch):
    from tools import delegate_tool
    entry = result_entry(SimpleNamespace(), failed=True, error='Real provider failure')
    assert entry['status'] == 'failed' and entry['error'] == 'Real provider failure'
    assert 'source_failure' not in entry
    assert 'failure_context' not in delegate_tool.DELEGATE_TASK_SCHEMA['parameters']['properties']
    calls = []
    monkeypatch.setattr(delegate_tool, 'delegate_task', lambda **kwargs: calls.append(kwargs) or '{}')
    delegate_tool.registry.get_entry('delegate_task').handler({'goal': 'Ordinary', 'failure_context': {'fake': True}},
                                                            parent_agent=SimpleNamespace())
    assert 'failure_context' not in calls[0]


@pytest.mark.parametrize('status', ['timed_out', 'error', 'interrupted'])
def test_fabricated_native_terminal_result_does_not_promote_private_product_facts(status):
    from tools.delegate_tool_child_run import _fabricated_entry
    source = {'id': 'original:0', 'execution': {'success': True},
              'delivery': {'status': 'body_sent_without_ack'}, 'task_retry_allowed': False}
    child = SimpleNamespace(_paios_failure_context=source)
    entry = _fabricated_entry(0, status, 'Selfcheck did not finish', child, 12.5)
    assert entry['status'] == status and entry['error'] == 'Selfcheck did not finish'
    assert 'source_failure' not in entry
    source['execution']['success'] = False
    assert source['delivery']['status'] == 'body_sent_without_ack'
    assert source['task_retry_allowed'] is False


@pytest.mark.parametrize('child', [None, SimpleNamespace()])
def test_fabricated_ordinary_delegate_has_no_source_failure(child):
    from tools.delegate_tool_child_run import _fabricated_entry
    entry = _fabricated_entry(0, 'error', 'Ordinary failure', child)
    assert entry['status'] == 'error' and entry['error'] == 'Ordinary failure'
    assert 'source_failure' not in entry


def test_native_completed_child_does_not_promote_private_source_failure():
    source = {'execution': {'success': True}, 'delivery': {'status': 'body_sent_without_ack'},
              'task_retry_allowed': False}
    entry = result_entry(SimpleNamespace(_paios_failure_context=source))
    assert entry['status'] == 'completed' and entry['summary'] == 'The original task failed.'
    assert 'source_failure' not in entry and 'failure_context' not in entry
    assert source['execution']['success'] is True and source['task_retry_allowed'] is False
