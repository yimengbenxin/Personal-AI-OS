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


def check_effect(provider, tool_name, args, session_id, tool_call_id):
    """A block directive, or the server's approval record (None when no confirmation applies) for an allowed effect."""
    try:
        return _check_effect(provider, args, session_id, tool_call_id)
    except HTTPError as error:
        return http_error_block(error)
    except (URLError, TimeoutError, ConnectionError) as error:
        return {"action": "block", "message": "EFFECT_CONSENT_UNAVAILABLE: " + type(error).__name__}
    except Exception as error:
        # Execution middleware continues dispatch after escaped errors. Fail closed.
        return {"action": "block", "message": "EFFECT_CONSENT_FAILED: " + type(error).__name__}


def _check_effect(provider, args, session_id, tool_call_id):
    from .call_context import tool_context
    effect = args.get("effect")
    if not isinstance(effect, dict):
        return {"action": "block", "message": "EFFECT_CLASSIFICATION_REQUIRED: provide effect={kind:read|file_edit|send|login|delete|external, task_type, requested:boolean, recipient (required for send)}. Describe actual effects; do not label a send as read."}
    context = tool_context(provider)["context"]
    summary = effect.get("summary", str(args.get("goal", ""))[:240])
    if not isinstance(summary, str) or len(summary) > 240:
        return {"action": "block", "message": "EFFECT_SUMMARY_INVALID: summary 最多 240 字，仅供确认界面展示。"}
    body = {"context": context, "effect": effect, "ride_ok": args.get("ride_ok") is True}
    if args.get("action") == "revoke":
        body["action"] = "revoke"
    decision = provider._request("/internal/hermes/effect-consent", body)
    if decision.get("status") == "revoked":
        return ({"revoked": True, "recipient": decision["recipient"], "task_type": decision["task_type"]}
                if args.get("action") == "revoke" else {"action": "block", "message": "授权已撤销"})
    if decision.get("status") == "send_kind_required":
        return {"action": "block", "message": "请按实际发送内容使用 message.text 或 message.file 重新检查"}
    if decision.get("status") == "send_via_capability":
        return {"action": "block", "message": "请直接调用发送能力包，首次发送时平台会确认。"}
    if decision.get("status") == "allowed":
        return decision.get("approval")
    status = decision["status"]
    return {"action": "block", "status": status, "confirmation_id": decision["confirmation_id"],
            "message": {"confirmation_required": "待主人确认", "rejected": "主人已拒绝", "expired": "确认已过期"}[status]}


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
    packaged=callable(getattr(provider,'capability_enabled',None)) and provider.capability_enabled('messaging') is True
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
        gate = check_effect(provider, "paios_effect_check", args, kwargs.get("session_id", ""), kwargs.get("tool_call_id", ""))
        return json.dumps({"allowed": False, "reason": gate["message"],
                          **{key: gate[key] for key in ("status", "confirmation_id") if key in gate}} if blocked(gate) else
                          gate if args.get("action") == "revoke" else
                          {"allowed": True, **({"approval": gate} if gate else {})}, ensure_ascii=False)

    schema = {"name": "paios_effect_check", "description": "根据提供的 effect 查询建议性判定；effect 由调用方提供，此工具不是执行门禁。发送请直接调用能力包，由平台按收件人确认。主人本人要求取消发送授权时用 action=revoke，recipient 填主人所说的频道和联系人，例如 wechat:张三；task_type 按原话中的类别填写，未指明类别填 message.text。服务器核实来源、联系人和类别。",
              "parameters": {"type": "object", "additionalProperties": False, "required": ["effect"], "properties": {"action": {"type":"string","enum":["check","revoke"]}, "effect": {
                  "type": "object", "additionalProperties": False, "required": ["kind", "task_type", "requested"], "properties": {
                      "kind": {"type": "string", "enum": ["read", "file_edit", "send", "login", "delete", "external"]},
                      "recipient": {"type": "string", "minLength": 1, "maxLength": 200, "description": "发送必填。检查用已核实的平台稳定账号地址；撤销用频道和主人原话中的联系人，由平台解析。"},
                      "task_type": {"type": "string", "minLength": 1, "maxLength": 100, "description": "发送按实际类别填写 message.text、message.file、message.reaction 或 message.reaction_remove。"}, "requested": {"type": "boolean"},
                      "summary": {"type": "string", "maxLength": 240, "description": "仅确认展示的短预览，不含密钥，不属于授权键。"}}}}}}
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
        raise ValueError('recipient')
    platform, reference = target.split(':', 1)
    platform, reference = platform.strip().lower(), reference.strip()
    if platform == 'dingtalk' and args.get('action', 'send') == 'send':
        raise ValueError('static_webhook_recipient')
    _, _, explicit_address = _parse_target_ref(platform, reference)
    if not explicit_address or platform == 'wecom':
        entries = load_directory().get('platforms', {}).get(platform, [])
        if not any(entry.get('id') == reference for entry in entries):
            raise ValueError('recipient')
    platform, recipient, thread, error = _resolve_tool_target(target)
    if error or not recipient or recipient.startswith(('user_name:', 'http:', 'https:')):
        raise ValueError('recipient')
    if platform == 'email' and not _EMAIL_TARGET_RE.fullmatch(recipient):
        raise ValueError('recipient')
    effect = {'kind': 'send', 'recipient': f'{platform}:{recipient}',
              'task_type': f"send_message:{platform}:{args.get('action', 'send')}",
              'requested': requested is True,
              'summary': str(args.get('message') or args.get('emoji') or '撤回回应')[:240]}
    address = recipient.removeprefix('user:') if platform == 'slack' else recipient
    return {**args, 'target': f'{platform}:{address}' + (f':{thread}' if thread else '')}, effect
