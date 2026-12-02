"""Explicit background launch; passive reads and sends never launch the application."""
import json

from capability.sdk.python.yimi_receipt import effect, receipt, unknown_fact


BUNDLE = 'com.tencent.xinWeChat'
NOT_OPEN = 'WECHAT_APPLICATION_NOT_OPEN'


def not_open(raw):
    if not raw:
        return False
    reason = raw.get('not_executed')
    if reason in {NOT_OPEN, 'WeChat is not running', 'message("WeChat is not running")'}:
        return True
    if raw.get('returncode') == 1:
        try:
            error = json.loads(raw['output'])
        except (KeyError, TypeError, ValueError):
            return False
        return isinstance(error, dict) and error.get('error') == 'message("WeChat is not running")'
    return False


def closed():
    return receipt('failed', status={'reason_code': NOT_OPEN},
        content=[{'key': 'application', 'text': '微信尚未打开；先调用 wechat_open，再重试原操作。',
                  'provenance': 'observed'}],
        next={'retry': 'allowed', 'check_with': 'wechat_open'})


def execute(args):
    from integrations.hermes.personal_aios.owner_mac import environment
    with environment(args['context'], args.get('device_id', ''), read_only=False) as env:
        return env.execute('/usr/bin/open -g -b ' + BUNDLE, timeout=30, bounded_capture=True)


def register(host, connected, fields, transport=execute):
    def open_application(context, device_id='', idempotency_key=''):
        raw = connected({'context': context, 'device_id': device_id}, transport)
        if raw.get('not_executed'):
            return receipt('failed', status={'reason_code': raw['not_executed']})
        if raw.get('hermes_timed_out') or raw['returncode'] == 255:
            return receipt('unknown', status={'reason_code': 'WECHAT_OPEN_OUTCOME_UNKNOWN'},
                effects=[effect('workspace', BUNDLE, 'open', 'unknown', 'No launch acknowledgement was received.')],
                unknowns=[unknown_fact('application', 'The launch request ended without an acknowledgement.')],
                next={'retry': 'allowed', 'check_with': 'wechat_read_recent'})
        if raw['returncode']:
            return receipt('failed', status={'reason_code': 'WECHAT_OPEN_FAILED'})
        return receipt('succeeded', effects=[effect('workspace', BUNDLE, 'open', 'service_ack',
            'macOS accepted the background launch request; login and readable chat are not established.')],
            next={'retry': 'forbidden', 'check_with': 'wechat_read_recent'})
    host.add('wechat_open', open_application,
        {'type': 'object', 'required': ['context'], 'additionalProperties': False,
         'properties': {'device_id': {'type': 'string'}, **fields}},
        '独立请求在后台打开微信；不激活、不置前、不移动鼠标。成功只说明 macOS 接受启动请求，不证明登录或聊天可读。')
