"""Isolated provider transport tests; TS owns enabled tools and argument policy."""
import copy
import importlib.util
import json
import os
import socket
import subprocess
import sys
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError, URLError
from unittest.mock import Mock

import pytest
from agent.inline_tool_executors import InlineToolContext, resolve_invoke_tool_executor
from agent.memory_manager import MemoryManager
from hermes_constants import reset_hermes_home_override, set_hermes_home_override


NATIVE_CALL_IDS = {
    'task_id': 'task-host', 'session_id': 'session-host', 'tool_call_id': 'call-host',
    'turn_id': 'turn-host', 'api_request_id': 'request-host',
}


from hermes_cli.plugins import PluginContext, PluginManifest


class _PluginContextCapture(PluginContext):
    """Use native registrations; retain named callbacks for boundary assertions."""

    def __init__(self, manager, config=None):
        super().__init__(PluginManifest(name='provider-fixture', source='bundled'), manager)
        self.config = config or {}
        self.hooks = manager._hooks
        self.middleware = manager._middleware

    def get_config(self, key, default=None):
        return self.config.get(key, default)


@pytest.fixture
def native_runtime(monkeypatch):
    """Use the checked-in gateway plugin through Hermes' public middleware runners."""
    from hermes_cli import plugins
    from hermes_cli.middleware import apply_llm_request_middleware, run_tool_execution_middleware

    root = Path(__file__).parents[2]
    source = root / 'integrations/hermes/yimi_gateway/__init__.py'
    spec = importlib.util.spec_from_file_location('yimi_gateway', source)
    gateway_module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, 'yimi_gateway', gateway_module)
    spec.loader.exec_module(gateway_module)

    manager = plugins.PluginManager()
    manager._discovered = True
    monkeypatch.setattr(plugins, '_delivery_manager', lambda: manager)
    context = _PluginContextCapture(manager, {
        'internal_base_url': 'http://127.0.0.1:9',
        'internal_key_file': '/tmp/synthetic-gateway-key',
        'profile': 'fixture-profile',
    })
    gateway_module.register(context)
    gateway = context.hooks['pre_tool_call'][0].__self__

    def admission(operation, body=None):
        if operation == 'decide':
            assert all(body.get(key) for key in NATIVE_CALL_IDS)
            return {'action': 'allow'}
        assert operation == 'catalog'
        return {'tools': []}

    monkeypatch.setattr(gateway, 'rpc', admission)

    def execute(tool_name, args, next_call, **call_ids):
        return run_tool_execution_middleware(
            tool_name, args, next_call, **{**NATIVE_CALL_IDS, **call_ids})

    def model_request(request, **call_ids):
        return apply_llm_request_middleware(
            request, **{**NATIVE_CALL_IDS, 'api_mode': 'chat_completions', **call_ids})

    yield SimpleNamespace(context=context, manager=manager, gateway=gateway,
                          execute=execute, model_request=model_request)
    manager.unload()


@pytest.mark.parametrize('result', [
    *[{'stop': False, 'guests': guests, 'directed': True, 'hangup': False}
      for guests in ('allow', 'revoke', 'unchanged')],
    {'stop': True, 'guests': 'revoke', 'directed': True, 'hangup': False},
    {'stop': False, 'guests': 'unchanged', 'directed': True, 'hangup': True},
    {'stop': False, 'guests': 'unchanged', 'directed': False, 'hangup': True},
    {'stop': 'false', 'guests': 'allow'}, {'stop': False, 'guests': 'allow', 'reason': 'extra'},
])
def test_call_intent_uses_only_current_utterance_and_validates_native_contract(monkeypatch, result):
    import asyncio
    from aiohttp import web
    from agent import auxiliary_client
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('isolated_paios_call_intent', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    text = '他说“先把发言权交还给我”，这句话是什么意思？'
    async def classify(**kwargs):
        assert set(kwargs) == {'task', 'messages', 'timeout'}
        assert kwargs['task'] == 'call_intent'
        assert len(kwargs['messages']) == 2
        assert kwargs['messages'][0]['role'] == 'system'
        assert 'Quoted, reported' in kwargs['messages'][0]['content']
        assert '再见, 拜拜, 退下吧' in kwargs['messages'][0]['content']
        assert kwargs['messages'][1] == {'role': 'user', 'content': text}
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(result)))])
    monkeypatch.setattr(auxiliary_client, 'async_call_llm', classify)
    if type(result['stop']) is bool and len(result) == 4 and (not result['hangup'] or result['directed']):
        assert asyncio.run(module.classify_call_intent(text)) == result
    else:
        with pytest.raises(web.HTTPBadGateway):
            asyncio.run(module.classify_call_intent(text))


