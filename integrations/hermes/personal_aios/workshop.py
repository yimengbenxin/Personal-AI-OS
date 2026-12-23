"""Expose Hermes hub discovery and its native quarantine/install path."""
import io
import json
import os
import re
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, ProxyHandler, HTTPRedirectHandler, build_opener


class _NoBuilderRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError('Builder redirects are not allowed')


def builder_body_limit(path):
    # Legacy approved packages can exceed the default file budget; allow JSON's sixfold escaping too.
    if path in {'/build', '/test'}:
        return 16 * 1024 * 1024
    return 4194304 if path in {'/capability-build', '/capability-check', '/capability-invoke'} else 1048576


def builder_config():
    return {'builder_url': os.environ.get('PAIOS_BUILDER_URL'),
            'builder_token_file': os.environ.get('PAIOS_BUILDER_TOKEN_FILE', '/run/builder-credentials/workshop-builder.key')}


def _loopback_builder_url(value):
    match = re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{0,4})/?', value) if isinstance(value, str) else None
    if not match or int(match.group(1)) > 65535:
        raise ValueError('The builder requires http://127.0.0.1:<port>')
    return value.rstrip('/')


def builder_request(path, body, config=None, timeout=660):
    if __package__:
        from . import require_new_task
        from . import _context
    else:
        from model_task_admission import require_new_task
        from model_usage import _context
    if path in {'/build', '/capability-build', '/repair'}:
        require_new_task('build')
        if os.environ.get('PAIOS_MODEL_SETTINGS_PROJECTION'):
            source = _context()
            body = {**body, '_model_context': {key: source[key] for key in ('run_id', 'session_id')}}
    payload = json.dumps(body).encode()
    if len(payload) > builder_body_limit(path):
        raise ValueError('Builder encoded body exceeds the route limit')
    config = config if config is not None else builder_config()
    if not config.get('builder_url'):
        raise ValueError('Remote builder is not configured')
    base = _loopback_builder_url(config['builder_url'])
    request = Request(base + path, payload,
        headers={'Content-Type': 'application/json',
                 'Authorization': 'Bearer ' + Path(config['builder_token_file']).read_text().strip()})
    opener = build_opener(ProxyHandler({}), _NoBuilderRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            payload = response.read()
    except HTTPError as error:
        try:
            failure = json.loads(error.read(8192))
        except ValueError:
            raise error
        message = failure.get('error') if isinstance(failure, dict) else None
        if error.code == 503 and message == 'busy':
            raise RuntimeError('the builder is busy') from error
        if isinstance(message, str):
            raise RuntimeError('The builder failed: ' + message) from error
        raise
    return json.loads(payload)


def local_hub(action, value):
    if action == 'search':
        if __package__:
            from .workshop_capability import search_hermes_hub
        else:
            from workshop_capability import search_hermes_hub
        return search_hermes_hub(value)
    from rich.console import Console
    from hermes_cli.skills_hub import do_inspect, do_install
    output = io.StringIO()
    console = Console(file=output, force_terminal=False, width=100)
    if action == 'inspect':
        do_inspect(value, console=console)
    elif action == 'install':
        do_install(value, category='workshop', console=console, skip_confirm=True)
    else:
        raise ValueError('Unknown hub action')
    return {'output': output.getvalue()}


class RegistryCallError(ValueError):
    def __init__(self, error_code, error):
        super().__init__(error)
        self.error_code = error_code
        self.error = error


def registry_call(action, body):
    from .call_context import dispatch_nested_tool
    from . import query_result
    name = 'mcp__platform_ts__paios_capability_registry'
    raw = dispatch_nested_tool(name, {'action': action, **body})
    try:
        receipt = query_result(name, raw)
    except (ValueError, KeyError, TypeError):
        raise RegistryCallError('registry_call_refused', str(raw))
    if isinstance(receipt, dict) and 'error' in receipt:
        raise RegistryCallError('registry_call_refused', str(receipt['error']))
    status = receipt.get('status') if isinstance(receipt, dict) else None
    state = status.get('state') if isinstance(status, dict) else None
    if state != 'succeeded':
        reason_code = (status.get('reason_code') if isinstance(status, dict) else None) or f'registry_{state or "unknown"}'
        unknowns = receipt.get('unknowns') if isinstance(receipt, dict) else None
        why = next((row.get('why') for row in unknowns if isinstance(row, dict) and row.get('why')), None) if isinstance(unknowns, list) else None
        content = receipt.get('content') if isinstance(receipt, dict) else None
        rejected_text = (content[0].get('text') if state == 'rejected' and isinstance(content, list)
                         and content and isinstance(content[0], dict) else None)
        message = str(why or rejected_text or (status.get('reason_code') if isinstance(status, dict) else None)
                      or f'Capability registry did not complete: {state}')
        raise RegistryCallError(str(reason_code), message)
    return json.loads(receipt['content'][0]['text'])['data']


def register(ctx, provider=None, registry=None):
    def find(args, **kwargs):
        from . import local_discovery
        if provider is not None and registry is None:
            raise ValueError('Capability registry is not bound; use the existing skills_hub search')
        try:
            result = (registry('find', {'query': args['query']}) if registry
                      else local_discovery(args['query']))
        except RegistryCallError as error:
            result = {'success': False, 'error_code': error.error_code, 'error': error.error}
        return json.dumps(result, ensure_ascii=False)

    if registry is not None or provider is None:
        ctx.register_tool('capability_find', 'skills_hub', {
            'name': 'capability_find',
            'description': 'Find reusable capabilities in installed packages, the Hermes skills hub, then the official MCP registry. Pass short English keywords in query (e.g. "weather forecast", "pdf merge") because the hub and official MCP registry match English terms.',
            'parameters': {'type': 'object', 'properties': {
                'query': {'type': 'string', 'minLength': 1, 'description': 'Short English keywords describing the capability.'}},
                'required': ['query'], 'additionalProperties': False}}, find)

    def hub(args, **kwargs):
        action = args['action']
        if action == 'build':
            return json.dumps({'success': False, 'error_code': 'native_coding_enabled',
                'error': '自造工具已改为原生编码流程：请直接通过 tool_search 加载 terminal/file/execute_code/skill_manage 在 /workshop/tools/<名>/ 编写、验证并保存技能。'}, ensure_ascii=False)
        value = args['value']
        service = builder_config()
        if action == 'find':
            return find({'query': value}, **kwargs)
        if action in {'search', 'inspect', 'install'}:
            if not service.get('builder_url'):
                return json.dumps(local_hub(action, value), ensure_ascii=False)
            if action != 'install':
                return json.dumps(builder_request('/hub', {'action': action, 'value': value}, service), ensure_ascii=False)
        if action == 'approve':
            from .tool_lifecycle import ToolLifecycle
            return json.dumps(ToolLifecycle(None).approve(value), ensure_ascii=False)
        from . import publish_receipt
        from .release_status import status_receipt
        spool = Path(os.environ['PAIOS_RELEASE_SPOOL']) if os.environ.get('PAIOS_RELEASE_SPOOL') else None
        if action == 'release_decide':
            from .release_consent import release_decide
            return json.dumps(release_decide(spool, value, provider, kwargs.get('session_id', '')), ensure_ascii=False)
        if action == 'release_status':
            from . import scrub_value
            from .release_status import read_status
            receipt = read_status(spool, value) if spool and (value == 'runtime' or re.fullmatch(r'(rollback-)?[0-9a-f]{12}', value)) else None
            if receipt is None:
                receipt = builder_request('/release-status', {'request_id': value}, service)
            publish_receipt(provider, 'release:status', status_receipt(scrub_value(receipt), value))
            return json.dumps(scrub_value(receipt), ensure_ascii=False)
        if action == 'release_rollback':
            if spool is None:
                raise ValueError('Product rollback runs only on the production host')
            from .call_context import tool_context
            context = tool_context(provider)['context']
            owner = provider._request('/internal/hermes/schedule-context', {'context': context})
            words = owner['owner_request_text']
            if owner['allow_owner_mutation'] is not True or words is None:
                raise ValueError('Product rollback requires the current owner request')
            # Admission owns the utterance and attribution, including delegated tool calls and voice turns.
            request_id = uuid.uuid4().hex[:12]
            target = spool / 'rollback' / f'{request_id}.json'
            pending = target.with_name(f'.{request_id}.json.tmp')
            with pending.open('w', encoding='utf-8') as handle:
                json.dump({'request_id': request_id, 'reason': words, 'requested_at': time.time()}, handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(pending, target)
            publish_receipt(provider, 'release:rollback-request', status_receipt({'state': 'queued'}, 'rollback-' + request_id))
            return json.dumps({'request_id': 'rollback-' + request_id, 'status': 'queued'})
        if action == 'repair':
            if not service.get('builder_url'):
                return json.dumps({'success': False, 'error_code': 'builder_not_configured', 'error': '还没有配置构建机'}, ensure_ascii=False)
            from .call_context import tool_context
            origin = tool_context(provider).get('origin')
            if origin is None:
                raise ValueError('Product repairs require an admitted build origin; create a build task with paios_scheduled_task first')
            return json.dumps(builder_request('/repair', {'input': value, 'origin': origin}, service, timeout=3600), ensure_ascii=False)
        from hermes_constants import get_hermes_home, set_hermes_home_override, reset_hermes_home_override
        from .tool_lifecycle import ToolLifecycle, _files
        if registry is not None and action in {'test', 'promote', 'monitor', 'status', 'revert'} and (
                action not in {'test', 'promote'} or len(value) == 64):
            lifecycle = ToolLifecycle(None, registry=registry)
            return json.dumps(getattr(lifecycle, action)(value), ensure_ascii=False)
        from .call_context import tool_context
        home = get_hermes_home()
        binding = tool_context(provider).get('workshop')
        if not binding or home.resolve() != Path(binding['build_home']).resolve():
            raise ValueError('WORKSHOP_PROFILE_BINDING_REQUIRED')
        def verify(root):
            token = set_hermes_home_override(home)
            try:
                return builder_request('/test', _files(root), service)
            finally:
                reset_hermes_home_override(token)
        if action == 'install':
            candidate = builder_request('/hub', {'action': action, 'value': value}, service)
        token = set_hermes_home_override(binding['publication_home'])
        try:
            lifecycle = ToolLifecycle(verify)
            if action == 'install':
                result = {**{key: candidate[key] for key in ('run_id', 'output') if key in candidate},
                          **lifecycle.stage(candidate['name'], candidate['files'], expected_previous={})}
            else:
                result = getattr(lifecycle, action)(value)
        finally:
            reset_hermes_home_override(token)
        return json.dumps(result, ensure_ascii=False)

    ctx.register_tool('skills_hub', 'skills_hub', {
        'name': 'skills_hub', 'description': 'Find, search, inspect or install Hub skills. Manage existing packages with approve, test, promote, monitor, status and revert. Use repair, release_status, release_decide and release_rollback only for protected product releases.',
        'parameters': {'type': 'object', 'properties': {
            'action': {'type': 'string', 'enum': ['find', 'search', 'inspect', 'install', 'approve', 'test', 'promote', 'monitor', 'status', 'revert', 'repair', 'release_status', 'release_decide', 'release_rollback']},
            'value': {'type': 'string', 'description': 'Search query, skill identifier, data-free repair request, pending_id for test/promote, skill name for status/revert, request_id for release_status, or a summary for release_rollback (owner words come from the admitted run).'}},
            'required': ['action', 'value'], 'additionalProperties': False}}, hub)
