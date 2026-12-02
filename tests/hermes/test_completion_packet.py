"""Native completion notifications keep runtime attribution without product projection."""
import pytest

from tools.process_registry_notifications import format_process_notification


def test_successful_completion_keeps_summary_once_without_promoting_source_failure():
    source = {'execution': {'success': True}, 'delivery': {'status': 'unknown'}}
    text = format_process_notification({'type': 'async_delegation', 'delegation_id': 'batch', 'goals': ['Check evidence'],
        'results': [{'task_index': 0, 'status': 'completed', 'outcome': 'succeeded',
        'exit_reason': 'completed', 'summary': 'New file verification and confirmation facts.', 'source_failure': source}]})
    assert text.count('New file verification and confirmation facts.') == 1
    assert 'status=completed' in text and 'TASK 1/1' in text and 'batch' in text
    assert 'source_failure' not in text and 'execution' not in text and 'delivery' not in text


@pytest.mark.parametrize('entry', [
    {'status': 'error', 'error': 'Provider unavailable'},
    {'status': 'completed', 'outcome': 'failed', 'outcome_reason': 'No verified result', 'exit_reason': 'completed'},
    {'status': 'completed', 'outcome': 'partial', 'outcome_reason': 'Navigation blocked; purifier changed', 'exit_reason': 'completed'},
    {'status': 'completed', 'exit_reason': 'max_iterations', 'truncated': True},
])
def test_native_failure_and_partial_business_outcome_keep_context_without_repeating_summary(entry):
    text = format_process_notification({'type': 'async_delegation', 'delegation_id': 'batch', 'goals': ['Check evidence'],
        'results': [{**entry, 'task_index': 0, 'summary': 'Exact child evidence'}]})
    assert text.count('Exact child evidence') == 1
    assert f"status={entry['status']}" in text
    if entry.get('error'):
        assert entry['error'] in text and 'Partial output:' in text
    if entry.get('truncated'):
        assert 'TRUNCATED' in text and 'may be incomplete' in text
    # A model-authored business outcome never overrides the native terminal status.
    assert 'outcome_reason' not in text and 'failure_context' not in text


def test_claim_projection_preserves_raw_event_and_all_reports_without_promoting_notes():
    from copy import deepcopy
    source = {'execution': {'success': True}, 'delivery': {'status': 'unknown'},
              'summary': 'Earlier model causal guess'}
    child = {'task_index': 2, 'session_id': 'child-session', 'status': 'completed',
        'exit_reason': 'completed', 'schema_valid': True, 'summary': 'Current model summary',
        'result': {'kanban': {'body': 'Saved model cause claim'}, 'new_artifact': 'first result'},
        'outcome': 'partial', 'outcome_reason': 'Model explanation', 'source_failure': source,
        'confirmation_receipts': [{'confirmation': {'choice': 'once'}}],
        'task_records': [{'request': {}, 'result': {'runtime_status': 'not_published'}}]}
    events = [{'type': 'async_delegation', 'delegation_id': 'original-batch',
               'goals': ['one', 'two', 'Check evidence'], 'results': [child]}]
    original = deepcopy(events)
    text = '\n\n'.join(format_process_notification(event) for event in events)
    assert events == original
    assert text.count(child['summary']) == 1
    assert all(value in text for value in ('original-batch', 'TASK 3/3', 'Check evidence', 'status=completed'))
    assert all(value not in text for value in ('schema_valid', 'confirmation_receipts',
        'task_records', 'Saved model cause claim', 'Earlier model causal guess', 'not_published'))


def test_nonbatch_completion_also_keeps_claims_and_runtime_separate():
    event = {'type': 'async_delegation', 'delegation_id': 'single', 'status': 'error',
             'error': 'Transport failed', 'summary': 'Model explanation'}
    text = format_process_notification(event)
    assert 'single' in text and 'status=error' in text and 'Transport failed' in text
    assert text.count('Model explanation') == 1 and 'Partial output:' in text
    assert event['summary'] == 'Model explanation'