@pytest.mark.asyncio
async def test_structured_vision_rejects_transport_that_can_drop_json_mode_and_releases_native_budget(monkeypatch):
    import asyncio
    from aiohttp import web
    from agent import auxiliary_client
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('isolated_structured_vision', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    budget = asyncio.BoundedSemaphore(1)
    def resolve(**kwargs):
        assert budget.locked()
        assert kwargs == {'async_mode': True}
        return 'shim', object(), 'configured-vision'
    monkeypatch.setattr(auxiliary_client, 'resolve_vision_provider_client', resolve)
    monkeypatch.setattr(auxiliary_client, '_acquire_async_aux_semaphore', lambda task: budget if task == 'vision' else None)
    with pytest.raises(web.HTTPBadGateway, match='Bad Gateway'):
        await module.analyze_structured_frame('data:image/jpeg;base64,/9j/2Q==', 'Return JSON', {'type': 'object'})
    assert not budget.locked()


@pytest.mark.asyncio
async def test_structured_vision_retries_transient_provider_errors_with_native_policy(monkeypatch):
    import asyncio
    import httpx
    from openai import AsyncOpenAI, InternalServerError
    from agent import auxiliary_client
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('isolated_structured_vision_retry', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    client = AsyncOpenAI(api_key='synthetic', base_url='http://127.0.0.1:9/v1', max_retries=0)
    outcomes, calls = [], []
    async def create(**kwargs):
        calls.append(kwargs)
        outcome = outcomes.pop(0)
        if outcome == 500:
            raise InternalServerError('upstream 500', body=None,
                response=httpx.Response(500, request=httpx.Request('POST', 'http://127.0.0.1:9/v1/chat/completions')))
        message = type('M', (), {'content': outcome})()
        return type('R', (), {'choices': [type('C', (), {'message': message})()]})()
    monkeypatch.setattr(client.chat.completions, 'create', create)
    monkeypatch.setattr(auxiliary_client, 'resolve_vision_provider_client', lambda **kwargs: ('custom', client, 'configured-vision'))
    monkeypatch.setattr(auxiliary_client, '_acquire_async_aux_semaphore', lambda task: None)
    monkeypatch.setattr(auxiliary_client, '_transient_retry_count', lambda: 2)
    monkeypatch.setattr(auxiliary_client, '_TRANSIENT_RETRY_BACKOFF_BASE', 0.0)
    schema = {'type': 'object', 'required': ['caption', 'ocr'],
              'properties': {'caption': {'type': 'string'}, 'ocr': {'type': 'string'}}}
    outcomes[:] = [500, '{"caption":"desk","ocr":""}']
    response = await module.analyze_structured_frame('data:image/jpeg;base64,/9j/2Q==', 'Return JSON', schema)
    assert response.status == 200 and json.loads(response.body) == {'caption': 'desk', 'ocr': ''}
    assert len(calls) == 2 and all(call['response_format'] == {'type': 'json_object'} for call in calls)
    from aiohttp import web
    calls.clear()
    outcomes[:] = [500, 500, 500]
    with pytest.raises(web.HTTPBadGateway):
        await module.analyze_structured_frame('data:image/jpeg;base64,/9j/2Q==', 'Return JSON', schema)
    assert len(calls) == 3, 'transient retries are bounded by auxiliary.transient_retries'


@pytest.fixture(scope='session')
def schemas(tmp_path_factory):
    source = Path(os.environ.get('PAIOS_TOOL_SCHEMA_SOURCE',
        str(Path(__file__).parents[2] / '01-product-half-finished/backend/services/'
            'personal-aios-integration/src/tool-contracts.ts')))
    script = ('const {enabledToolSchemas}=await import(process.argv[1]);'
              'process.stdout.write(JSON.stringify(enabledToolSchemas({memory:true,actions:true,model_settings:true})));')
    result = subprocess.run(['node', '--input-type=module', '-e', script, source.as_uri()],
                            capture_output=True, text=True, check=True, timeout=15)
    fixture = tmp_path_factory.mktemp('central-tool-schema') / 'tool-contracts.json'
    fixture.write_text(result.stdout)
    return json.loads(fixture.read_text())


@pytest.mark.parametrize('use_env', [False, True])
def test_provider_resolves_profile_configuration_with_native_env_refs(tmp_path, monkeypatch, use_env):
    from integrations.hermes.personal_aios import PersonalAIOSProvider
    key = tmp_path / 'internal.key'
    key.write_text('synthetic-provider-configuration-key')
    base = 'http://127.0.0.1:9'
    monkeypatch.setenv('PAIOS_INTERNAL_KEY_FILE', str(key))
    monkeypatch.setenv('PAIOS_INTERNAL_BASE_URL', base)
    config = {'personal_aios': {
        'internal_base_url': '${PAIOS_INTERNAL_BASE_URL}' if use_env else base,
        'internal_key_file': '${PAIOS_INTERNAL_KEY_FILE}' if use_env else str(key)}}
    (tmp_path / 'config.yaml').write_text(json.dumps(config))
    token = set_hermes_home_override(tmp_path)
    try:
        provider = PersonalAIOSProvider()
    finally:
        reset_hermes_home_override(token)
    assert provider.base_url == base and provider.key_file == str(key)
    assert provider.is_available()


def test_model_tool_catalog_uses_platform_returned_view(native_runtime, schemas):
    for source_tools in (schemas[:1], schemas):
        calls = []

        def source(operation, body):
            calls.append((operation, copy.deepcopy(body)))
            assert operation == 'model'
            return {'tools': source_tools, 'report': {'refs': [], 'deferred_count': 0, 'model_view': ''}}

        native_runtime.gateway.rpc = source
        request = {'model': 'fixture-model', 'messages': [{'role': 'user', 'content': 'hello'}], 'tools': schemas}
        projected = native_runtime.model_request(request)
        assert calls == [('model', {**NATIVE_CALL_IDS, 'api_mode': 'chat_completions', 'tools': schemas})]
        assert projected.payload['tools'] == source_tools
        assert projected.payload['messages'] == request['messages']


def test_disabled_ts_families_keep_the_provider_path_without_scope_projection(seam, schemas):
    for selected in [set(), {'mcp__unrelated__read'}]:
        seam.provider.capability_tools = frozenset(selected)
        assert seam.provider.get_tool_schemas() == schemas


@pytest.fixture
def seam(monkeypatch, tmp_path, schemas):
    source = Path(__file__).parents[2] / 'integrations/hermes/personal_aios/__init__.py'
    spec = importlib.util.spec_from_file_location('isolated_paios_provider_test', source,
                                                submodule_search_locations=[str(source.parent)])
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, module)
    spec.loader.exec_module(module)
    token = set_hermes_home_override(tmp_path)
    try:
        provider = module.PersonalAIOSProvider()
    finally:
        reset_hermes_home_override(token)
    key = tmp_path / 'synthetic-internal.key'
    key.write_text('synthetic-isolated-provider-test-key')
    provider.base_url = 'http://127.0.0.1:9'
    provider.key_file = str(key)
    provider.initialize('session-host', agent_context='primary', hermes_home=str(tmp_path))
    calls = []
    platform_calls = []
    platform = SimpleNamespace(tool_context_response={
        'context': {'run_id': 'trusted-admission-run', 'session_id': 'session-host',
                    'tool_call_id': 'call-host'},
        'scope': 'fixture-scope', 'grant_toolsets': [], 'is_child': False},
        tool_context_error=None, prefetch_response={'context': ''}, prefetch_responses=[])

    def attach_platform(provider):
        original = provider._gateway_request

        def gateway_request(operation, body, **kwargs):
            platform_calls.append((operation, copy.deepcopy(body), provider.profile))
            if operation == 'tool-context':
                if platform.tool_context_error:
                    raise platform.tool_context_error
                return copy.deepcopy(platform.tool_context_response)
            if operation == 'prefetch':
                if platform.prefetch_responses:
                    return platform.prefetch_responses.pop(0)
                return copy.deepcopy(platform.prefetch_response)
            return original(operation, body, **kwargs)

        provider._gateway_request = gateway_request

    attach_platform(provider)
    allowed_loopback_ports = set()
    original_connect = socket.socket.connect
    original_connect_ex = socket.socket.connect_ex

    def allow_test_loopback(address):
        if (isinstance(address, tuple) and len(address) >= 2
                and address[0] in {'127.0.0.1', '::1', 'localhost'}
                and address[1] in allowed_loopback_ports):
            return
        raise AssertionError('No live network is allowed in isolated provider tests')

    def guarded_connect(sock, address):
        allow_test_loopback(address)
        return original_connect(sock, address)

    def guarded_connect_ex(sock, address):
        allow_test_loopback(address)
        return original_connect_ex(sock, address)

    monkeypatch.setattr(socket.socket, 'connect', guarded_connect)
    monkeypatch.setattr(socket.socket, 'connect_ex', guarded_connect_ex)
    def transport(request, timeout):
        if request.data is None:
            return BytesIO(json.dumps(schemas).encode())
        body = json.loads(request.data)
        if '/internal/hermes/tools/' in request.full_url:
            calls.append(body)
        return BytesIO(b'{"status":"opened"}')
    monkeypatch.setattr(module, 'urlopen', transport)
    return SimpleNamespace(provider=provider, module=module, calls=calls, platform=platform,
                           platform_calls=platform_calls, attach_platform=attach_platform,
                           hermes_home=tmp_path, allowed_loopback_ports=allowed_loopback_ports)


def test_host_context_is_separate_from_model_args(seam, native_runtime):
    args = {'session_id': 'model-forged-session', 'run_id': 'model-forged',
        'tool_call_id': 'model-forged-call'}
    native_runtime.execute('paios_open_reply', args,
        lambda native_args: seam.provider.handle_tool_call('paios_open_reply', native_args))
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]
    assert seam.calls == [{'context': {'session_id': 'session-host', 'run_id': 'trusted-admission-run',
        'tool_call_id': 'call-host'}, 'args': args}]


def test_native_tool_refusal_uses_the_platform_decision(native_runtime):
    calls = []
    refusal = {'action': 'block', 'message': 'CAPABILITY_SCOPE_DENIED'}

    def source(operation, body):
        calls.append((operation, copy.deepcopy(body)))
        return refusal

    native_runtime.gateway.rpc = source
    decision = native_runtime.context.hooks['pre_tool_call'][0]
    result = decision('paios_l3_forget', {'input': 'fixture'}, **NATIVE_CALL_IDS)
    assert result == refusal
    assert calls == [('decide', {**NATIVE_CALL_IDS, 'tool_name': 'paios_l3_forget',
        'args': {'input': 'fixture'}, 'middleware_trace': []})]


@pytest.mark.parametrize('context', ['primary', 'cron', 'subagent', 'flush'])
def test_provider_defers_identity_and_scope_to_central_source(seam, monkeypatch, native_runtime, context):
    provider = seam.provider
    provider.initialize('session-host', agent_context=context, hermes_home=str(seam.hermes_home))
    seam.platform.tool_context_response['context'] = {
        'run_id': 'platform-run', 'session_id': 'platform-logical-session',
        'tool_call_id': 'platform-tool-call'}
    args = {'run_id': 'model-forged', 'session_id': 'model-session',
        'tool_call_id': 'model-call', 'assertion': {'scope': {'principal_id': 'foreign-principal'}}}
    def reject(request, timeout):
        seam.calls.append(json.loads(request.data))
        raise HTTPError(request.full_url, 403, 'synthetic central scope rejection', {},
                        BytesIO(b'{"error_code":"L3_SCOPE_DENIED"}'))
    monkeypatch.setattr(seam.module, 'urlopen', reject)
    identities = [NATIVE_CALL_IDS,
        {**NATIVE_CALL_IDS, 'task_id': 'other-task', 'session_id': 'other-session', 'tool_call_id': 'other-call'},
        {**NATIVE_CALL_IDS, 'task_id': 'second-task', 'tool_call_id': 'second-call'}]
    for identity in identities:
        result = native_runtime.execute('paios_l3_commit', args,
            lambda native_args: provider.handle_tool_call('paios_l3_commit', native_args), **identity)
        assert json.loads(result) == {'status': 'rejected', 'error_code': 'L3_SCOPE_DENIED', 'http_status': 403, 'success': False, 'error': 'L3_SCOPE_DENIED'}
    platform_context = seam.platform.tool_context_response['context']
    assert seam.calls == [{'context': platform_context, 'args': args} for _ in identities]
    assert seam.platform_calls == [('tool-context', {key: identity[key] for key in
        ('session_id', 'task_id', 'turn_id', 'tool_call_id', 'api_request_id')}, 'default')
        for identity in identities]
    # The typed source error is synthetic; platform admission tests own authorization outcomes.


