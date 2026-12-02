"""Native confirmation and process failures keep their source facts."""


def test_native_decision_preserves_the_authenticated_confirmation(monkeypatch):
    from tools import approval
    from tools.approval_gateway_wait import _await_gateway_decision

    actor = {'confirmation_id': 'card', 'confirmed_by': 'owner',
             'surface': {'device_id': 'phone', 'device_type': 'iphone'}}

    def notify(card):
        assert approval.resolve_gateway_approval('narration', 'once', request_id=card['request_id'],
                                                 confirmation=actor) == 1

    result = _await_gateway_decision('narration', notify, {'description': 'fixture'})
    assert result['resolved'] and result['choice'] == 'once'
    assert {key: result['confirmation'][key] for key in actor} == actor
    assert result['confirmation']['confirmed_at'].endswith('Z')


def test_native_failure_narration_preserves_attribution_without_promoting_delivery_claims():
    from tools.process_registry_notifications import format_process_notification
    event = {'type': 'async_delegation', 'delegation_id': 'source-unit', 'status': 'failed',
             'error': 'Transport ended', 'summary': 'Model says execution failed',
             'execution': {'success': True}, 'delivery': {'status': 'body_sent_without_ack'}}
    text = format_process_notification(event)
    assert 'source-unit' in text and 'status=failed' in text and 'Transport ended' in text
    assert text.count('Model says execution failed') == 1 and 'Partial output:' in text
    facts, claims = text.split('Partial output:\n', 1)
    assert claims == event['summary']
    assert 'Status: failed' in facts
    assert 'The subagent did not complete successfully (status=failed).' in facts
    assert 'body_sent_without_ack' not in text
    assert '"success": true' not in text and "'success': True" not in text
    assert event['status'] == 'failed' and event['delivery'] == {'status': 'body_sent_without_ack'}
    assert event['execution']['success'] is True
