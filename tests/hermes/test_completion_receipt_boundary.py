"""Native completions retain claims; platform receipt authority stays outside Hermes."""
from copy import deepcopy
from types import SimpleNamespace

from tools.process_registry_notifications import format_process_notification


def test_native_completion_keeps_unit_identity_runtime_failure_and_attributed_claim():
    events = [
        {'type': 'async_delegation', 'delegation_id': 'unit-a', 'group': 'verification',
         'goals': ['Check source', 'Send artifact'], 'results': [
             {'task_index': 1, 'status': 'completed', 'summary': 'Child claims artifact sent',
              'schema_valid': True, 'confirmation_receipts': [{'promoted': 'must-not-be-evidence'}]}]},
        {'type': 'async_delegation', 'delegation_id': 'unit-b', 'goals': ['Check source'],
         'results': [{'task_index': 0, 'status': 'failed', 'error': 'Provider unavailable',
                      'summary': 'Child claims all checks passed'}]},
    ]
    text = '\n\n'.join(format_process_notification(event) for event in events)
    assert all(value in text for value in ('unit-a', 'unit-b', 'TASK 2/2', 'status=failed',
        'Provider unavailable', 'Partial output:', 'Child claims all checks passed'))
    assert 'must-not-be-evidence' not in text
    assert 'confirmation_receipts' not in text and 'schema_valid' not in text
    assert events[0]['results'][0]['confirmation_receipts'] == [
        {'promoted': 'must-not-be-evidence'}]


def test_child_result_does_not_promote_transcript_records(tmp_path, monkeypatch):
    from tools.delegate_tool import _run_single_child

    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    rows = [{'role': 'assistant', 'tool_calls': [{'id': 'call-a', 'function': {
        'name': 'kanban_create', 'arguments': '{"title":"Model cause claim"}'}}]},
        {'role': 'tool', 'tool_call_id': 'call-a', 'tool_name': 'kanban_create',
         'content': '{"ok":true,"task_id":"task-a","status":"blocked"}'}]
    original = deepcopy(rows)

    class Child:
        session_id = 'child-transcript'
        model = 'fixture-model'
        _delegate_saved_tool_names = []

        def get_activity_summary(self):
            return {'api_call_count': 1, 'max_iterations': 5, 'current_tool': None}

        def run_conversation(self, **kwargs):
            return {'completed': True, 'final_response': 'Model cause claim',
                    'api_calls': 1, 'messages': rows}

        def close(self):
            pass

    entry = _run_single_child(0, 'Inspect fixture', Child(), SimpleNamespace(_current_task_id=None))
    assert entry['status'] == 'completed' and entry['summary'] == 'Model cause claim'
    assert entry['tool_trace'][0]['tool'] == 'kanban_create'
    assert all(field not in entry for field in
               ('authored_tool_records', 'confirmation_receipts', 'task_records'))
    assert rows == original
