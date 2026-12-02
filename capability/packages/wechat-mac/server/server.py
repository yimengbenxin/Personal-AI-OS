import json
import shlex
from functools import partial
from datetime import datetime, timezone
from pathlib import Path

from capability.sdk.python.yimi_receipt import receipt, effect, unknown_fact, value
from capability.packages.messaging.server.delivery import Delivery
from capability.packages.messaging.server.receipt import mapped, uncertain
from . import application, copies

POLICIES = json.loads((Path(__file__).parents[1] / 'plugin.json').read_text())['extensions']['ai.yimi.capability']['tools']
SENDS = {name: policy['send_consent']['kind'] for name, policy in POLICIES.items() if policy['effect'] == 'send'}
CONTENT_FIELDS = {'message.text': 'text', 'message.file': 'path'}
CACHE_KEY = Path(__file__).parents[4] / 'integrations/hermes/personal_aios/errands/wechat/references/cache-key.txt'
# Platform-injected call fields shared by every tool schema.
CALL_FIELDS = {'context': {'type': 'object'}, 'idempotency_key': {'type': 'string'}, 'owner_requested': {'type': 'boolean'}}


def send_operation(name, args):
    if 'command' in args:
        raise ValueError('WECHAT_EXECUTABLE_ARGUMENT_FORBIDDEN')
    field = CONTENT_FIELDS[SENDS[name]]
    if set(args) - {'recipient', 'context', 'device_id', 'idempotency_key', 'owner_requested', 'preparation_id', field}:
        raise ValueError('WECHAT_SEND_CONTENT_INVALID')
    value = args.get(field)
    if not isinstance(value, str) or not value or (field == 'path' and (not value.startswith('/') or '\0' in value)):
        raise ValueError('WECHAT_SEND_CONTENT_INVALID')
    return {'target': args['recipient'], 'operation': SENDS[name], 'content': {field: value},
            'context': args['context'], 'device_id': args.get('device_id', '')}


def prepare_call(name, args):
    if name in SENDS:
        clean = {key: value for key, value in args.items() if key not in {'effect', 'task_type'}}
        operation = send_operation(name, clean)
        from integrations.hermes.personal_aios.send_recipients import prepare_wechat_send
        prepared = prepare_wechat_send(clean)
        if SENDS[name] == 'message.file':
            prepared['resource'] = {'preparation_id': clean['preparation_id'], 'path': clean['path'],
                                    'device_id': clean.get('device_id', '')}
        content = next(iter(operation['content'].values()))
        prepared['consent']['summary'] = content.encode('utf-16-le')[:480].decode('utf-16-le', 'ignore')
        prepared['consent']['confirmation_content'] = content
        return prepared
    return {'args': args}


def finalize_call(name, args, resource, result):
    return copies.finalize(name, args, resource, result, lambda request: connected(request, execute))


def execute(args):
    release = args.get('release_file') is True
    read_only = args.get('read_recent') is True
    from integrations.hermes.personal_aios.owner_mac import environment, resolve
    binding = resolve(args['context'], args.get('device_id', ''), read_only=read_only)
    cache = Path(binding['home']) / 'Library/Application Support/PersonalAIOS/wechat' / CACHE_KEY.read_text().strip()
    command = shlex.quote(str(cache / ('ax-read' if read_only else 'ax-send')))
    if not read_only:
        if release:
            payload = {field: args[field] for field in ('file_identity', 'preparation_id', 'path', 'settled_in', 'named_rows_before') if field in args}
            command += ' --release-file'
        else:
            payload = {'target': args['target'], 'operation': args['operation'], 'content': args['content']}
        command = "printf '%s' " + shlex.quote(json.dumps(payload, ensure_ascii=False)) + ' | ' + command
    with environment(args['context'], binding.get('device_id', args.get('device_id', '')), read_only=read_only) as env:
        result = env.execute(command, timeout=120, bounded_capture=True)
    if not read_only and result.get('returncode') == 0:
        return json.loads(result['output'])
    return result


def connected(args, transport):
    from integrations.hermes.personal_aios.owner_mac import OwnerMacUnbound
    from tools.environments.base import EnvironmentConnectionError
    try:
        return transport(args)
    except OwnerMacUnbound as refusal:
        return {'not_executed': refusal.code}
    except EnvironmentConnectionError:
        return {'not_executed': 'OWNER_MAC_UNREACHABLE'}


def native_receipt(raw, args):
    if application.not_open(raw):
        return application.closed()
    result = mapped(raw, {**args, 'check_with': 'wechat_read_recent'}, acknowledgement=False)
    if raw.get('not_executed') == 'WECHAT_CONTACT_AMBIGUOUS':
        result['next'] = {'retry': 'allowed', 'waiting_on': 'owner'}
    if 'observed_title' in raw:  # The title check refused before any input: the chat that was open.
        result['content'].append({'key': 'open_chat_title', 'text': raw['observed_title'], 'provenance': 'observed'})
    now = datetime.now(timezone.utc).isoformat()
    for key, kind in (('input_posted', bool), ('named_rows_before', int)):  # The floor shape omits the row count.
        if isinstance(raw.get(key), kind):
            result['values'].append(value(key, raw[key], kind.__name__, 'observed', 'native:ax-send', now))
    if args['operation'] == 'message.file' and raw.get('detail'):
        result['content'].append({'key': 'file_boundary', 'text': raw['detail'], 'provenance': 'observed'})
    return result


