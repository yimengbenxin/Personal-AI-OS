"""Owner identity and native confirmation for a single immutable release candidate."""
import json
import re
from datetime import datetime, timezone


def decision_receipt(saved, reused):
    """Project the saved owner decision and this call's return lifecycle."""
    return {'confirmed_by': saved['principal_id'], 'surface': None, 'confirmation_id': None,
            'confirmed_at': datetime.fromtimestamp(saved['decided_at'], timezone.utc).isoformat(), **saved,
            'confirmation_evidence': saved.get('confirmation_evidence', {
                'actor_type': 'authenticated_owner_principal', 'physical_actor': 'unknown', 'card_rendering': 'unknown'}),
            'decision_status': 'resolved', 'decision': 'approved' if saved['approved'] else 'denied',
            'decision_source': saved.get('decision_source', 'release_decision_record'), 'reused': reused,
            'lifecycle': 'saved_decision_replay' if reused else 'waited_for_owner_decision'}


def publish_decision(provider, saved):
    """The saved decision acknowledges authorization, never publication or release success."""
    from capability.sdk.python.yimi_receipt import receipt, value
    from .receipt_source import publish_receipt
    at = saved.get('confirmed_at')
    values = []
    if at:
        for key in ('request_id', 'base', 'commit', 'confirmed_by', 'confirmation_id', 'confirmed_at',
                    'decision', 'decision_source', 'choice'):
            if saved.get(key) is not None:
                values.append(value(key, saved[key], 'none', 'observed', 'release:saved-owner-decision', at))
        if saved.get('surface') is not None:
            values.append(value('confirmation_surface', json.dumps(saved['surface'], sort_keys=True),
                                'none', 'observed', 'release:saved-owner-decision', at))
    resolved = 'approved' in saved
    body = receipt('succeeded' if saved.get('approved') is True else 'cancelled' if resolved else 'waiting',
                   values=values, status={'reason_code': 'owner_approved' if saved.get('approved') is True else
                                          'owner_denied' if resolved else 'awaiting_owner'},
                   content=[{'key': 'release_request', 'text': 'Release request ' + saved['request_id'], 'provenance': 'observed'},
                            {'key': 'authorization_scope', 'text': 'Owner decision for this immutable release candidate; release execution is separate.',
                             'provenance': 'observed'}],
                   next={'waiting_on': 'none' if resolved else 'owner'})
    publish_receipt(provider, 'release:decision', body)
    return saved


def release_decide(spool, request_id, provider, session_id):
    """A native owner prompt is the only producer of baseline-change decisions."""
    from .call_context import tool_context
    from tools.approval_context import get_current_session_key
    from tools.approval import _gateway_notify_cb
    from tools.approval_gateway_wait import _await_gateway_decision
    from utils import atomic_json_write
    if spool is None or not re.fullmatch(r'[0-9a-f]{12}', request_id):
        raise ValueError('Release confirmation requires the owner session and request id')
    from .release_status import read_status
    status = read_status(spool, request_id)
    context = tool_context(provider)['context']
    owner = provider._request('/internal/hermes/schedule-context', {'context': context})
    if owner.get('allow_owner_mutation') is not True or owner['principal_id'] != status['origin']['principal_id']:
        raise ValueError('RELEASE_OWNER_MISMATCH')
    if status.get('state') != 'awaiting_owner':
        raise ValueError('Release is not awaiting owner confirmation')
    binding = {'request_id': request_id, 'base': status['base'], 'commit': status['commit']}
    path = spool / 'decisions' / (request_id + '.json')
    if path.exists():
        saved = json.loads(path.read_text())
        if all(saved[key] == value for key, value in binding.items()):
            return publish_decision(provider, decision_receipt(saved, True))
        path.rename(path.with_name(request_id + '-' + saved['commit'] + '.json'))
    session_key = get_current_session_key()
    notify = _gateway_notify_cb(session_key)
    if notify is None:
        return publish_decision(provider, {'request_id': request_id, 'state': 'awaiting_owner'})
    answer = _await_gateway_decision(session_key, notify, {
        'command': '确认产品修复 ' + request_id,
        'description': '这次修复涉及主人基线。是否同意此候选通过原测试、预发和空闲发布流程？\n' +
                       '\n'.join(status['protected_paths']),
        'pattern_key': 'paios_release:' + json.dumps(binding, sort_keys=True),
        'allow_permanent': False, 'allow_session': False})
    if not answer.get('resolved') or answer.get('choice') not in {'once', 'deny'} or answer.get('cancelled'):
        return publish_decision(provider, {'request_id': request_id, 'state': 'awaiting_owner'})
    confirmation = answer.get('confirmation')
    if not confirmation:
        raise ValueError('RELEASE_CONFIRMATION_RECEIPT_REQUIRED')
    if confirmation['confirmed_by'] != owner['principal_id']:
        raise ValueError('RELEASE_OWNER_MISMATCH')
    decision = decision_receipt({**binding, **confirmation, 'approved': answer['choice'] == 'once',
                'choice': answer['choice'], 'reason': answer.get('reason'),
                'decision_source': 'native_owner_confirmation',
                'decided_at': datetime.fromisoformat(confirmation['confirmed_at'].replace('Z', '+00:00')).timestamp(),
                'principal_id': confirmation['confirmed_by']}, False)
    atomic_json_write(path, decision)
    return publish_decision(provider, decision)
