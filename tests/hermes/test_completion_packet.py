"""Native completion notifications keep runtime attribution without product projection."""
from types import SimpleNamespace

import pytest

from gateway.platforms.api_run_delegation import RunDelegation


def resume_entries(entries, monkeypatch):
    # Synthetic events have no durable row; durable claim/ACK behavior is covered separately.
    monkeypatch.setattr("tools.async_delegation.claim_event_delivery", lambda *args: "")
    bridge = RunDelegation(SimpleNamespace(_interrupt_requested=False), lambda _: None)
    bridge.results.put({'type': 'async_delegation', 'delegation_id': 'batch', 'goals': ['Check evidence'] * len(entries), 'results': entries})
    packets = []
    bridge.resume({'messages': []}, lambda text, history: packets.append(text) or {'messages': history})
    return packets[0]


def test_successful_completion_keeps_summary_once_without_promoting_source_failure(monkeypatch):
    source = {'execution': {'success': True}, 'delivery': {'status': 'unknown'}}
    text = resume_entries([{'task_index': 0, 'status': 'completed', 'outcome': 'succeeded',
        'exit_reason': 'completed', 'summary': 'New file verification and confirmation facts.', 'source_failure': source}], monkeypatch)
    assert text.count('New file verification and confirmation facts.') == 1
    assert 'status=completed' in text and 'TASK 1/1' in text and 'batch' in text
    assert 'source_failure' not in text and 'execution' not in text and 'delivery' not in text


@pytest.mark.parametrize('entry', [
    {'status': 'error', 'error': 'Provider unavailable'},
    {'status': 'completed', 'outcome': 'failed', 'outcome_reason': 'No verified result', 'exit_reason': 'completed'},
    {'status': 'completed', 'outcome': 'partial', 'outcome_reason': 'Navigation blocked; purifier changed', 'exit_reason': 'completed'},
    {'status': 'completed', 'exit_reason': 'max_iterations', 'truncated': True},
])
def test_native_failure_and_partial_business_outcome_keep_context_without_repeating_summary(entry, monkeypatch):
    text = resume_entries([{**entry, 'task_index': 0, 'summary': 'Exact child evidence'}], monkeypatch)
    assert text.count('Exact child evidence') == 1
    assert f"status={entry['status']}" in text
    if entry.get('error'):
        assert entry['error'] in text and 'Partial output:' in text
    if entry.get('truncated'):
        assert 'TRUNCATED' in text and 'may be incomplete' in text
    # A model-authored business outcome never overrides the native terminal status.
    assert 'outcome_reason' not in text and 'failure_context' not in text


def test_job_bound_report_is_not_duplicated_in_local_assistant_history(monkeypatch):
    report = {'job_id': 'job-a', 'reply_text': 'Exact original generated report.',
              'delivery_status': 'unknown'}
    history = [{'role': 'assistant', 'content': report['reply_text'], '_row_id': 5},
               {'role': 'assistant', 'content': 'I will collect the final result.', '_row_id': 6}]
    monkeypatch.setattr('tools.async_delegation.claim_event_delivery', lambda *args: '')
    bridge = RunDelegation(SimpleNamespace(_interrupt_requested=False), lambda _: None)
    bridge.results.put({'type': 'async_delegation', 'delegation_id': 'job-a',
                        'status': 'completed', 'summary': 'Current child claim'})
    calls = []
    bridge.resume({'messages': history}, lambda text, continuation:
                  calls.append((text, continuation)) or {'messages': continuation})
    assert len(calls) == 1 and calls[0][1] is history
    assert all(row['content'] not in calls[0][0] for row in history)
    assert calls[0][0].count('Current child claim') == 1
    assert report['delivery_status'] == 'unknown'


def test_local_reports_are_read_from_only_the_current_session(tmp_path, monkeypatch):
    monkeypatch.setattr("tools.async_delegation.claim_event_delivery", lambda *args: "")
    from hermes_state import SessionDB
    db = SessionDB(tmp_path / 'state.db')
    db.create_session('local', source='api_server');db.create_session('foreign', source='api_server')
    db.append_message('local', 'assistant', 'Local reply')
    db.append_message('foreign', 'assistant', 'Foreign reply')
    bridge = RunDelegation(SimpleNamespace(session_id='local', _session_db=db, _interrupt_requested=False), lambda _: None)
    bridge.results.put({'type': 'async_delegation', 'delegation_id': 'local-completion', 'goal': 'Read local history', 'status': 'completed'})
    packets, histories = [], []
    try:
        bridge.resume({'messages': []}, lambda text, history:
                      (packets.append(text), histories.append(history), {'messages': history})[-1])
    finally:
        db.close()
    assert 'Local reply' not in packets[0] and 'Foreign reply' not in packets[0]
    assert 'local-completion' in packets[0]
    assert [row['content'] for row in histories[0] if row['role'] == 'assistant'] == ['Local reply']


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
    text = RunDelegation.completion_input(events)
    assert events == original
    assert text.count(child['summary']) == 1
    assert all(value in text for value in ('original-batch', 'TASK 3/3', 'Check evidence', 'status=completed'))
    assert all(value not in text for value in ('schema_valid', 'confirmation_receipts',
        'task_records', 'Saved model cause claim', 'Earlier model causal guess', 'not_published'))


def test_nonbatch_completion_also_keeps_claims_and_runtime_separate():
    event = {'type': 'async_delegation', 'delegation_id': 'single', 'status': 'error',
             'error': 'Transport failed', 'summary': 'Model explanation'}
    text = RunDelegation.completion_input([event])
    assert 'single' in text and 'status=error' in text and 'Transport failed' in text
    assert text.count('Model explanation') == 1 and 'Partial output:' in text
    assert event['summary'] == 'Model explanation'