def register(host, transport=execute, directory=None, open_transport=application.execute):
    from hermes_constants import get_hermes_home
    delivery = Delivery(Path(directory or get_hermes_home() / 'capability/wechat-mac') / 'calls.sqlite',
                        lambda args: connected(args, transport), native_receipt)

    def send(name, recipient, context, idempotency_key='', device_id='', file_identity=None,
             preparation_id='', **content):
        try:
            operation = send_operation(name, dict(recipient=recipient, context=context, device_id=device_id,
                                                  **content))
        except ValueError as refusal:
            return receipt('failed', status={'reason_code': str(refusal)})
        if file_identity is not None:
            operation['content']['file_identity'] = file_identity
        elif name == 'wechat_send_file':
            operation['content']['preparation_id'] = preparation_id
        result = delivery.invoke(idempotency_key=idempotency_key, **operation)
        if name == 'wechat_send_file' and preparation_id:
            result['content'].append({'key': 'preparation_confirmation_id', 'text': preparation_id, 'provenance': 'observed'})
        if result['status']['state'] == 'unknown' and result['next']['retry'] == 'after_check':
            result['next']['check_with'] = 'wechat_read_recent'
            result['effects'] = [effect('send', recipient, 'send', 'unknown', '', idempotency_key)]
        return result

    for name, kind in SENDS.items():
        field = CONTENT_FIELDS[kind]
        properties = {field: {'type': 'string', 'minLength': 1}, 'recipient': {'type': 'string'},
                      'device_id': {'type': 'string'}, **CALL_FIELDS}
        if kind == 'message.file':
            properties['preparation_id'] = {'type': 'string'}
        host.add(name, partial(send, name), {'type': 'object', 'required': [field, 'recipient', 'context'],
                                         'additionalProperties': False, 'properties': properties},
                 '提交结构化微信文字或文件；首次向该人发送需确认。')

    copies.register(host, lambda request: connected(request, transport), CALL_FIELDS, delivery.status)
    application.register(host, connected, CALL_FIELDS, open_transport)
    read_unknown = partial(uncertain, next={'retry': 'after_check', 'check_with': 'wechat_read_recent'})

    def read(context, recipient='', device_id='', check_for=''):
        # A named chat is opened and its title verified by the send transaction's first two steps; otherwise passive.
        request = {'target': recipient, 'operation': 'chat.read', 'content': {}} if recipient else {'read_recent': True}
        result = connected({**request, 'context': context, 'device_id': device_id}, transport)
        if application.not_open(result):
            return application.closed()
        if result.get('not_executed'):
            return receipt('failed', status={'reason_code': result['not_executed']}, unknowns=[unknown_fact(
                'visible_chat', 'The named chat was not opened and verified, so nothing was read.')] if recipient else (),
                content=[{'key': 'open_chat_title', 'text': result['observed_title'], 'provenance': 'observed'}]
                if 'observed_title' in result else ())
        if 'returncode' not in result:  # ax-send's parsed answer
            observed = result
        elif result.get('hermes_timed_out') or result['returncode'] == 255:
            return read_unknown('visible_chat', 'WECHAT_READ_TIMEOUT' if result.get('hermes_timed_out') else 'TRANSPORT_DISCONNECTED',
                'The read ended before the Mac returned an observation.')
        elif result['returncode'] in (126, 127):
            return receipt('failed', status={'reason_code': 'WECHAT_PRIMITIVE_MISSING'}, unknowns=[unknown_fact(
                'primitive', 'This source version of the cached WeChat primitives is not installed on the Mac.')])
        elif result['returncode']:
            try:
                error = json.loads(result['output']).get('error')
            except (TypeError, ValueError, AttributeError):
                error = None
            content = [{'key': 'primitive_error', 'text': error, 'provenance': 'observed'}] if isinstance(error, str) else []
            return receipt('failed', status={'reason_code': 'WECHAT_READ_FAILED'}, content=content)
        else:
            try:
                observed = json.loads(result['output'])
            except (TypeError, json.JSONDecodeError):
                return read_unknown('visible_chat', 'WECHAT_READ_INVALID', 'The read did not return valid observation JSON.')
        if (not isinstance(observed, dict) or observed.get('ok') is not True or
                observed.get('content_exposed') is not True or not isinstance(observed.get('windows'), list) or
                not any(isinstance(window, dict) and window.get('content_exposed') is True
                        for window in observed['windows'])):
            return read_unknown('visible_chat', 'WECHAT_CONTENT_UNAVAILABLE', 'No readable chat observation was exposed.')
        content = [{'key': 'visible_chat', 'text': json.dumps(observed, ensure_ascii=False), 'provenance': 'observed'}]
        if recipient:
            content.append({'key': 'verified_chat_title', 'text': observed['chat_title'], 'provenance': 'observed'})
        return receipt('succeeded', content=content)
    host.add('wechat_read_recent', read, {'type': 'object', 'required': ['context'], 'additionalProperties': False,
        'properties': {'recipient': {'type': 'string'}, 'context': {'type': 'object'}, 'device_id': {'type': 'string'},
                       'check_for': {'type': 'string'}, 'owner_requested': {'type': 'boolean'}}},
        '给 recipient：按名字打开该聊天，核对标题完全一致后读最近可见消息，标题不符则失败。'
        '不给 recipient：只读当前微信窗口（微信可在后台，不激活、不点击）。')
