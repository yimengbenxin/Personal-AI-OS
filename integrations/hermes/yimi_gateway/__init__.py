"""Documented Hermes hooks; platform admission owns policy and receipt facts."""
import json
from pathlib import Path
from functools import partial
from uuid import uuid4
from jsonschema import Draft202012Validator
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from integrations.hermes.yimi_call_context import _call, _ids, current_call


def _unknown():
    body = {"receipt": 1, "status": {"state": "unknown", "reason_code": "gateway_unavailable"},
            "effects": [], "values": [], "content": [],
            "unknowns": [{"about": "执行结果", "why": "回执服务暂时不可用"}],
            "next": {"retry": "after_check", "waiting_on": "none"}}
    return "结果尚未核实，需要先核查，再决定是否重试。\n" + json.dumps(body, ensure_ascii=False)


class Gateway:
    def __init__(self, config):
        self.config = config
        self.tools = set(config.get("capability_tools") or [])
        self._catalog = None
        contracts = Path(__file__).resolve().parents[3] / 'capability/contracts'
        self.receipts = Draft202012Validator(json.loads((contracts / 'receipt.v1.schema.json').read_text()))
        self.hooks = json.loads((contracts / 'hermes-hook-input.v1.schema.json').read_text())

    def package_receipt(self, result):
        pending = [result]
        while pending:
            item = pending.pop()
            if isinstance(item, str):
                try:
                    pending.append(json.loads(item))
                except ValueError:
                    pass
            elif isinstance(item, dict):
                if self.receipts.is_valid(item):
                    return item
                if 'structuredContent' in item:
                    pending.append(item['structuredContent'])
                    continue
                if 'result' in item:
                    pending.append(item['result'])
                blocks = item.get('content')
                if isinstance(blocks, list):
                    pending.extend(block.get('text') for block in blocks
                                   if isinstance(block, dict) and block.get('type') == 'text')
        return None

    def lifecycle(self, hook, **fields):
        allowed = self.hooks['properties']['payload']['properties']
        try:
            payload = {key: value for key, value in fields.items() if key in allowed}
            if 'conversation_history' in payload:
                payload['conversation_history'] = [{key: row.get(key) for key in ('role', 'content')}
                    for row in payload['conversation_history'] if isinstance(row, dict)]
            self.rpc('lifecycle', {'hook': hook, 'payload': payload})
        except Exception:
            pass  # A lost observer never supplies execution authority.

    def rpc(self, operation, body=None):
        base = self.config["internal_base_url"]
        address = urlsplit(base)
        if address.scheme != "http" or address.hostname not in {"127.0.0.1", "::1", "localhost"} or address.username:
            raise ValueError("internal_loopback_configuration_required")
        profile = self.config.get('profile') or 'default'
        request = Request(base.rstrip("/") + "/internal/hermes/gateway/" + profile + "/" + operation,
            data=None if body is None else json.dumps(body).encode(), headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + Path(self.config["internal_key_file"]).read_text().strip()})
        with urlopen(request) as response:
            return json.loads(response.read() or 'null')

    def catalog(self, tool_name):
        # Packages published at run time appear as shared tools; only those can be missing from a fetched catalog.
        if self._catalog is None or tool_name.startswith('mcp__yimi_shared__') and tool_name not in self._catalog['tools']:
            self._catalog = self.rpc('catalog')
        return self._catalog

    @staticmethod
    def envelope(tool_name, args, fields, *, result=False, post=False):
        body = current_call(fields, completed=result and not post)
        body.update(tool_name=tool_name, args=args)
        if result:
            body.update({key: fields.get(key) for key in ("result", "error_type", "error_message")})
            body.update(duration_ms=fields.get("duration_ms", 0), status=fields.get("status", ""))
        if not result or post:
            body["middleware_trace"] = fields.get("middleware_trace", [])
        return body

    def pre(self, tool_name, args, **fields):
        try:
            decision = self.rpc("decide", self.envelope(tool_name, args, fields))
            if decision["action"] == "allow":
                return None
            if decision["action"] == "block" and decision.get("message"):
                return decision
            if decision["action"] == "modify" and isinstance(decision.get("args"), dict):
                return decision
            if decision["action"] == "approve" and decision.get("message") and decision.get("rule_key"):
                return decision  # Native approval gate; the platform shows the owner's card and answers it.
            raise ValueError("invalid_gateway_decision")
        except Exception:
            return {"action": "block", "message": "能力判定服务暂时不可用，本次未执行。"}

    def model(self, request, **fields):
        body = {key: fields.get(key, '') for key in _ids}
        body['api_mode'] = fields.get('api_mode')
        body['tools'] = request.get('tools', [])
        try:
            context = self.rpc('model', body)
        except OSError:
            return None  # Transport failure: the original request goes through; each tool call is still judged in pre.
        wire = {**request, 'tools': context['tools']}
        report = context['report']
        if report['model_view'] or report['deferred_count']:
            text = 'Platform receipt facts (model summaries are claims):\n' + json.dumps(report, ensure_ascii=False)
            carrier = 'input' if fields.get('api_mode') == 'codex_responses' else 'messages'
            role = 'user' if fields.get('api_mode') == 'anthropic_messages' else 'system'
            wire[carrier] = [*request.get(carrier, []), {'role': role, 'content': text}]
        return {'request': wire}

    def request(self, args, **fields):
        parent = current_call() if _call.get() else None
        if parent and fields.get('task_id') == parent['task_id'] and not any(
                fields.get(key) for key in _ids if key != 'task_id'):
            _call.set({**parent, 'tool_call_id': uuid4().hex, '_parent': parent, '_active': True})
        return {'args': args}

    def execution(self, args, next_call, **fields):
        token = _call.set(current_call(fields))
        try:
            return next_call(args)
        finally:
            _call.reset(token)

    def transform(self, tool_name, args, **fields):
        if self.package_receipt(fields.get('result')) is not None:
            return None
        try:
            if tool_name not in self.catalog(tool_name)["tools"]:
                return None
            view = self.rpc("receipt", self.envelope(tool_name, args, fields, result=True))["model_view"]
            if not isinstance(view, str) or not view.strip():
                raise ValueError("invalid_gateway_receipt_view")
            return view
        except Exception:
            return _unknown() if tool_name in self.tools or tool_name.startswith('mcp__yimi_shared__') else None

    def post(self, tool_name, args, **fields):
        try:
            if tool_name in self.catalog(tool_name)["tools"]:
                self.rpc("receipt", self.envelope(tool_name, args, fields, result=True))
                self.rpc("observe", self.envelope(tool_name, args, fields, result=True, post=True))
        except Exception:
            pass  # Observation failure cannot undo execution or change an admitted receipt.
        finally:
            frame = _call.get()
            if not fields.get('tool_call_id') and frame and '_parent' in frame and frame['task_id'] == fields.get('task_id'):
                frame['_active'] = False

def register(ctx):
    keys = ('internal_base_url', 'internal_key_file', 'capability_tools', 'profile')
    gateway = Gateway({key: ctx.get_config(key) for key in keys})
    ctx.register_hook("pre_tool_call", gateway.pre)
    ctx.register_hook("transform_tool_result", gateway.transform)
    ctx.register_hook("post_tool_call", gateway.post)
    ctx.register_middleware('llm_request', gateway.model)
    ctx.register_middleware('tool_request', gateway.request)
    ctx.register_middleware('tool_execution', gateway.execution)
    for hook in gateway.hooks['properties']['hook']['enum']:
        ctx.register_hook(hook, partial(gateway.lifecycle, hook))