def test_provider_posts_only_trusted_context(seam, native_runtime):
    manager = MemoryManager()
    manager.add_provider(seam.provider)
    agent = SimpleNamespace(session_id='session-host', _memory_manager=manager)
    executor = resolve_invoke_tool_executor(agent, 'paios_open_reply')
    args = {'reply_mode': 'text', 'run_id': 'model-forged'}
    result = native_runtime.execute('paios_open_reply', args, lambda native_args: executor(agent, native_args,
        InlineToolContext(effective_task_id='session-host', tool_call_id='call-host')))
    assert json.loads(result)['status'] == 'opened'
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]
    assert seam.calls == [{'context': {'session_id': 'session-host', 'run_id': 'trusted-admission-run',
                                      'tool_call_id': 'call-host'}, 'args': args}]
    # This fixture proves native identity transport; platform authorization owns the mapping.


@pytest.mark.parametrize('name', ['paios_model_settings_read', 'paios_model_settings_draft'])
def test_model_settings_use_native_provider_registration_and_bound_owner_context(seam, native_runtime, name):
    manager = MemoryManager()
    manager.add_provider(seam.provider)
    assert manager.has_tool(name)
    schema = next(item for item in manager.get_all_tool_schemas() if item['name'] == name)
    assert not {'key', 'statement_b64', 'signature_b64', 'public_x963_b64'} & set(schema['parameters']['properties'])
    executor = resolve_invoke_tool_executor(SimpleNamespace(session_id='session-host', _memory_manager=manager), name)
    seam.platform.tool_context_response['context'] = {
        'run_id': 'owner-run', 'session_id': 'platform-owner-session', 'tool_call_id': 'settings-call'}
    result = native_runtime.execute(name, {}, lambda native_args: executor(
        SimpleNamespace(session_id='session-host', _memory_manager=manager), native_args,
        InlineToolContext(effective_task_id='session-host', tool_call_id='settings-call')), tool_call_id='settings-call')
    assert json.loads(result)['status'] == 'opened'
    assert seam.calls == [{'context': {'session_id': 'platform-owner-session', 'run_id': 'owner-run',
                                      'tool_call_id': 'settings-call'}, 'args': {}}]
    assert seam.platform_calls == [('tool-context', {**NATIVE_CALL_IDS, 'tool_call_id': 'settings-call'}, 'default')]


def test_recap_source_tools_preserve_owner_and_unidentified_speaker_provenance(seam, monkeypatch, native_runtime):
    """Tool-path fixture only: no claim that an LLM composed or accepted the recap."""
    seam.provider.get_tool_schemas()
    archive = {'raw_ref': 'l5:' + 'a' * 64, 'archive_revision': 'b' * 64,
        'observations': [
            {'processed_event_id': 'owner-observation', 'segment_id': 'owner-segment',
             'subject_ref': {'kind': 'known_person', 'id': 'owner'},
             'time_range': {'start_ms': 0, 'end_ms': 1200}, 'text': 'I will send the draft Friday.'},
            {'processed_event_id': 'guest-observation', 'segment_id': 'guest-segment',
             'subject_ref': {'kind': 'speaker_cluster', 'id': 'cluster-2'},
             'time_range': {'start_ms': 1200, 'end_ms': 2400}, 'text': 'Agreed. I will review it Monday.'}]}
    calls = []
    def source(path, body=None, **kwargs):
        calls.append((path, body))
        if path.endswith('/paios_l5_locate'):
            return {'status': 'located', 'raw_ref': archive['raw_ref'],
                    'archive_revision': archive['archive_revision']}
        if path.endswith('/paios_l5_read'):
            assert body['args'] == {key: archive[key] for key in ('raw_ref', 'archive_revision')}
            return archive
        raise AssertionError('Recap retrieval must not invoke a memory writer')
    monkeypatch.setattr(seam.provider, '_request', source)
    manager = MemoryManager()
    manager.add_provider(seam.provider)
    # Avoid transport fixture replacing the schemas: the source-owned contract
    # snapshot was already validated when the provider registered.
    agent = SimpleNamespace(session_id='session-host', _memory_manager=manager)
    locate = resolve_invoke_tool_executor(agent, 'paios_l5_locate')
    locate_args = {'processed_event_id': 'owner-observation'}
    seam.platform.tool_context_response['context'] = {
        'run_id': 'platform-run', 'session_id': 'logical-session', 'tool_call_id': 'recap-locate'}
    ref = json.loads(native_runtime.execute('paios_l5_locate', locate_args,
        lambda native_args: locate(agent, native_args,
            InlineToolContext(effective_task_id='session-host', tool_call_id='recap-locate')),
        tool_call_id='recap-locate'))
    read = resolve_invoke_tool_executor(agent, 'paios_l5_read')
    read_args = {key: ref[key] for key in ('raw_ref', 'archive_revision')}
    seam.platform.tool_context_response['context'] = {
        'run_id': 'platform-run', 'session_id': 'logical-session', 'tool_call_id': 'recap-read'}
    original = json.loads(native_runtime.execute('paios_l5_read', read_args,
        lambda native_args: read(agent, native_args,
            InlineToolContext(effective_task_id='session-host', tool_call_id='recap-read')),
        tool_call_id='recap-read'))
    assert original == archive
    assert [row['subject_ref']['kind'] for row in original['observations']] == ['known_person', 'speaker_cluster']
    assert [body['context']['tool_call_id'] for _, body in calls] == ['recap-locate', 'recap-read']
    assert all(body['context'] == {'run_id': 'platform-run', 'session_id': 'logical-session',
                                   'tool_call_id': call_id}
               for (_, body), call_id in zip(calls, ('recap-locate', 'recap-read')))
    assert seam.platform_calls == [
        ('tool-context', {**NATIVE_CALL_IDS, 'tool_call_id': 'recap-locate'}, 'default'),
        ('tool-context', {**NATIVE_CALL_IDS, 'tool_call_id': 'recap-read'}, 'default')]


def test_unadmitted_native_call_does_not_fall_back_to_environment_identity(seam, monkeypatch, native_runtime):
    manager = MemoryManager()
    manager.add_provider(seam.provider)
    agent = SimpleNamespace(session_id='session-host', _memory_manager=manager)
    executor = resolve_invoke_tool_executor(agent, 'paios_open_reply')
    args = {'reply_mode': 'text', 'run_id': 'model-forged'}
    monkeypatch.setenv('HERMES_SESSION_KEY', 'environment-forged')
    seam.platform.tool_context_error = HTTPError('http://127.0.0.1', 403, 'not admitted', {},
        BytesIO(b'{"error_code":"NATIVE_CALL_NOT_ADMITTED"}'))
    result = native_runtime.execute('paios_open_reply', args, lambda native_args: executor(
        agent, native_args, InlineToolContext(effective_task_id='session-host', tool_call_id='call-host')))
    failure = json.loads(result)
    assert 'not admitted' in failure['error'].lower()
    assert seam.calls == []
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]


@pytest.mark.parametrize('code,status', [('UNKNOWN_TOOL_ARGUMENT',400),('TOOL_NOT_ENABLED',404),
                                        ('L3_SCOPE_DENIED',403),('INTERNAL_ERROR',500)])
def test_provider_preserves_source_typed_errors(seam, monkeypatch, native_runtime, code, status):
    def reject(request, timeout):
        raise HTTPError(request.full_url, status, 'synthetic source rejection', {},
                        BytesIO(json.dumps({'error_code': code}).encode()))
    monkeypatch.setattr(seam.module, 'urlopen', reject)
    result = native_runtime.execute('paios_open_reply', {}, lambda native_args:
        seam.provider.handle_tool_call('paios_open_reply', native_args))
    assert json.loads(result) == {'status': 'rejected', 'error_code': code, 'http_status': status, 'success': False, 'error': code}
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]


@pytest.mark.parametrize('status', ['rejected', 'failed'])
def test_business_rejection_uses_native_failure_contract(seam, monkeypatch, native_runtime, status):
    source = {'status': status, 'error_code': 'PAYMENT_NOT_CONFIRMED', 'details': {'scope': 'request'}}
    monkeypatch.setattr(seam.provider, '_request', lambda *a, **kw: source)
    result = json.loads(native_runtime.execute('paios_request_payment', {}, lambda native_args:
        seam.provider.handle_tool_call('paios_request_payment', native_args)))
    assert result == {**source, 'success': False, 'error': source['error_code']}
    assert 'success' not in source, 'projection must not mutate the source record'
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]


