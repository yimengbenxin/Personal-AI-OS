"""The approved copy's lifecycle: the preparing owner's finalizer and the two release tools."""
from capability.sdk.python.yimi_receipt import receipt, effect, unknown_fact


def posted(result, observed):
    return any(row.get('key') == 'input_posted' and row.get('value') is observed for row in result.get('values', []))


def finalize(name, args, resource, result, release_on_mac):
    state = result['status']['state']
    if name != 'wechat_send_file':
        return {'retained': True}
    if state == 'cancelled':  # Denied, expired or abandoned: copies are only made at execution.
        return {'released': 'not_materialized'}
    if state != 'failed' and not posted(result, False):
        return {'retained': True}
    released = release_on_mac({'release_file': True, 'context': args['context'], **resource})
    if released.get('released') is not True:  # The copy stays held for the owner's release; the receipt still goes out.
        return {'retained': True,
                'release_refused': released.get('not_executed') or 'WECHAT_ATTACHMENT_RELEASE_UNCONFIRMED'}
    return released


def release(confirmation_ids, originals, context, settled, release_on_mac, outcome_of=None):
    if not originals or [call['confirmation_id'] for call in originals] != confirmation_ids:
        return receipt('failed', status={'reason_code': 'WECHAT_ATTACHMENT_ORIGINAL_REQUIRED'})
    evidence = ('WeChat showed this file settled in the approved chat; only the approved copy was released, '
                'which is not delivery evidence.' if settled else
                'Released the prepared copy; source and delivery status are unchanged.')
    effects = []
    for call in originals:  # Stop at the first copy not released; the rest stay held for a retry.
        original, held = call['args'], call['confirmation_id']
        resource = ({'file_identity': original['file_identity']} if 'file_identity' in original else
                    {'preparation_id': original['preparation_id'], 'path': original['path']})
        request = {'release_file': True, 'context': context, 'device_id': original.get('device_id', ''), **resource}
        if settled:  # The Mac itself must see one new sent row beyond the count observed before the paste.
            rows = [row['value'] for row in outcome_of(original['idempotency_key'])['values'] if row['key'] == 'named_rows_before']
            if not rows:  # The floor shape or a lost native result cannot prove the copy is settled.
                return receipt('failed', status={'reason_code': 'WECHAT_ATTACHMENT_SETTLE_UNVERIFIABLE'})
            name = original['chat_identity']['display_name'] if 'chat_identity' in original else original['recipient']
            request.update(settled_in=name, named_rows_before=rows[0])
        result = release_on_mac(request)
        if result.get('not_executed'):
            return receipt('partial' if effects else 'failed', effects=effects,
                           status={'reason_code': result['not_executed']}, unknowns=[unknown_fact(held, 'Not released.')])
        if result.get('released') is not True:
            return receipt('unknown', status={'reason_code': 'WECHAT_ATTACHMENT_RELEASE_UNCONFIRMED'}, effects=effects,
                           unknowns=[unknown_fact(held, 'Release was not acknowledged; retain the original identity.')],
                           next={'retry': 'allowed'})
        effects.append(effect('workspace' if settled else 'delete', held, 'release_snapshot', 'verified', evidence, held))
    return receipt('succeeded', effects=effects)


def register(host, release_on_mac, call_fields, outcome_of):
    def release_attachment(confirmation_ids, outcome, context, idempotency_key='', original_calls=None,
                           owner_requested=False):
        return release(confirmation_ids, original_calls, context, False, release_on_mac)
    host.add('wechat_release_attachment', release_attachment, {
        'type': 'object', 'required': ['confirmation_ids', 'outcome', 'context'], 'additionalProperties': False,
        'properties': {'confirmation_ids': {'type': 'array', 'minItems': 1, 'maxItems': 8, 'uniqueItems': True,
                                            'items': {'type': 'string', 'minLength': 1}},
                       'outcome': {'enum': ['read_complete', 'discarded']}, **call_fields}},
        '微信已读完或主人明确要求丢弃时释放这些副本；不改变原发送结果，不删除源文件。')

    def release_settled_attachment(confirmation_id, outcome, context, idempotency_key='', original_call=None,
                                   owner_requested=False):
        return release([confirmation_id], [original_call] if original_call else None, context, True, release_on_mac,
                       outcome_of)
    host.add('wechat_release_settled_attachment', release_settled_attachment, {
        'type': 'object', 'required': ['confirmation_id', 'outcome', 'context'], 'additionalProperties': False,
        'properties': {'confirmation_id': {'type': 'string', 'minLength': 1},
                       'outcome': {'enum': ['settled_in_chat']}, **call_fields}},
        'after-check 看到原聊天里本次文件已发出且不在上传中后调用；Mac 自己复核后释放批准副本，无需主人卡。这不是送达证据。')
