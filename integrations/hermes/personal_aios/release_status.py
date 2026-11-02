"""Project source request results into the existing production release receipts."""
import json


def project_result(receipt, result):
    """A closed source request wins; an accepted package keeps production's later progress."""
    if not result:
        return receipt
    closed = result.get('finished_at') and not result.get('ready_for_production')
    pending = receipt and receipt.get('state') in ('queued', 'awaiting_owner', 'approved', 'stale_base', 'rebuilding')
    completed_pending = pending and result.get('finished_at')
    approval_required = receipt and receipt.get('state') == 'queued' and result.get('state') == 'awaiting_owner'
    if closed or not receipt or completed_pending or approval_required:
        return {**(receipt or {}), **result}
    return receipt


def read_status(spool, request_id, publish=None):
    """Read the same published result even when an older per-ID receipt remains on disk."""
    folder = spool / 'status'
    path = folder / (request_id + '.json')
    receipt = json.loads(path.read_text()) if path.exists() else None
    runtime = folder / 'runtime.json'
    inventory = json.loads(runtime.read_text()).get('builder_requests') if runtime.exists() else None
    result = next((row for row in inventory or [] if row['request_id'] == request_id), None)
    status = project_result(receipt, result)
    if publish is not None:
        publish('release:status', status_receipt(status, request_id))
    return status


def status_receipt(status, request_id):
    """Publish recorded request state; a queued rollback never acknowledges a rollback effect."""
    from capability.sdk.python.yimi_receipt import receipt, effect, unknown_fact
    if status is None:
        return receipt('unknown', unknowns=[unknown_fact('release_status', 'No published source receipt exists for this request.')])
    if request_id == 'runtime':
        body = receipt('succeeded', unknowns=[unknown_fact('rollback_effect', 'Runtime publication alone does not acknowledge a selected rollback.')])
        for pointer in ('current', 'previous'):
            if status.get(pointer) is None:
                body['unknowns'].append(unknown_fact(pointer + '_version', 'No published version observation.'))
            else:
                body['content'].append({'key': pointer + '_version', 'text': json.dumps(status[pointer], sort_keys=True), 'provenance': 'observed'})
        return body
    state = status.get('state')
    if state is None:
        return receipt('unknown', unknowns=[unknown_fact('release_status', 'Source did not publish a request state.')])
    source_states = {'awaiting_owner':'waiting', 'refused':'cancelled', 'failed':'failed',
        'stale_base':'failed', 'transfer_failed':'failed', 'switch_failed':'failed',
        'revert_failed':'failed', 'queued':'accepted', 'approved':'accepted', 'rebuilding':'running',
        'verifying':'running', 'waiting_idle':'waiting', 'automatic_switch_disabled':'waiting',
        'done':'succeeded', 'switched':'succeeded', 'reverted':'succeeded'}
    observed = source_states.get(state, 'unknown')
    body = receipt(observed,
                   content=[{'key': 'release_request', 'text': 'Request ' + request_id + ': ' + state, 'provenance': 'observed'}],
                   next={'waiting_on': 'owner' if state == 'awaiting_owner' else 'time' if state == 'waiting_idle'
                         else 'external' if observed in ('accepted','running','waiting') else 'none'})
    if observed == 'unknown':
        body['unknowns'].append(unknown_fact('release_state', 'Source published an unrecognized state: ' + state))
    for key in ('base', 'commit', 'reason', 'from', 'to', 'undone'):
        if status.get(key) is not None:
            body['content'].append({'key': key, 'text': str(status[key]), 'provenance': 'observed'})
    if request_id.startswith('rollback-'):
        if state == 'done':
            body['effects'].append(effect('self_change', str(status.get('to', request_id)), 'rollback', 'service_ack',
                                          'Production rollback source recorded done.', str(status.get('undone', request_id))))
        else:
            body['unknowns'].append(unknown_fact('rollback_effect', 'Request state does not acknowledge completed rollback.'))
    return body