def test_pending_approval_is_not_a_native_failure(seam, monkeypatch, native_runtime):
    from agent.display import _detect_tool_failure
    from agent.tool_guardrails import classify_tool_failure
    pending = {'status': 'pending_approval', 'approval_id': 'fixture-approval'}
    monkeypatch.setattr(seam.provider, '_request', lambda *a, **kw: pending)
    result = native_runtime.execute('paios_l3_commit', {}, lambda native_args:
        seam.provider.handle_tool_call('paios_l3_commit', native_args))
    assert json.loads(result) == pending
    assert not _detect_tool_failure('paios_l3_commit', result)[0]
    assert not classify_tool_failure('paios_l3_commit', result)[0]
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]


def test_transport_failure_uses_native_failure_contract(seam, monkeypatch, native_runtime):
    def unavailable(*a, **kw):
        raise TimeoutError('fixture timeout')
    monkeypatch.setattr(seam.provider, '_request', unavailable)
    result = native_runtime.execute('paios_open_reply', {}, lambda native_args:
        seam.provider.handle_tool_call('paios_open_reply', native_args))
    assert json.loads(result) == {
        'status': 'failed', 'error_code': 'internal_service_unavailable',
        'success': False, 'error': 'internal_service_unavailable'}
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]


def test_provider_rejections_reach_native_executor_and_sixth_is_not_dispatched(seam, monkeypatch, native_runtime):
    from unittest.mock import patch
    from run_agent import AIAgent
    config = {'tool_loop_guardrails': {'hard_stop_enabled': True}}
    manager = MemoryManager()
    manager.add_provider(seam.provider)
    request_outcomes = []

    def transport(request, timeout):
        seam.calls.append(json.loads(request.data))
        if request_outcomes and request_outcomes.pop(0) == 'success':
            return BytesIO(b'{"status":"opened","error_code":null}')
        raise HTTPError(request.full_url, 429, 'fixture rejection', {},
                        BytesIO(b'{"error_code":"OUTPUT_EPOCH_LIMIT"}'))

    monkeypatch.setattr(seam.module, 'urlopen', transport)

    def agent():
        with patch('model_tools.get_tool_definitions', return_value=[]), \
                patch('model_tools.check_toolset_requirements', return_value={}), \
                patch('hermes_cli.config.load_config', return_value=config), \
                patch('hermes_cli.config.load_config_readonly', return_value=config), \
                patch('agent.process_bootstrap.OpenAI'):
            value = AIAgent(model='fixture', api_key='fixture', base_url='http://127.0.0.1:9/v1',
                quiet_mode=True, skip_context_files=True, skip_memory=True, platform='api_server',
                save_trajectories=False)
        value._memory_manager = manager
        value._current_turn_id = NATIVE_CALL_IDS['turn_id']
        value._current_api_request_id = NATIVE_CALL_IDS['api_request_id']
        return value

    def execute(value, outcomes, modes):
        request_outcomes.extend(outcomes)
        messages, attempts = [], []
        for index, mode in enumerate(modes):
            before = len(seam.calls)
            call = SimpleNamespace(id=f'fixture-{index}', type='function',
                function=SimpleNamespace(name='paios_open_reply', arguments=json.dumps({'reply_mode': mode})))
            native_runtime.execute('paios_open_reply', {'reply_mode': mode},
                lambda _args: value._execute_tool_calls_sequential(
                    SimpleNamespace(tool_calls=[call]), messages, 'session-host'), tool_call_id=call.id)
            attempts.append({'number': index + 1, 'dispatch_delta': len(seam.calls) - before,
                             'tool_result': messages[-1]['content']})
        return attempts

    value = agent()
    try:
        attempts = execute(value, ['reject'] * 5, ['text'] * 6)
        assert [row['dispatch_delta'] for row in attempts] == [1, 1, 1, 1, 1, 0]
        assert 'repeated_exact_failure_block' in attempts[-1]['tool_result']
        assert all('OUTPUT_EPOCH_LIMIT' in row['tool_result'] for row in attempts[:5])
        different = execute(value, ['success'], ['none'])
        assert different[0]['dispatch_delta'] == 1
    finally:
        value.close()
    value = agent()
    try:
        reset = execute(value, ['reject'] * 4 + ['success'] + ['reject'] * 5, ['text'] * 11)
        assert [row['dispatch_delta'] for row in reset] == [1] * 10 + [0]
        assert 'repeated_exact_failure_block' in reset[-1]['tool_result']
    finally:
        value.close()
    print(json.dumps({'case': 'p13-provider-native', 'hard_stop_enabled': True,
        'sdk_requests': len(seam.calls), 'six_attempts': attempts, 'different_args': different,
        'success_resets_streak': reset}, ensure_ascii=False))
    assert len(seam.platform_calls) == len(seam.calls)
    assert all(operation == 'tool-context' and set(body) == set(NATIVE_CALL_IDS) and profile == 'default'
               for operation, body, profile in seam.platform_calls)


def test_schema_is_fetched_from_central_ts_source(seam, schemas):
    assert seam.provider.get_tool_schemas() == schemas
    read = next(schema for schema in schemas if schema['name'] == 'paios_l5_read')
    assert read['parameters']['properties']['archive_revision']['type'] == 'string'


def test_provider_accepts_snapshot_beyond_forty_tools(seam, schemas, monkeypatch):
    many = [{**copy.deepcopy(schemas[0]), 'name': f'paios_fixture_{index}'} for index in range(41)]
    monkeypatch.setattr(seam.provider, '_request', lambda *args, **kwargs: many)
    assert [schema['name'] for schema in seam.provider.get_tool_schemas()] == [schema['name'] for schema in many]


def test_schema_snapshot_is_immutable_to_native_consumers(seam):
    first = seam.provider.get_tool_schemas()
    first[0]['parameters']['properties']['forged_field'] = {'type': 'string'}
    assert 'forged_field' not in seam.provider.get_tool_schemas()[0]['parameters']['properties']


def test_native_manager_owns_name_routing_and_deduplication(seam, schemas, monkeypatch):
    snapshot = copy.deepcopy(schemas)
    snapshot.append(copy.deepcopy(snapshot[0]))
    foreign = copy.deepcopy(snapshot[0])
    foreign['name'] = 'foreign_source_tool'
    snapshot.append(foreign)
    monkeypatch.setattr(seam.provider, '_request', lambda *args, **kwargs: snapshot)
    manager = MemoryManager()
    manager.add_provider(seam.provider)
    assert manager.has_tool('foreign_source_tool')
    names = [schema['name'] for schema in manager.get_all_tool_schemas()]
    assert len(names) == len(set(names))
    assert set(names) == {schema['name'] for schema in snapshot}
    assert 'No memory provider handles' in manager.handle_tool_call('unregistered', {})


@pytest.fixture
def phone_source_execution(seam, monkeypatch, native_runtime):
    monkeypatch.setitem(sys.modules, seam.module.__name__ + '.cron', SimpleNamespace(register=lambda *args: None))
    from integrations.hermes.personal_aios import effects
    monkeypatch.setitem(sys.modules, seam.module.__name__ + '.effects', SimpleNamespace(
        check_effect=lambda *args: None, register=lambda *args: None,
        http_error_result=effects.http_error_result, http_error_block=effects.http_error_block,
        register_execution_gate=effects.register_execution_gate))
    monkeypatch.setattr(seam.module, 'PersonalAIOSProvider', lambda: seam.provider)
    seam.module.register(native_runtime.context)

    def execute(tool_name, args, next_call=None, **call_ids):
        fields = {key: call_ids.get(key, NATIVE_CALL_IDS[key]) for key in NATIVE_CALL_IDS}
        return native_runtime.execute(tool_name, args, next_call or (lambda current_args: current_args), **fields)

    return execute


@pytest.mark.parametrize('name', ['phone_status', 'mcp__phone__phone_status', 'phone_control_link', 'mcp__phone__phone_control_link'])
def test_phone_status_uses_the_platform_returned_context(seam, monkeypatch, phone_source_execution, name):
    request = Mock(return_value={'principal_id': 'trusted-owner'})
    monkeypatch.setattr(seam.provider, '_request', request)
    seam.platform.tool_context_response['context'] = {
        'run_id': 'platform-run', 'session_id': 'logical-child', 'tool_call_id': 'platform-status-call'}
    native_ids = {**NATIVE_CALL_IDS, 'session_id': 'native-session', 'tool_call_id': 'native-status-call'}
    result = phone_source_execution(name, {'principal_id': 'foreign-owner'}, **native_ids)
    assert result == {'principal_id': 'trusted-owner'}
    request.assert_called_once_with('/internal/hermes/schedule-context', {'context': {
        'run_id': 'platform-run', 'session_id': 'logical-child', 'tool_call_id': 'platform-status-call'}})
    assert seam.platform_calls == [('tool-context', native_ids, 'default')]


