import json
import shlex
from datetime import datetime, timezone
from pathlib import Path

from capability.sdk.python.yimi_receipt import receipt, effect, unknown_fact, value
from capability.packages.messaging.server.delivery import Delivery
from capability.packages.messaging.server.receipt import mapped
from . import copies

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
        from integrations.hermes.personal_aios.send_recipients import prepare_wechat_send
        clean = {key: value for key, value in args.items() if key not in {'effect', 'task_type'}}
        operation = send_operation(name, clean)  # Reject forged identity metadata before any lookup/read.
        prepared = prepare_wechat_send(clean, observation=lambda: contact_search(clean))
        if SENDS[name] == 'message.file':
            inspected = connected({**clean, 'inspect_file': True}, execute)
            if 'file_identity' not in inspected:  # A read-only inspection failure is certain non-delivery.
                if not inspected.get('not_executed'):
                    missing = inspected.get('returncode') in (126, 127)
                    inspected = {'not_executed': 'WECHAT_PRIMITIVE_MISSING' if missing else 'WECHAT_ATTACHMENT_INSPECTION_FAILED'}
                return {**prepared, 'receipt': native_receipt(inspected, operation)}
            prepared['args'].update(file_identity=inspected['file_identity'], device_id=inspected['device_id'])
            prepared['resource'] = {'file_identity': inspected['file_identity'], 'device_id': inspected['device_id']}
        summary = next(iter(operation['content'].values())).encode('utf-16-le')[:480]
        prepared['consent']['summary'] = summary.decode('utf-16-le', 'ignore')
        return prepared
    return {'args': args}


def finalize_call(name, args, resource, result):
    return copies.finalize(name, args, resource, result, lambda request: connected(request, execute))


def contact_search(args):
    return connected({**args, 'read_recent': True}, execute)


def execute(args):
    inspect = args.get('inspect_file') is True
    release = args.get('release_file') is True
    read_only = args.get('read_recent') is True or inspect
    if not read_only and not release and not args.get('chat_identity'):
        return {'not_executed': 'WECHAT_CHAT_IDENTITY_UNVERIFIED'}
    if not read_only and not release and args['operation'] == 'message.file' and not args['content'].get('file_identity'):
        return {'not_executed': 'WECHAT_ATTACHMENT_IDENTITY_REQUIRED'}
    from integrations.hermes.personal_aios.owner_mac import environment, resolve
    binding = resolve(args['context'], args.get('device_id', ''), read_only=read_only)
    cache = Path(binding['home']) / 'Library/Application Support/PersonalAIOS/wechat' / CACHE_KEY.read_text().strip()
    command = shlex.quote(str(cache / ('ax-read' if read_only and not inspect else 'ax-send')))
    if not read_only or inspect:
        if release:
            payload = {field: args[field] for field in ('file_identity', 'settled_in', 'named_rows_before') if field in args}
        elif inspect:
            payload = {'path': args['path'], 'reserve_only': True, 'preparation_id': args.get('preparation_id', '')}
        else:
            payload = {'identity': args['chat_identity'], 'operation': args['operation'], 'content': args['content']}
        if inspect:
            command += ' --inspect-file'
        if release:
            command += ' --release-file'
        command = "printf '%s' " + shlex.quote(json.dumps(payload, ensure_ascii=False)) + ' | ' + command
    with environment(args['context'], binding.get('device_id', args.get('device_id', '')), read_only=read_only) as env:
        result = env.execute(command, timeout=120, bounded_capture=True)
    if (not read_only or inspect) and result.get('returncode') == 0:
        return {**json.loads(result['output']), **({'device_id': binding['device_id']} if inspect else {})}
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


def unconfirmed(code, about, why, **facts):
    return receipt('unknown', status={'reason_code': code}, unknowns=[unknown_fact(about, why)], **facts)


def native_receipt(raw, args):
    result = mapped(raw if raw.get('not_executed') else {}, args)  # Native completion is not a recipient ACK.
    now = datetime.now(timezone.utc).isoformat()
    for key, kind in (('input_posted', bool), ('named_rows_before', int)):  # The floor shape omits the row count.
        if isinstance(raw.get(key), kind):
            result['values'].append(value(key, raw[key], kind.__name__, 'observed', 'native:ax-send', now))
    if raw.get('detail'):
        result['content'].append({'key': 'file_boundary', 'text': raw['detail'], 'provenance': 'observed'})
    for holder in raw.get('occupied_preparation_ids', []):  # One owner card can release these together.
        result['values'].append(value('occupied_preparation_id', holder, 'confirmation', 'observed', 'native:ax-send', now))
    return result


