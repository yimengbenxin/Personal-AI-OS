"""Project host failures into the existing TaskFailure notice contract and spool."""
from datetime import datetime, timezone
import json
from pathlib import Path

from watchdog_platform import atomic_json


def body(spec, kind, text, **event):
    origin, request_id = spec['origin'], spec['request_id']
    return {**{key: origin[key] for key in ('principal_id', 'device_id')},
            'id': kind + ':' + request_id, 'text': text,
            'captured_at': spec.get('captured_at') or datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z'),
            'system_event': {'type': kind.replace('-', '_'), 'request_id': request_id,
                             'origin_processed_event_id': origin['origin_processed_event_id'], **event}}


def failure(spec, stage, error):
    request_id = spec['request_id']
    title = spec.get('description') or spec.get('summary') or '产品修复 ' + request_id
    return body(spec, 'task-failure', '产品修复未完成，依米需要检查发布证据。', failure={
        'failure_source': 'workshop', 'job_id': request_id, 'title': title[:40], 'task': title[:4000],
        'terminal_reason': 'failed', 'answer': (stage + ': ' + error)[:4000],
        'evidence_ref': {'tool': 'skills_hub', 'action': 'release_status', 'request_id': request_id}})


def queue(directory, value):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True, mode=0o750)
    path = directory / (value['id'].replace(':', '-') + '.json')
    if not path.exists():
        atomic_json(path, value, mode=0o644)


def withdraw(directory, kind, scope, keep=None):
    """Remove the queued, undelivered notices of `kind` for `scope` (all but the one whose id is `keep`): a newer
    fact has replaced what they say. A delivered notice is already gone from the outbox."""
    for path in Path(directory).glob((kind + ':' + scope).replace(':', '-') + '*.json'):
        if keep is None or path.name != keep.replace(':', '-') + '.json':
            path.unlink(missing_ok=True)


def k_copy_reminder(host, value):
    """An operator's release reminder uses configured owner identity and native fixed-notice delivery."""
    from release_checks import HERMES_PYTHON
    if value['schema'] != 'paios.rq102.k-copy-reminder.v1' or value['scheduled_deletion'] is not None:
        raise ValueError('K_COPY_REMINDER_INVALID')
    owner = {key: host.config['owner'][key] for key in ('principal_id', 'device_id')}
    reference = [value[key] for key in ('release', 'attempt_id', 'manifest_sha256')]
    text = ('RQ-102 离线备份盘唯一保留副本已满30天。请主人决定是否继续保留。未安排任何删除。'
            + '\n位置：' + value['location'] + '\n清单：' + value['manifest_destination']
            + '\n清单摘要：' + value['manifest_sha256'])
    code = ('import json,sys\nsys.path[:0]=["/opt/paios/integrations/hermes","/opt/hermes","/opt/paios"]\n'
            'from personal_aios import PersonalAIOSProvider\n'
            'from personal_aios.cron import release_reminder\n'
            'print(json.dumps(release_reminder(%r,%r,%r,%r,PersonalAIOSProvider())))\n'
            % (owner, reference, value['fire_at'], text))
    run = host.runner(host.release('current'))
    result = run(['exec', '-T', 'hermes' + host.suffix, HERMES_PYTHON, '-c', code],
                 capture_output=True, text=True)
    return json.loads(result.stdout)