@pytest.mark.parametrize('error', [HTTPError('http://127.0.0.1:9', 403, 'forbidden', {}, BytesIO(b'{}')),
                                 URLError('offline'), RuntimeError('resolver failed')])
def test_phone_status_source_failure_cannot_fall_through(seam, monkeypatch, phone_source_execution, error):
    request = Mock(side_effect=error)
    monkeypatch.setattr(seam.provider, '_request', request)
    dispatch = Mock(return_value='executed')
    result = phone_source_execution('mcp__phone__phone_status', {'principal_id': 'foreign-owner'}, dispatch,
        session_id='native-child', tool_call_id='native-status-call')
    assert result != 'executed'
    assert json.loads(result)['error']
    dispatch.assert_not_called()
    request.assert_called_once()
    request.assert_called_once_with('/internal/hermes/schedule-context', {'context': {
        'run_id': 'trusted-admission-run', 'session_id': 'session-host', 'tool_call_id': 'call-host'}})


@pytest.mark.parametrize('mcp', [False, True])
@pytest.mark.parametrize('authority', [
    pytest.param({'task_context': {'principal_id': 'trusted-owner', 'job_id': 'server-job',
        'origin_processed_event_id': 'server-origin'}, 'payment_source': {'allowed': True, 'ride_allowed': True},
        'ordinary_allowed': True, 'payment_allowed': True, 'ride_allowed': True}, id='owner-authorized'),
    pytest.param({'task_context': {'principal_id': 'trusted-owner', 'job_id': 'server-job',
        'origin_processed_event_id': 'server-origin'}, 'payment_source': {'allowed': False, 'ride_allowed': True},
        'ordinary_allowed': True, 'payment_allowed': False, 'ride_allowed': True}, id='ride-authorized'),
    pytest.param({'task_context': {'principal_id': 'trusted-owner', 'job_id': 'server-job',
        'origin_processed_event_id': 'server-origin'}, 'payment_source': {'allowed': False, 'ride_allowed': False},
        'ordinary_allowed': True, 'payment_allowed': False, 'ride_allowed': False}, id='payment-and-ride-denied'),
    pytest.param({'task_context': {}, 'payment_source': {'allowed': False, 'ride_allowed': False},
        'ordinary_allowed': False, 'payment_allowed': False, 'ride_allowed': False}, id='no-owner-context'),
    pytest.param({'task_context_error': True, 'task_context': {},
        'ordinary_allowed': False, 'payment_allowed': False, 'ride_allowed': False}, id='source-unavailable'),
    pytest.param({'tool_context_error': True, 'task_context': {},
        'ordinary_allowed': False, 'payment_allowed': False, 'ride_allowed': False}, id='call-not-admitted'),
])
@pytest.mark.parametrize('operation', ['payment', 'ride'])
def test_registered_phone_execution_uses_platform_context_and_source_facts(
        seam, monkeypatch, phone_source_execution, mcp, authority, operation):
    from tools.mcp_tool_schema import mcp_prefixed_tool_name
    requests = []
    def payment_response(path, body):
        requests.append((path, body))
        if authority.get('task_context_error'):
            raise HTTPError('http://127.0.0.1:9', 503, 'source unavailable', {}, BytesIO(b''))
        if path.endswith('phone-task-context'):
            return copy.deepcopy(authority['task_context'])
        return copy.deepcopy(authority['payment_source'])
    monkeypatch.setattr(seam.provider, '_request', payment_response)
    name = mcp_prefixed_tool_name('phone', 'phone_task') if mcp else 'phone_task'
    seam.platform.tool_context_response['context'] = {
        'run_id': 'platform-run', 'session_id': 'logical-session', 'tool_call_id': 'platform-call'}
    if authority.get('tool_context_error'):
        seam.platform.tool_context_error = HTTPError('http://127.0.0.1:9', 403, 'not admitted', {},
            BytesIO(b'{"error_code":"NATIVE_CALL_NOT_ADMITTED"}'))
    args = {'goal': 'owner task', 'effect': {'kind': 'external', 'task_type': operation, 'requested': True},
        'run_id': 'model-forged', 'job_id': 'model-job', 'origin_processed_event_id': 'model-origin', **(
            {'payment_intent': 'pi-trusted-intent'} if operation == 'payment' else {'ride_ok': True})}
    dispatched = Mock(side_effect=lambda final_args: final_args)
    verdict = phone_source_execution(name, args, dispatched)
    if authority.get('ordinary_allowed') and authority.get(f'{operation}_allowed'):
        assert verdict == {**args, 'principal_id': 'trusted-owner', 'job_id': 'server-job',
            'origin_processed_event_id': 'server-origin'}
        dispatched.assert_called_once()
    else:
        assert json.loads(verdict)['error']
        dispatched.assert_not_called()
    owner_request = ('/internal/hermes/phone-task-context', {'context': {
        'run_id': 'platform-run', 'session_id': 'logical-session', 'tool_call_id': 'platform-call'}})
    if authority.get('tool_context_error'):
        assert requests == []
    elif authority.get('task_context_error'):
        assert requests == [owner_request]
    else:
        source_request = ('/internal/hermes/payment-source', {'run_id': 'platform-run', **(
            {'intent_id': 'pi-trusted-intent'} if operation == 'payment' else {})})
        assert requests == [owner_request, source_request]
    expected_public_ids = {**NATIVE_CALL_IDS}
    assert seam.platform_calls == [('tool-context', expected_public_ids, 'default')]
    # Ordinary phone work binds ownership without requiring payment permission.
    requests.clear()
    if not authority.get('tool_context_error'):
        ordinary_args = {'goal': 'compare delivery options',
            'effect': {'kind': 'read', 'task_type': 'compare_delivery', 'requested': True},
            'principal_id': 'forged'}
        ordinary_dispatched = Mock(side_effect=lambda final_args: final_args)
        ordinary = phone_source_execution(name, ordinary_args, ordinary_dispatched)
        if authority.get('ordinary_allowed') and not authority.get('task_context_error'):
            assert ordinary == {**ordinary_args, 'principal_id': 'trusted-owner', 'job_id': 'server-job',
                'origin_processed_event_id': 'server-origin'}
            ordinary_dispatched.assert_called_once()
        else:
            assert json.loads(ordinary)['error']
            ordinary_dispatched.assert_not_called()
        assert requests == [owner_request]


def test_I1_legacy_payment_limit_is_blocked_before_executor_dispatch(
        seam, monkeypatch, tmp_path, phone_source_execution, native_runtime):
    token = set_hermes_home_override(tmp_path)
    try:
        import model_tools
        executor = Mock(return_value=json.dumps({'status': 'started'}))
        authority = Mock(return_value={"principal_id": "trusted-owner", "job_id": "server-job", "origin_processed_event_id": "server-origin"})
        monkeypatch.setattr(model_tools.registry, 'dispatch', executor)
        monkeypatch.setattr(seam.provider, '_request', authority)
        seam.platform.tool_context_response['context'] = {
            'run_id': 'platform-run', 'session_id': 'logical-session', 'tool_call_id': 'platform-call'}
        def invoke(name, args):
            return native_runtime.execute(name, args, lambda final_args: model_tools.handle_function_call(
                name, final_args, **NATIVE_CALL_IDS,
                skip_tool_request_middleware=True, skip_tool_execution_middleware=True))
        for name in ('phone_task', 'mcp__phone__phone_task'):
            # Positive control: this spy is the dispatch boundary, not an unrelated mock.
            assert json.loads(invoke(name, {'goal': 'compare delivery options',
                'effect': {'kind': 'read', 'task_type': 'compare_delivery', 'requested': True}})) == {'status': 'started'}
            executor.assert_called_once()
            executor.reset_mock()
            authority.assert_called_once()
            authority.reset_mock()
            for legacy in (None, 0, 30):
                result = invoke(name, {'goal': 'owner task', 'pay_limit_yuan': legacy,
                    'payment_intent': 'pi-trusted-intent'})
                assert json.loads(result)['error'] == 'pay_limit_yuan 已取消：先调用 paios_payment(action=request)，再传 payment_intent'
                executor.assert_not_called()
        authority.assert_not_called()
        authority.side_effect = RuntimeError('private exception detail')
        result = invoke('phone_task', {'goal': 'owner task',
            'effect': {'kind': 'external', 'task_type': 'purchase_errand', 'requested': True}})
        assert json.loads(result)['error'] == 'PHONE_SOURCE_CHECK_FAILED: RuntimeError'
        assert 'private exception detail' not in result
        executor.assert_not_called()
        assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default') for _ in range(3)]
    finally:
        reset_hermes_home_override(token)


