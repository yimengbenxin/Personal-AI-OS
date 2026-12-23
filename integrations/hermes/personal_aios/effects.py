"""Tool-execution admission; TS owns durable first-consent scope."""
import json
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from http.client import IncompleteRead


def http_error_result(error):
    code = "internal_http_error"
    try:
        payload = json.loads(error.read(4096))
        if isinstance(payload, dict) and re.fullmatch(r"[A-Z0-9_]{1,100}", str(payload.get("error_code", ""))):
            code = payload["error_code"]
    except (ValueError, UnicodeDecodeError, OSError, IncompleteRead):
        pass
    return {"error_code": code, "http_status": error.code}


def http_error_block(error):
    result = http_error_result(error)
    return {"action": "block", **result, "message": result["error_code"]}


def revoke_effect(provider, args):
    """Revoke remembered send consent for one recipient and message kind; TS owns the durable record."""
    try:
        return _revoke_effect(provider, args)
    except HTTPError as error:
        return http_error_block(error)
    except (URLError, TimeoutError, ConnectionError) as error:
        return {"action": "block", "message": "EFFECT_CONSENT_UNAVAILABLE: " + type(error).__name__}
    except Exception as error:
        return {"action": "block", "message": "EFFECT_CONSENT_FAILED: " + type(error).__name__}


def _revoke_effect(provider, args):
    from .call_context import tool_context
    if args.get("action", "revoke") != "revoke":
        return {"action": "block", "message": "EFFECT_ACTION_INVALID"}
    recipient = args.get("recipient")
    task_type = args.get("task_type")
    if (not isinstance(recipient, str) or not recipient.strip() or len(recipient) > 200
            or not isinstance(task_type, str) or not task_type.strip() or len(task_type) > 100):
        return {"action": "block", "message": "EFFECT_CLASSIFICATION_REQUIRED: provide recipient and task_type to revoke send consent."}
    context = tool_context(provider)["context"]
    effect = {"kind": "send", "recipient": recipient, "task_type": task_type, "requested": True}
    decision = provider._request("/internal/hermes/effect-consent",
                                 {"context": context, "action": "revoke", "effect": effect})
    if decision.get("status") == "revoked":
        return {"revoked": True, "recipient": decision["recipient"], "task_type": decision["task_type"]}
    return {"action": "block", "message": "EFFECT_REVOCATION_FAILED"}


def blocked(gate):
    return bool(gate) and gate.get("action") == "block"


def register_execution_gate(ctx, gate):
    """Stop retired phone calls before the native executor."""
    def execute(tool_name, args, next_call, **kwargs):
        from tools.interrupt import is_interrupted
        try:
            directive = gate(tool_name, args, **kwargs)
        except (Exception, SystemExit) as error:
            # Native middleware skips a callback that raises before next_call. Never fail open.
            return json.dumps({"error": "EFFECT_GATE_FAILED: " + type(error).__name__})
        if blocked(directive):
            return json.dumps({"error": directive["message"],
                **{key: value for key, value in directive.items() if key not in {"action", "message"}}}, ensure_ascii=False)
        if is_interrupted():
            return json.dumps({"error": "EFFECT_EXECUTION_CANCELLED", "status": "cancelled"})
        return next_call(args)
    ctx.register_middleware("tool_execution", execute)


def register(ctx, provider):
    packaged = callable(getattr(provider, 'capability_enabled', None)) and provider.capability_enabled('messaging') is True
    if packaged:
        from .packaged_messaging import register as register_messaging
        register_messaging(ctx)
    else:
        schema = send_message_schema()
        schema["description"] = "旧直连发送已停用，请启用并使用 messaging 能力包。"
        def retired(args, **kwargs):
            return json.dumps({"error": "旧直连发送已停用，请使用 messaging 能力包。"}, ensure_ascii=False)
        if ctx.register_tool("send_message", "messaging", schema, retired, override=True) is None:
            raise RuntimeError("Retired sender was not registered")

    def explicit(args, **kwargs):
        result = revoke_effect(provider, args)
        return json.dumps({"allowed": False, "reason": result["message"]} if blocked(result) else result, ensure_ascii=False)

    schema = {
        "name": "paios_effect_check",
        "description": "主人本人要求取消发送授权时调用此工具（仅支持撤销）。recipient 填主人所说的频道和联系人，例如 wechat:张三；task_type 按原话中的类别填写，未指明类别填 message.text。服务器核实来源、联系人和类别。对外发送请直接调用能力包，由平台按收件人确认。",
        "parameters": {
            "type": "object",
            "additionalProperties": False,
            "required": ["recipient", "task_type"],
            "properties": {
                "action": {"type": "string", "enum": ["revoke"]},
                "recipient": {"type": "string", "minLength": 1, "maxLength": 200,
                              "description": "撤销用频道和主人原话中的联系人，由平台解析。"},
                "task_type": {"type": "string", "minLength": 1, "maxLength": 100,
                              "description": "按实际类别填写 message.text、message.file、message.reaction 或 message.reaction_remove。"},
            },
        },
    }
    if ctx.register_tool("paios_effect_check", "effects", schema, explicit) is None:
        raise RuntimeError("Explicit effect check was not registered")


# Phone package preparation uses the upstream target resolver.
_EMAIL_TARGET_RE = re.compile(r"^\s*[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\s*$")


def send_message_schema():
    return json.loads(Path(__file__).with_name("send-message.schema.json").read_text())


def prepare_message(args, requested=False):
    from tools.send_message_tool import _resolve_tool_target
    from tools.send_message_targets import _parse_target_ref
    from gateway.channel_directory import load_directory
    target = args.get('target', '')
    if not isinstance(target, str) or ':' not in target:
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    platform, reference = target.split(':', 1)
    platform, reference = platform.strip().lower(), reference.strip()
    if platform == 'dingtalk' and args.get('action', 'send') == 'send':
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    _, _, explicit_address = _parse_target_ref(platform, reference)
    if not explicit_address or platform == 'wecom':
        entries = load_directory().get('platforms', {}).get(platform, [])
        if not any(entry.get('id') == reference for entry in entries):
            raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    platform, recipient, thread, error = _resolve_tool_target(target)
    if error or not recipient or recipient.startswith(('user_name:', 'http:', 'https:')):
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    if platform == 'email' and not _EMAIL_TARGET_RE.fullmatch(recipient):
        raise ValueError('SEND_RECIPIENT_UNRESOLVED')
    effect = {'kind': 'send', 'recipient': f'{platform}:{recipient}',
              'task_type': f"send_message:{platform}:{args.get('action', 'send')}",
              'requested': requested is True,
              'summary': str(args.get('message') or args.get('emoji') or '撤回回应')[:240]}
    address = recipient.removeprefix('user:') if platform == 'slack' else recipient
    return {**args, 'target': f'{platform}:{address}' + (f':{thread}' if thread else '')}, effect
