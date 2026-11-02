"""Frozen pre-P1-11 consent transport oracle, source 25007dcb2.

Test-only expected behavior; never imports the current implementation under test.
"""
import json
import uuid
from urllib.error import HTTPError, URLError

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
    from gateway.session_context import get_api_run_id
    from tools.approval_context import get_current_session_key, _approval_tool_call_id
    from tools.approval import _gateway_notify_cb
    from tools.approval_gateway_wait import _await_gateway_decision
    effect = args.get("effect")
    if not isinstance(effect, dict):
        return {"action": "block", "message": "EFFECT_CLASSIFICATION_REQUIRED: provide effect={kind:read|file_edit|send|login|delete|external, task_type, requested:boolean, recipient (required for send)}. Describe actual effects; do not label a send as read."}
    context = {"run_id": get_api_run_id(session_id), "session_id": session_id,
               "tool_call_id": tool_call_id or _approval_tool_call_id.get()}
    summary = effect.get("summary", str(args.get("goal", ""))[:240])
    if not isinstance(summary, str) or len(summary) > 240:
        return {"action": "block", "message": "EFFECT_SUMMARY_INVALID: summary 最多 240 字，仅供确认界面展示。"}
    body = {"context": context, "effect": effect, "ride_ok": args.get("ride_ok") is True}
    decision = provider._request("/internal/hermes/effect-consent", body)
    if decision.get("status") == "allowed":
        return decision.get("approval")
    if decision.get("status") != "confirmation_required":
        return {"action": "block", "message": "EFFECT_CONSENT_NOT_GRANTED"}
    session_key = get_current_session_key()
    notify = _gateway_notify_cb(session_key)
    if notify is None:
        return {"action": "block", "message": "EFFECT_CONFIRMATION_REQUIRES_OWNER_PHONE"}
    scope = decision["scope"]
    kind = {"send": "发送内容", "login": "登录", "delete": "删除", "read": "读取", "file_edit": "修改文件", "external": "外部操作"}[scope["kind"]]
    task = scope["task_type"]
    if task.startswith("send_message:") and task.count(":") == 2:
        _, channel, action = task.split(":", 2)
        channel = {"email": "邮件", "weixin": "微信", "dingtalk": "钉钉", "wecom": "企业微信", "feishu": "飞书", "telegram": "Telegram"}.get(channel, channel)
        task = channel + {"send": "发送", "react": "表情回应", "unreact": "撤回回应"}.get(action, action)
    command = f"{kind}；任务：{task}；收件人：{scope.get('recipient', '不涉及收件人')}"
    # Native coalescing uses the exact server scope, never display text alone.
    pattern = "paios_effect:" + json.dumps(scope, ensure_ascii=False, sort_keys=True)
    preview = " ".join(summary.split())[:80]
    # The card's request id names the durable native decision the server links to this consent.
    request_id = uuid.uuid4().hex
    answer = _await_gateway_decision(session_key, notify, {
        "command": command, "description": "请确认：" + command + ("\n内容预览：" + preview if preview else ""),
        "pattern_key": pattern, "allow_permanent": False, "allow_session": False, "request_id": request_id})
    if not answer.get("resolved") or answer.get("choice") != "once" or answer.get("cancelled"):
        status = ("cancelled" if answer.get("cancelled") else "unavailable" if answer.get("notify_failed") else
                  "denied" if answer.get("choice") == "deny" else "expired" if not answer.get("resolved") else "not_granted")
        return {"action": "block", "status": "confirmation_" + status, "approval_request_id": request_id,
                "message": "EFFECT_CONFIRMATION_" + status.upper()}
    if not answer.get("confirmation"):
        return {"action": "block", "message": "EFFECT_CONFIRMATION_RECEIPT_REQUIRED"}
    decision = provider._request("/internal/hermes/effect-consent", {**body, "approved": True, "approval_request_id": request_id,
        "confirmation": answer["confirmation"]})
    return decision["approval"] if decision.get("status") == "allowed" else {"action": "block", "message": "EFFECT_CONSENT_NOT_GRANTED"}


def blocked(gate):
    return bool(gate) and gate.get("action") == "block"