@pytest.mark.parametrize('name', ['phone_task', 'mcp__phone__phone_task'])
@pytest.mark.parametrize('effect_allowed,payment_source', [(False, True), (True, False), (True, 'unavailable'), (True, True)])
def test_I1_typed_effect_gate_never_substitutes_for_payment_intent(
        seam, monkeypatch, tmp_path, native_runtime, name, effect_allowed, payment_source):
    import model_tools
    from hermes_cli import lifecycle
    requests = []
    monkeypatch.setitem(sys.modules, seam.module.__name__ + '.cron', SimpleNamespace(register=lambda *args: None))
    monkeypatch.setattr(seam.module, 'PersonalAIOSProvider', lambda: seam.provider)
    seam.module.register(native_runtime.context)
    def authority(path, body):
        requests.append((path, body))
        if path.endswith('/effect-consent'):
            assert body['context'] == seam.platform.tool_context_response['context']
            return {'status': 'allowed' if effect_allowed else 'rejected'}
        if path.endswith('/phone-task-context'):
            assert body == {'context': seam.platform.tool_context_response['context']}
            return {'principal_id': 'trusted-owner', 'job_id': 'server-job', 'origin_processed_event_id': 'server-origin'}
        assert path.endswith('/payment-source')
        assert body == {'run_id': 'trusted-admission-run', 'intent_id': 'pi-request'}
        if payment_source == 'unavailable':
            raise TimeoutError('synthetic source unavailable')
        return {'allowed': payment_source, 'ride_allowed': True}
    monkeypatch.setattr(seam.provider, '_request', authority)
    dispatch = Mock(return_value=json.dumps({'status': 'started'}))
    monkeypatch.setattr(model_tools.registry, 'dispatch', dispatch)
    monkeypatch.setattr(lifecycle, 'invoke_hook', lambda *a, **k: [])
    token = set_hermes_home_override(tmp_path)
    try:
        seam.platform.tool_context_response['context'] = {
            'run_id': 'trusted-admission-run', 'session_id': 'logical-session', 'tool_call_id': 'platform-call'}
        args = {'goal': 'synthetic purchase',
            'effect': {'kind': 'external', 'task_type': 'purchase', 'requested': True},
            'payment_intent': 'pi-request', 'ride_ok': True, 'principal_id': 'forged-owner'}
        result = json.loads(native_runtime.execute(name, args, lambda final_args:
            model_tools.handle_function_call(name, final_args, **NATIVE_CALL_IDS,
                skip_tool_request_middleware=True, skip_tool_execution_middleware=True)))
        if effect_allowed and payment_source is True:
            assert result == {'status': 'started'}
            dispatch.assert_called_once()
            assert dispatch.call_args.args[1]['principal_id'] == 'trusted-owner'
        else:
            assert 'error' in result
            dispatch.assert_not_called()
        assert requests[0][0] == '/internal/hermes/effect-consent'
        assert len(requests) == (3 if effect_allowed else 1)
        expected_context_reads = 2 if effect_allowed else 1
        assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')] * expected_context_reads
    finally:
        reset_hermes_home_override(token)


def test_phone_task_result_reports_the_owner_approval_that_gated_it(seam, monkeypatch, tmp_path, native_runtime):
    import model_tools
    from hermes_cli import lifecycle
    monkeypatch.setitem(sys.modules, seam.module.__name__ + '.cron', SimpleNamespace(register=lambda *args: None))
    monkeypatch.setattr(seam.module, 'PersonalAIOSProvider', lambda: seam.provider)
    seam.module.register(native_runtime.context)
    approval = {'confirmation_id': 'a' * 64, 'choice': 'once', 'decided_by': 'trusted-owner',
                'decided_at': '2026-10-21T19:53:21.234Z', 'remembered': True, 'reused': True}
    def authority(path, body):
        if path.endswith('/effect-consent'):
            assert body['context'] == seam.platform.tool_context_response['context']
            return {'status': 'allowed', 'approval': approval}
        assert path.endswith('/phone-task-context')
        assert body == {'context': seam.platform.tool_context_response['context']}
        return {'principal_id': 'trusted-owner', 'job_id': 'server-job', 'origin_processed_event_id': 'server-origin'}
    monkeypatch.setattr(seam.provider, '_request', authority)
    # Native MCP results arrive as {"result": "<server JSON>"}.
    dispatch = Mock(return_value=json.dumps({'result': json.dumps({'status': 'started', 'job_id': 'server-job'})}))
    monkeypatch.setattr(model_tools.registry, 'dispatch', dispatch)
    monkeypatch.setattr(lifecycle, 'has_hook', lambda event: False)
    monkeypatch.setattr(lifecycle, 'invoke_hook', lambda *a, **k: [])
    token = set_hermes_home_override(tmp_path)
    try:
        seam.platform.tool_context_response['context'] = {
            'run_id': 'trusted-admission-run', 'session_id': 'logical-session', 'tool_call_id': 'platform-call'}
        effect = {'kind': 'send', 'recipient': 'wechat:fixture', 'task_type': 'send_file', 'requested': True}
        result = json.loads(native_runtime.execute('mcp__phone__phone_task', {'goal': 'send the file', 'effect': effect},
            lambda final_args: model_tools.handle_function_call('mcp__phone__phone_task', final_args,
                **NATIVE_CALL_IDS, skip_tool_request_middleware=True,
                skip_tool_execution_middleware=True)))
        assert json.loads(result['result']) == {'status': 'started', 'job_id': 'server-job'}
        assert result['approval'] == approval
        assert dispatch.call_args.args[1]['effect'] == {**effect, 'approval': approval}
        assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')] * 2
    finally:
        reset_hermes_home_override(token)


