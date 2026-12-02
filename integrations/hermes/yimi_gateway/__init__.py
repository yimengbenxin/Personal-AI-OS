"""Documented Hermes hooks; platform admission owns policy and receipt facts."""
import json
import logging
from time import monotonic_ns
from threading import Lock
from pathlib import Path
from functools import partial
from hashlib import sha256
from uuid import uuid4
from urllib.error import HTTPError
from jsonschema import Draft202012Validator
from integrations.hermes.yimi_call_context import _call, _ids, current_call

_pool_snapshot_lock = Lock()


class Gateway:
    def __init__(self, config):
        self.config = config
        self._catalog = None
        self._attempts, self._attempt_lock = {}, Lock()
        contracts = Path(__file__).resolve().parents[3] / 'capability/contracts'
        self.hooks = json.loads((contracts / 'hermes-hook-input.v1.schema.json').read_text())
        decisions = json.loads((contracts / 'gateway-api.v1.json').read_text())
        self.safe_call = Draft202012Validator(decisions['components']['schemas']['UnavailableSafeCall'])

    def lifecycle(self, hook, **fields):
        try:
            allowed = self.hooks['properties']['payload']['properties']
            payload = {key: value for key, value in fields.items() if key in allowed}
            if hook in ('pre_api_request', 'post_api_request', 'api_request_error'):
                key = tuple(fields.get(name) for name in ('session_id', 'task_id', 'turn_id', 'api_request_id'))
                with self._attempt_lock:
                    if hook == 'pre_api_request':
                        attempt = self._attempts[key] = uuid4().hex
                    else:
                        attempt = self._attempts.pop(key, None)
                if hook == 'api_request_error' or attempt is None:
                    return
                payload['request_attempt_id'] = attempt
            if hook == 'on_session_end':
                turn = tuple(fields.get(name) for name in ('session_id', 'task_id', 'turn_id'))
                with self._attempt_lock:
                    self._attempts = {key: value for key, value in self._attempts.items() if key[:3] != turn}
            history = [row for row in fields.get('conversation_history', [])
                       if isinstance(row, dict) and row.get('role') == 'user']
            for key, value in (
                ('input_sha256', fields.get('user_message')),
                ('history_user_sha256', history[-1].get('content') if history else None),
            ):
                if isinstance(value, str):
                    payload[key] = sha256(value.encode()).hexdigest()
            if hook == 'pre_api_request':
                texts = []
                for row in fields.get('request_messages', []):
                    if not isinstance(row, dict) or row.get('role') != 'user':
                        continue
                    content = row.get('content')
                    if isinstance(content, str):
                        texts.append(content)
                    elif isinstance(content, list):
                        texts.extend(block['text'] for block in content
                                     if isinstance(block, dict)
                                     and block.get('type') in ('text', 'input_text')
                                     and isinstance(block.get('text'), str))
                payload['request_user_texts'] = texts
            self.rpc('lifecycle', {'hook': hook, 'payload': payload})
        except Exception:
            pass  # A lost observer never supplies execution authority.

    def rpc(self, operation, body=None):
        from integrations.hermes.personal_aios import internal_loopback, internal_request
        base = self.config["internal_base_url"]
        if not internal_loopback(base):
            raise ValueError("internal_loopback_configuration_required")
        profile = self.config.get('profile') or 'default'
        path = "/internal/hermes/gateway/" + profile + "/" + operation
        return internal_request(base, self.config["internal_key_file"], path, body, {}, 1 if operation in ('decide', 'observe') and self.safe_call.is_valid(body) else None, None)

    def catalog(self, tool_name):
        # Runtime-published shared tools may be absent from a cached catalog.
        if self._catalog is None or (
            tool_name.startswith('mcp__yimi_shared__') and tool_name not in self._catalog['tools']
        ):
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
            body = self.envelope(tool_name, args, fields)
            action = args.get('action')
            if tool_name == 'delegate_task' and (not isinstance(action, str) or not action.strip() or action.strip().lower() == 'spawn'):
                from tools.delegate_tool import _get_max_async_children
                from tools.async_delegation import list_async_delegations, _ACTIVE_STATES
                with _pool_snapshot_lock:
                    active = sorted({row.get('slot_key') or row['delegation_id'] for row in list_async_delegations()
                                     if row['status'] in _ACTIVE_STATES})
                    body['delegate_pool'] = {'capacity': _get_max_async_children(), 'active': active,
                                             'observed_at_ns': str(monotonic_ns())}
            decision = self.rpc("decide", body)
            if decision['action'] == 'queue':
                return {'action': 'block', 'message': json.dumps({'status': 'queued', **decision}, ensure_ascii=False)}
            return None if decision['action'] == 'allow' else decision
        except Exception as error:
            if isinstance(error, HTTPError):
                from integrations.hermes.personal_aios import http_error_result
                detail = http_error_result(error)
                logging.getLogger(__name__).warning('GATEWAY_DECIDE_FAILED HTTPError %s %s', detail['http_status'], detail['error_code'])
            else:
                logging.getLogger(__name__).warning('GATEWAY_DECIDE_FAILED %s', type(error).__name__)
            message = "能力判定服务暂时不可用，本次未执行。"
            if tool_name == 'delegate_task':
                message = json.dumps({'status': 'blocked', 'reason_code': 'gateway_unavailable', 'message': message}, ensure_ascii=False)
            return None if self.safe_call.is_valid({'tool_name': tool_name, 'args': args}) else {"action": "block", "message": message}

    def model(self, request, **fields):
        try:
            body = {key: fields.get(key, '') for key in _ids}
            body.update(api_mode=fields.get('api_mode'), tools=request.get('tools', []))
            context = self.rpc('model', body)
        except OSError:
            return None  # Each tool call is still judged in pre.
        wire = {**request, 'tools': context['tools']}
        if context['append']:
            carrier = context['append']['field']
            wire[carrier] = [*request.get(carrier, []), context['append']['message']]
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
        checkout = 'external_checkout' in str(fields.get('result'))
        try:
            if (self.safe_call.is_valid({'tool_name': tool_name, 'args': args}) or tool_name not in self.catalog(tool_name)["tools"]) and not checkout:
                return None
            return self.rpc("receipt", self.envelope(
                tool_name, args, fields, result=True))["model_view"]
        except Exception:
            if (checkout or tool_name in (self.config.get('capability_tools') or [])
                    or tool_name.startswith('mcp__yimi_shared__')):
                return "执行结果暂时无法确认。"

    def post(self, tool_name, args, **fields):
        try:
            if tool_name == 'delegate_task':
                self.rpc("observe", self.envelope(tool_name, {key: args[key] for key in ('action', 'subagent_id') if key in args},
                    {**fields, 'error_message': None, 'middleware_trace': []}, result=True, post=True))
            elif tool_name in self.catalog(tool_name)["tools"]:
                self.rpc("receipt", self.envelope(tool_name, args, fields, result=True))
                self.rpc("observe", self.envelope(tool_name, args, fields, result=True, post=True))
        except Exception:
            pass  # Observation failure cannot undo execution or change an admitted receipt.
        finally:
            frame = _call.get()
            if (not fields.get('tool_call_id') and frame and '_parent' in frame
                    and frame['task_id'] == fields.get('task_id')):
                frame['_active'] = False


def register(ctx):
    gateway = Gateway({key: ctx.get_config(key) for key in ('internal_base_url', 'internal_key_file', 'capability_tools', 'profile')})
    ctx.register_hook("pre_tool_call", gateway.pre)
    ctx.register_hook("transform_tool_result", gateway.transform)
    ctx.register_hook("post_tool_call", gateway.post)
    ctx.register_middleware('llm_request', gateway.model)
    ctx.register_middleware('tool_request', gateway.request)
    ctx.register_middleware('tool_execution', gateway.execution)
    for hook in gateway.hooks['properties']['hook']['enum']:
        ctx.register_hook(hook, partial(gateway.lifecycle, hook))
    ctx.register_hook('api_request_error', partial(gateway.lifecycle, 'api_request_error'))