def register(host, transport=execute, directory=None):
    from hermes_constants import get_hermes_home
    delivery = Delivery(Path(directory or get_hermes_home() / 'capability/wechat-mac') / 'calls.sqlite',
                        lambda args: connected(args, transport), native_receipt)

    def bind_send(name):
        def send(recipient, context, idempotency_key='', device_id='', chat_identity=None, file_identity=None,
                 preparation_id='', **content):
            try:
                operation = send_operation(name, dict(recipient=recipient, context=context, device_id=device_id,
                                                      **content))
            except ValueError as refusal:
                return receipt('failed', status={'reason_code': str(refusal)})
            if chat_identity is not None:
                operation['chat_identity'] = chat_identity
            if file_identity is not None:
                operation['content']['file_identity'] = file_identity
            result = delivery.invoke(idempotency_key=idempotency_key, **operation)
            if name == 'wechat_send_file' and copies.posted(result, True):
                checked = read(context, recipient=recipient, device_id=device_id, check_for=idempotency_key)
                result['content'].extend(checked['content'])
                result['unknowns'].extend(checked['unknowns'])
            if result['status']['state'] == 'unknown' and result['next']['retry'] == 'after_check':
                result['next']['check_with'] = 'wechat_read_recent'
                result['effects'] = [effect('send', recipient, 'send', 'unknown', '', idempotency_key)]
            return result
        return send

    for name, kind in SENDS.items():
        field = CONTENT_FIELDS[kind]
        properties = {field: {'type': 'string', 'minLength': 1}, 'recipient': {'type': 'string'},
                      'device_id': {'type': 'string'}, **CALL_FIELDS}
        if kind == 'message.file':
            properties['preparation_id'] = {'type': 'string'}
        host.add(name, bind_send(name), {'type': 'object', 'required': [field, 'recipient', 'context'],
                                         'additionalProperties': False, 'properties': properties},
                 '提交结构化微信文字或文件；首发确认，重名或唯一性未核实则每次单独确认。'
                 '发送事务两次核对批准的精确聊天标题。')

    copies.register(host, lambda request: connected(request, transport), CALL_FIELDS, delivery.status)

    def read(context, recipient='', device_id='', check_for=''):
        result = connected({'read_recent': True, 'target': recipient, 'context': context, 'device_id': device_id},
                           transport)
        if result.get('not_executed'):
            return receipt('failed', status={'reason_code': result['not_executed']})
        if result.get('hermes_timed_out') or result['returncode'] == 255:
            return unconfirmed('WECHAT_READ_TIMEOUT' if result.get('hermes_timed_out') else 'TRANSPORT_DISCONNECTED',
                'visible_chat', 'The read ended before the Mac returned an observation.',
                next={'retry': 'after_check', 'check_with': 'wechat_read_recent'})
        if result['returncode'] in (126, 127):
            return receipt('failed', status={'reason_code': 'WECHAT_PRIMITIVE_MISSING'}, unknowns=[unknown_fact(
                'primitive', 'This source version of the cached ax-read is not installed on the Mac.')])
        if result['returncode']:
            try:
                error = json.loads(result['output']).get('error')
            except (TypeError, ValueError, AttributeError):
                error = None
            content = [{'key': 'primitive_error', 'text': error, 'provenance': 'observed'}] if isinstance(error, str) else []
            return receipt('failed', status={'reason_code': 'WECHAT_READ_FAILED'}, content=content)
        try:
            observed = json.loads(result['output'])
        except (TypeError, json.JSONDecodeError):
            return unconfirmed('WECHAT_READ_INVALID', 'visible_chat', 'The AX read did not return valid observation JSON.')
        if (not isinstance(observed, dict) or observed.get('ok') is not True or
                observed.get('content_exposed') is not True or not isinstance(observed.get('windows'), list) or
                not any(isinstance(window, dict) and window.get('content_exposed') is True
                        for window in observed['windows'])):
            return unconfirmed('WECHAT_CONTENT_UNAVAILABLE', 'visible_chat', 'No readable chat observation was exposed.')
        content = [{'key': 'visible_chat', 'text': result['output'], 'provenance': 'observed'}]
        if recipient or check_for:
            return unconfirmed('WECHAT_CHAT_IDENTITY_UNVERIFIED', 'recipient',
                               'The current chat is not bound to a stable WeChat account; inspect the current contact '
                               'profile and chat evidence before deciding whether to retry.',
                               content=content, next={'retry': 'after_check', 'check_with': 'wechat_read_recent'})
        return receipt('succeeded', content=content)
    host.add('wechat_read_recent', read, {'type': 'object', 'required': ['context'], 'additionalProperties': False,
        'properties': {'recipient': {'type': 'string'}, 'context': {'type': 'object'}, 'device_id': {'type': 'string'},
                       'check_for': {'type': 'string'}, 'owner_requested': {'type': 'boolean'}}},
        '只读当前微信窗口（微信可在后台，不激活、不点击）；未指定 recipient 时仅返回可见观察。'
        'AX 不提供稳定账号绑定，指定目标或核对操作仍为 unknown。')