@pytest.mark.asyncio
async def test_native_vision_http_is_raw_and_cache_cleanup_owns_the_profile(tmp_path, monkeypatch, seam, native_runtime, schemas):
    """Exercise official vision staging/cleanup, including a competing service and provider error echo."""
    import asyncio
    import base64
    import signal
    import yaml
    from aiohttp import ClientSession, web
    from PIL import Image

    root = Path(__file__).parents[2]
    home = tmp_path / 'native-home'
    (home / 'plugins').mkdir(parents=True)
    (home / 'plugins/personal_aios').symlink_to(root / 'integrations/hermes/personal_aios')
    for relative in ('cache/vision/temp_image_crashed.img', 'temp_vision_images/temp_image_crashed.img'):
        orphan = home / relative
        orphan.parent.mkdir(parents=True)
        orphan.write_bytes(b'synthetic-crash-frame')
    key = 'synthetic-native-vision-test-key'
    (home / 'internal.key').write_text(key)
    entered, release = asyncio.Event(), asyncio.Event()
    calls, formal_captions, usage_facts = [], [], []
    provider_key = 'synthetic-private-vision-provider-key'
    service_token = 'synthetic-vision-authority-service-token'
    source_context = {'kind': 'capture', 'raw_ref': 'l5:' + 'a' * 64,
        'archive_revision': 'b' * 64, 'principal_id': 'owner', 'device_id': 'fixture-camera'}

    async def model_settings(request):
        assert request.headers.get('Authorization') == 'Bearer ' + service_token
        body = await request.json()
        if request.path.endswith('/credential'):
            assert body == {'environment_id': 'vision-fixture', 'profile': 'owner', 'revision': 1,
                            'handle': 'fixture-vision-key-v1'}
            return web.json_response({'key': provider_key})
        assert body['role'] == 'auxiliary.vision' and body['provider_id'] == 'fixture-vision-provider'
        assert body['source_context']['kind'] == 'capture'
        usage_facts.append(body)
        return web.json_response({'recorded': True})

    async def completion(request):
        assert request.headers.get('Authorization') == 'Bearer ' + provider_key
        body = await request.json()
        calls.append(body)
        if 'Echo failure?' in str(body['messages']):
            return web.json_response({'error': {'message': str(body['messages'])}}, status=400)
        if 'Unsupported caption?' in str(body['messages']):
            return web.json_response({'error': {'message': 'response_format json_object unsupported'}}, status=400)
        if 'Read label?' in str(body['messages']):
            await asyncio.sleep(11)
        entered.set()
        await release.wait()
        if 'response_format' in body:
            assert body['response_format'] == {'type': 'json_object'}
            assert body['model'] == 'fixture-vision'
            assert '"additionalProperties": false' in str(body['messages'])
        content = 'Visible label.' if 'Read label?' in str(body['messages']) else '{"caption":"A label","ocr":"HELLO"}'
        if 'Where is the key?' in str(body['messages']):
            content = 'The key is on the white desk.'
        if 'Invalid caption?' in str(body['messages']):
            content = '{"caption":42,"ocr":"HELLO"}'
        if 'Fenced caption?' in str(body['messages']):
            content = '```json\n{"caption":"A label","ocr":"HELLO"}\n```'
        if 'first-person scene' in str(body['messages']):
            formal_captions.append(body)
            content = json.dumps({'caption': '白色桌面上放着钥匙，一位来访者站在旁边', 'ocr': '会议室 301'}
                                 if len(formal_captions) == 1 else {'caption': 42, 'ocr': ''})
        return web.json_response({'id': 'fixture', 'object': 'chat.completion', 'model': 'fixture',
            'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': content}, 'finish_reason': 'stop'}]})

    async def tool_contracts(request):
        assert request.headers.get('Authorization') == 'Bearer ' + key
        return web.json_response(schemas)

    app = web.Application()
    app.router.add_post('/v1/chat/completions', completion)
    app.router.add_post('/internal/model-settings/credential', model_settings)
    app.router.add_post('/internal/model-settings/usage', model_settings)
    app.router.add_get('/internal/hermes/tool-contracts', tool_contracts)
    async def tool(request):
        body = await request.json()
        assert body['context'] == seam.platform.tool_context_response['context']
        async with ClientSession() as client:
            async with client.post(f'http://127.0.0.1:{native_port}/v1/paios/vision',
                headers={'Authorization': 'Bearer ' + key}, json={'image_url': image, 'prompt': body['args']['question'], 'source_context': source_context}) as response:
                assert response.status == 200
                return web.json_response(await response.text())
    app.router.add_post('/internal/hermes/tools/paios_visual_analyze', tool)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, '127.0.0.1', 0)
    await site.start()
    provider_port = site._server.sockets[0].getsockname()[1]
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        native_port = reservation.getsockname()[1]
    seam.allowed_loopback_ports.update({provider_port, native_port})
    base_url = f'http://127.0.0.1:{provider_port}/v1'
    route = {'provider': 'fixture-vision-provider', 'base_url': base_url, 'api_mode': 'chat_completions',
             'key_env': 'PAIOS_FIXTURE_VISION_KEY', 'context_length': 128000}
    unused = ('compression', 'skills_hub', 'approval', 'review', 'mcp', 'title_generation',
        'memory_query_rewrite', 'tts_audio_tags', 'triage_specifier', 'kanban_decomposer',
        'profile_describer', 'goal_judge', 'curator', 'monitor', 'background_review',
        'moa_reference', 'moa_aggregator', 'call_intent')
    projection = home / 'model-projection.json'
    projection.write_text(json.dumps({'environment_id': 'vision-fixture', 'profile': 'owner',
        'revision': 1, 'group': 'brain', 'configured': True,
        'credentials': [{'name': 'PAIOS_FIXTURE_VISION_KEY', 'handle': 'fixture-vision-key-v1'}],
        'config': {'model': {**route, 'default': 'fixture', 'request_overrides': {'max_tokens': 128}},
            'providers': {'fixture-vision-provider': {'api': base_url, 'transport': 'chat_completions', 'key_env': 'PAIOS_FIXTURE_VISION_KEY'}},
            'fallback_providers': [], 'delegation': {'enabled': False}, 'cron': {'enabled': False},
            'auxiliary': {**{name: {'enabled': False} for name in unused},
                'vision': {**route, 'enabled': True, 'role_id': 'auxiliary.vision', 'model': 'fixture-vision',
                    'extra_body': {'max_tokens': 128}, 'fallback_chain': []}}}}))
    (home / 'model-service.key').write_text(service_token)
    transport_spec = importlib.util.spec_from_file_location('vision_model_transport', root / 'integrations/hermes/personal_aios/model_transport.py')
    transport = importlib.util.module_from_spec(transport_spec)
    transport_spec.loader.exec_module(transport)
    (home / 'config.yaml').write_text(yaml.safe_dump(transport.projected_config({
        'memory': {'provider': 'personal_aios'}, 'plugins': {'enabled': ['personal_aios'], 'entries': {'personal_aios': {'allow_tool_override': True}}},
        'personal_aios': {'internal_base_url': f'http://127.0.0.1:{provider_port}', 'internal_key_file': str(home / 'internal.key')},
        'platforms': {'personal_aios': {'enabled': True}}}, projection)))
    hermes_root = Path(sys.modules['hermes_cli'].__file__).resolve().parents[1]
    env = {**os.environ, 'HERMES_HOME': str(home), 'API_SERVER_KEY': key, 'API_SERVER_HOST': '127.0.0.1',
        'API_SERVER_PORT': str(native_port), 'VISION_TOOLS_DEBUG': 'true', 'OPENAI_LOG': 'debug', 'PYTHONDONTWRITEBYTECODE': '1',
        'PYTHONPATH': str(hermes_root),
        'PAIOS_MODEL_SETTINGS_PROJECTION': str(projection),
        'PAIOS_MODEL_SETTINGS_SERVICE_URL': f'http://127.0.0.1:{provider_port}',
        'PAIOS_MODEL_SETTINGS_TOKEN_FILE': str(home / 'model-service.key')}
    command = [sys.executable, str(root / 'integrations/hermes/personal_aios/run_api.py')]
    with (home / 'service.log').open('w') as log:
        process = subprocess.Popen(command, env=env, stdout=log, stderr=log)
        try:
            async with ClientSession() as client:
                url = f'http://127.0.0.1:{native_port}'
                # Match Compose's native API startup period before measuring vision requests.
                async with asyncio.timeout(30):
                    while True:
                        assert process.poll() is None, (home / 'service.log').read_text()
                        try:
                            async with client.get(url + '/health') as response:
                                assert response.status == 200
                                break
                        except OSError:
                            await asyncio.sleep(.05)
                assert not any(home.rglob('temp_image_crashed.img'))
                buf = BytesIO()
                Image.new('RGB', (64, 64), 'white').save(buf, format='JPEG')
                image = 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode()

                schema = {'type': 'object', 'additionalProperties': False, 'required': ['caption', 'ocr'],
                    'properties': {'caption': {'type': 'string', 'pattern': r'\S', 'maxLength': 8000},
                                   'ocr': {'type': 'string', 'maxLength': 16000}}}
                async def analyze(prompt, structured=False):
                    async with client.post(url + '/v1/paios/vision', headers={'Authorization': 'Bearer ' + key},
                                           json={'image_url': image, 'prompt': prompt, 'source_context': source_context,
                                                 **({'response_schema': schema} if structured else {})}) as response:
                        return response.status, await response.text()

                work = asyncio.create_task(analyze('Return caption and ocr JSON'))
                try:
                    await asyncio.wait_for(entered.wait(), 15)
                except TimeoutError:
                    if work.done():
                        raise AssertionError(await work)
                    raise
                active = list((home / 'cache/vision').glob('temp_image_*'))
                assert active
                contender = subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                output, _ = await asyncio.to_thread(contender.communicate, timeout=15)
                assert contender.returncode != 0 and b'BlockingIOError' in output
                assert all(path.exists() for path in active), 'competing startup must not delete active workers'
                release.set()
                assert await work == (200, '{"caption":"A label","ocr":"HELLO"}')
                status, caption = await analyze('Return caption and ocr JSON', True)
                assert status == 200 and json.loads(caption) == {'caption': 'A label', 'ocr': 'HELLO'}
                assert calls[-1]['response_format'] == {'type': 'json_object'}
                for prompt in ('Invalid caption?', 'Fenced caption?'):
                    assert await analyze(prompt, True) == (502, 'invalid structured visual response')
                before = len(calls)
                assert await analyze('Unsupported caption?', True) == (502, 'structured visual analysis failed')
                assert len(calls) == before + 1, 'unsupported JSON mode cannot retry without the format or switch models'
                assert calls[-1]['response_format'] == {'type': 'json_object'}
                assert await analyze('Invalid caption?') == (200, '{"caption":42,"ocr":"HELLO"}')
                spec = importlib.util.spec_from_file_location('slow_vision_provider', root / 'integrations/hermes/personal_aios/__init__.py')
                module = importlib.util.module_from_spec(spec)
                monkeypatch.setitem(sys.modules, spec.name, module)
                spec.loader.exec_module(module)
                token = set_hermes_home_override(home)
                try:
                    provider = module.PersonalAIOSProvider()
                finally:
                    reset_hermes_home_override(token)
                seam.attach_platform(provider)
                seam.platform.tool_context_response['context'] = {
                    'run_id': 'vision-platform-run', 'session_id': 'vision-logical-session',
                    'tool_call_id': 'vision-platform-call'}
                answer = await native_runtime.execute('paios_visual_analyze', {'question': 'Read label?'},
                    lambda native_args: asyncio.create_task(asyncio.to_thread(
                        provider.handle_tool_call, 'paios_visual_analyze', native_args)))
                assert json.loads(answer) == 'Visible label.'
                assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]
                assert (await analyze('Echo failure?'))[0] == 502
                assert not list((home / 'cache/vision').glob('temp_image_*'))
                assert not list((home / 'logs').glob('vision_tools_debug_*.json'))
                assert not [path for path in home.rglob('*') if path.is_file() and image.encode() in path.read_bytes()]
                assert len(calls) == 8
                # Continuous producer/API -> formal camera -> durable person proof.
                proof = await asyncio.to_thread(subprocess.run,
                    ['node', '--test', '--test-reporter=spec',
                     '01-product-half-finished/backend/services/personal-aios-integration/tests/structured-vision-formal.test.ts'],
                    cwd=root, env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1',
                        'PAIOS_VISION_PYTHON': os.environ.get('PAIOS_VISION_PYTHON', sys.executable),
                        'PAIOS_STRUCTURED_VISION_TEST_URL': url, 'PAIOS_STRUCTURED_VISION_TEST_TOKEN': key,
                        'PAIOS_VISION_SOURCE_CONTEXT': json.dumps(source_context)},
                    capture_output=True, text=True, timeout=45)
                assert proof.returncode == 0, proof.stdout + proof.stderr
                assert len(formal_captions) == 2
                assert all(call['model'] == 'fixture-vision' for call in calls)
                assert any(fact['phase'] == 'started' for fact in usage_facts)
                assert any(fact['phase'] == 'terminal' for fact in usage_facts)
                assert provider_key not in (home / 'service.log').read_text()
                assert provider_key not in (home / 'config.yaml').read_text()
        finally:
            release.set()
            process.send_signal(signal.SIGTERM)
            await asyncio.to_thread(process.wait, 20)
            await runner.cleanup()


