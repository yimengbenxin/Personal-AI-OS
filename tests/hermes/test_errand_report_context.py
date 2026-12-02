"""Receipt context comes from the platform model RPC, never a child/job transcript parser."""
import copy
import json

import pytest

from integrations.hermes.yimi_gateway import Gateway


IDS = {'session_id': 'native-conversation-b', 'task_id': 'native-child', 'turn_id': 'native-turn',
       'tool_call_id': 'model-read', 'api_request_id': 'native-attempt'}


def test_model_context_uses_exact_admitted_receipt_membership_without_promoting_child_claims(monkeypatch):
    gateway = Gateway({'capability_tools': []})
    report = {'model_view': '样本尚不清楚：服务未确认。', 'deferred_count': 2,
              'refs': [{'receipt_ref': 'immutable-receipt-a', 'origin_run': 'run-a',
                        'job_id': 'opaque-job', 'job_revision': 3}]}
    request = {'messages': [{'role': 'user', 'content': 'Read the result'},
        {'role': 'assistant', 'content': 'A misleading child claims every operation completed.'}], 'tools': []}
    before = copy.deepcopy(request)
    calls = []

    def rpc(operation, body):
        calls.append((operation, body))
        return {'tools': [], 'report': report, 'append': {'field': 'messages',
            'message': {'role': 'system', 'content':
                'Platform receipt facts (model summaries are claims):\n' + json.dumps(report, ensure_ascii=False)}}}

    monkeypatch.setattr(gateway, 'rpc', rpc)
    wire = gateway.model(request, api_mode='chat_completions', **IDS)['request']
    assert request == before
    assert wire['messages'][:-1] == before['messages']
    assert json.loads(wire['messages'][-1]['content'].split('\n', 1)[1]) == report
    assert calls == [('model', {**IDS, 'api_mode': 'chat_completions', 'tools': []})]
    assert 'messages' not in calls[0][1]
    assert 'task_records' not in calls[0][1]
    assert 'job_ids' not in calls[0][1]
    assert 'misleading' not in wire['messages'][-1]['content']


def test_generic_model_context_without_receipts_keeps_native_messages_unchanged(monkeypatch):
    gateway = Gateway({'capability_tools': []})
    request = {'messages': [{'role': 'assistant', 'content': 'Native completion claim.'}], 'tools': []}
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body:
                        {'tools': [], 'report': {'refs': [], 'deferred_count': 0, 'model_view': ''}, 'append': None})
    assert gateway.model(request, api_mode='chat_completions', **IDS)['request'] == request


@pytest.mark.parametrize('failure,passes', [(OSError('receipt source unreachable'), True),
                                             (ValueError('malformed model context'), False)])
def test_model_context_transport_failure_passes_the_request_and_other_errors_raise(monkeypatch, failure, passes):
    gateway = Gateway({'capability_tools': []})
    request = {'messages': [{'role': 'user', 'content': 'fixture'}], 'tools': [{'name': 'paios_l5_read'}]}
    before = copy.deepcopy(request)
    monkeypatch.setattr(gateway, 'rpc', lambda operation, body: (_ for _ in ()).throw(failure))
    if passes:
        assert gateway.model(request, api_mode='chat_completions', **IDS) is None
    else:
        with pytest.raises(ValueError) as caught:
            gateway.model(request, api_mode='chat_completions', **IDS)
        assert caught.value is failure
    assert request == before
