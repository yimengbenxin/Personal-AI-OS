# AI_NATIVE_SPEC
# role: adapter
# cap_group: meeting-assistant
# responsibility: Register meeting tools and forward validated calls through PlatformPort.
# invariants: Discovery may omit target_id. Unconfirmed writes remain unknown until checked.
# forbidden: Never grant consent, select a device or execute edits locally.
# entry_usage: capability.hosts.python loads register(host) for the meeting_assistant server.
"""Small shared-host package; platform owns consent, identity, storage and Mac routing."""
import json
from functools import partial
from urllib.error import HTTPError

from jsonschema import ValidationError

from capability.sdk.python.yimi_receipt import failed, unknown, unknown_fact

from .contract import SCHEMAS, validate_call
from .platform import Platform
from .port import PlatformPort, UnwiredPlatform

_READ_DECK_HTTP_ERRORS = {
    'MEETING_SESSION_NOT_FOUND': 404,
    'MEETING_SESSION_ENDED': 409,
    'MEETING_CONNECTION_REQUIRED': 409,
    'MEETING_OWNER_INTENT_REQUIRED': 409,
}
DESCRIPTIONS = {
    'read_deck': '主人明确要求会议改稿时，可省略 target_id 让平台发现并确认本地 Keynote；已绑定时只读准确文档、当前页及文字，不切页、不投屏。',
    'locate_region': '用同一会话的话语、眼镜帧与当前页定位指向；不分析人脸、表情或情绪。',
    'plan_text': '整理已有文字的封闭计划和逐条预览；不修改主人文件。',
    'apply_text': '执行平台确认的本地 Keynote 文字计划；首次等待确认，结果未知先查状态。',
    'edit_status': '只读核对原操作的保存和回读凭据；不重复修改。',
}


def normalize_call(name, args):
    """Native op:<key> aliases normalize to the gateway's existing check_for key."""
    prepared = dict(args)
    op = prepared.get('operation_id')
    if (name == 'edit_status' and isinstance(op, str) and op.startswith('op:')
            and prepared.get('idempotency_key', op[3:]) == op[3:]):
        prepared['idempotency_key'] = op[3:]  # Hermes shallow-merges modify.args: consume alias here.
    return prepared


def prepare_call(name, args):
    prepared = normalize_call(name, args)
    return Platform().prepare(name, prepared) if name == 'apply_text' and Platform.configured() else {'args': prepared}


def register(host, port: PlatformPort | None = None):
    platform = port if port is not None else Platform() if Platform.configured() else UnwiredPlatform()

    def invoke(name, **arguments):
        arguments.pop('owner_requested', None)  # Scope and execution are never tool arguments.
        arguments = normalize_call(name, arguments)
        if name == 'edit_status' and 'operation_id' in arguments and 'idempotency_key' in arguments:
            key = arguments['idempotency_key']
            if not isinstance(key, str) or arguments['operation_id'] != 'op:' + key:
                return failed(status={'reason_code': 'MEETING_INPUT_INVALID'})
            arguments.pop('operation_id')
        try:
            validate_call(name, arguments)
        except ValidationError:
            return failed(status={'reason_code': 'MEETING_INPUT_INVALID'})
        reason = 'MEETING_TRANSPORT_UNKNOWN'
        try:
            return platform.invoke(name, arguments)
        except HTTPError as error:
            if name == 'read_deck':
                try:
                    code = json.loads(error.read(4096)).get('error_code')
                except (ValueError, AttributeError, OSError):
                    code = None
                if isinstance(code, str) and _READ_DECK_HTTP_ERRORS.get(code) == error.code:
                    return failed(status={'reason_code': code})
        except (OSError, json.JSONDecodeError):
            pass
        except Exception:
            if name not in {'apply_text', 'edit_status'}:
                raise
            reason = 'MEETING_EXECUTION_UNCONFIRMED'
        about = arguments.get('target_id', 'presentation-discovery')
        return unknown(status={'reason_code': reason},
                       unknowns=[unknown_fact(about, 'Platform result unavailable.')],
                       next={'retry': 'after_check', 'check_with': 'edit_status'})

    for name, schema in SCHEMAS.items():
        host.add(name, partial(invoke, name), schema, DESCRIPTIONS[name])