@pytest.mark.parametrize('stage', ['phone-task-context', 'payment-source'])
@pytest.mark.parametrize('name', ['phone_task', 'mcp__phone__phone_task'])
def test_phone_execution_keeps_typed_server_errors(seam, monkeypatch, phone_source_execution, stage, name):
    calls = []
    def request(path, body):
        calls.append(path)
        if path.endswith('/' + stage):
            raise HTTPError('http://127.0.0.1', 403, 'private detail', {},
                BytesIO(b'{"error_code":"OWNER_REQUEST_REQUIRED","detail":"private detail"}'))
        return {'principal_id': 'trusted-owner', 'job_id': 'server-job', 'origin_processed_event_id': 'server-origin'}
    monkeypatch.setattr(seam.provider, '_request', request)
    seam.platform.tool_context_response['context'] = {
        'run_id': 'platform-run', 'session_id': 'logical-session', 'tool_call_id': 'platform-call'}
    result = phone_source_execution(name, {'payment_intent': 'pi-request'})
    assert json.loads(result) == {'error': 'OWNER_REQUEST_REQUIRED', 'error_code': 'OWNER_REQUEST_REQUIRED',
                                  'http_status': 403}
    assert 'private detail' not in result
    assert calls == (['/internal/hermes/phone-task-context']
        if stage == 'phone-task-context' else [
            '/internal/hermes/phone-task-context', '/internal/hermes/payment-source'])
    assert seam.platform_calls == [('tool-context', NATIVE_CALL_IDS, 'default')]


def test_profile_prefetch_forwards_each_turn_and_uses_platform_context(seam):
    seam.platform.prefetch_responses = [
        {'context': '原始偏好'}, {'context': '已纠正的偏好'}, {'context': '已纠正的偏好'},
        {'context': ''}, {'context': ''}, {'context': ''}, {'context': ''}]
    assert seam.provider.prefetch('query', session_id='session-host') == '原始偏好'
    assert seam.provider.prefetch('query', session_id='session-host') == '已纠正的偏好'
    current = seam.provider.prefetch('query', session_id='session-host')
    assert '原始偏好' not in current
    # Empty responses are returned by the platform. The provider does not infer a local scope.
    for _ in range(4):
        assert seam.provider.prefetch('query', session_id='session-host') == ''
    assert seam.platform_calls == [
        ('prefetch', {'session_id': 'session-host', 'input': 'query'}, 'default') for _ in range(7)]


def _contract_pin_tool(name, description):
    return {"type": "function", "function": {"name": name, "description": description,
        "parameters": {"type": "object", "properties": {"continuity_ref": {
            "type": "string", "description": description}}, "required": []}}}


def _contract_pin_agent(monkeypatch, definitions, provider_schemas):
    from tools import mcp_tool_agent as owner
    from tools import registry as registry_mod

    manager = MemoryManager()
    manager.add_provider(SimpleNamespace(name="private-external",
        get_tool_schemas=lambda: copy.deepcopy(provider_schemas)))
    monkeypatch.setattr(owner, "tool_pin_version", lambda: "same-code")
    monkeypatch.setattr(registry_mod.registry, "get_all_entries", lambda: [SimpleNamespace(name="read_file")])
    return SimpleNamespace(tools=copy.deepcopy(definitions), _memory_manager=manager,
        valid_tool_names={t["function"]["name"] for t in definitions}, enabled_toolsets=None,
        disabled_toolsets=None, side_agent=False, _session_db=None)

@pytest.mark.parametrize("persist_fails", [False, True])
def test_official_repin_resume_and_transport_sdk_keep_current_external_contract(monkeypatch, tmp_path, persist_fails, schemas):
    import httpx
    from openai import OpenAI
    from openai._models import FinalRequestOptions
    from agent.transports.chat_completions import ChatCompletionsTransport
    from hermes_state import SessionDB
    from tools import mcp_tool_agent as owner

    fresh = {"type": "function", "function": next(t for t in schemas if t["name"] == "paios_open_reply")}
    old = copy.deepcopy(fresh)
    del old["function"]["parameters"]["properties"]["continuity_ref"]["description"]
    core = _contract_pin_tool("read_file", "stable core")
    a = _contract_pin_agent(monkeypatch, [fresh, core], [fresh["function"]])
    with SessionDB(db_path=tmp_path / "state.db") as db:
        db.create_session("isolated-resume", source="test")
        a._session_db, a.session_id, a.tools = db, "isolated-resume", [old, core]
        owner.persist_agent_tool_names(a)
        old_pin = db.get_session(a.session_id)["tool_names"]
        a.tools = [fresh, core]
        original_pin = copy.deepcopy(json.loads(old_pin))
        if persist_fails:
            monkeypatch.setattr(db, "update_session_tool_names", lambda *args: (_ for _ in ()).throw(OSError("controlled persist failure")))
        from agent.conversation_loop import _restore_pinned_tools
        _restore_pinned_tools(a, {"tool_names": old_pin})
        assert a.tools == [fresh, core]
        assert original_pin == json.loads(old_pin)
        stored = json.loads(db.get_session(a.session_id)["tool_names"])
        assert stored["tools"] == ([old, core] if persist_fails else [fresh, core])
        # A second fresh agent reuses current schema even if the first persistence failed.
        resumed = _contract_pin_agent(monkeypatch, [fresh, core], [fresh["function"]])
        owner.restore_agent_tool_prefix(resumed, stored)
        assert resumed.tools == [fresh, core]
        kwargs = ChatCompletionsTransport().build_kwargs(model="mimo-v2.6-pro",
            messages=[{"role": "user", "content": "synthetic transport fixture"}], tools=resumed.tools,
            max_tokens=2048, is_custom_provider=True, base_url="https://api.xiaomimimo.com/v1")
        def deny_send(request):
            pytest.fail("HTTP send is outside this test")
        with OpenAI(api_key="synthetic-test-only", base_url="https://api.xiaomimimo.com/v1",
                    http_client=httpx.Client(transport=httpx.MockTransport(deny_send))) as client:
            request = client._build_request(FinalRequestOptions.construct(
                method="post", url="/chat/completions", json_data=kwargs))
            body = json.loads(request.content)
        assert body["tools"] == [fresh, core]
        assert body["tools"][0]["function"]["parameters"]["properties"]["continuity_ref"]["description"] == fresh["function"]["parameters"]["properties"]["continuity_ref"]["description"]

