"""The native lifecycle delegates package state to one platform authority."""
import importlib.util
import json
from pathlib import Path
import sys
import subprocess
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('package_lifecycle', ROOT / 'integrations/hermes/personal_aios/tool_lifecycle.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def test_package_lifecycle_uses_registry_candidates_and_no_native_skill_state():
    calls, candidate = [], 'a' * 64
    def request(action, body):
        calls.append((action, body))
        return {'success': True, 'candidate_id': candidate}
    lifecycle = module.ToolLifecycle(None, registry=request)
    staged = lifecycle.stage('sample', {'plugin.json': '{}'})
    assert staged['pending_id'] == candidate and not staged['promoted']
    lifecycle.test(candidate)
    lifecycle.promote(candidate)
    lifecycle.monitor('sample')
    lifecycle.status('sample')
    lifecycle.revert()
    assert [action for action, body in calls] == ['check', 'check', 'publish', 'monitor', 'status', 'rollback']
    assert calls[-1][1] == {'name': ''}
    with pytest.raises(ValueError, match='platform registry'):
        module.ToolLifecycle(None).stage('sample', {'plugin.json': '{}'})


def test_bound_workshop_build_publishes_and_rolls_back_via_same_registry(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import workshop, call_context
    handlers, calls = {}, []
    candidate = 'b' * 64
    def request(action, body):
        calls.append((action, body))
        return {'success': True, 'candidate_id': candidate, 'files': {}}
    def dispatch(name, args):
        assert name == 'mcp__platform_ts__paios_capability_registry'
        data = request(args['action'], {key: value for key, value in args.items() if key != 'action'})
        receipt = {'status': {'state': 'succeeded'}, 'content': [{'text': json.dumps({'data': data})}]}
        return json.dumps({'result': 'ok', 'structuredContent': receipt})
    monkeypatch.setattr(call_context, 'dispatch_nested_tool', dispatch)
    provider = SimpleNamespace()
    monkeypatch.setenv('PAIOS_BUILDER_URL', 'https://builder.invalid')
    paths = []
    def build(path, *args):
        paths.append(path)
        return {'name': 'sample', 'files': {'plugin.json': '{}'}, 'run_id': 'builder'}
    monkeypatch.setattr(workshop, 'builder_request', build)
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, fn: handlers.update({name: fn})),
                      provider, registry=workshop.registry_call)
    assert json.loads(handlers['capability_find']({'query': 'sample'}))['success']
    hub = handlers['skills_hub']
    assert json.loads(hub({'action': 'build', 'name': 'sample', 'value': 'Build sample'}))['pending_id'] == candidate
    assert json.loads(hub({'action': 'test', 'value': candidate}))['success']
    assert json.loads(hub({'action': 'promote', 'value': candidate}))['success']
    assert json.loads(hub({'action': 'revert', 'value': ''}))['success']
    assert [action for action, body in calls] == ['find', 'status', 'check', 'check', 'publish', 'rollback']
    assert paths == ['/capability-build']


def test_capability_export_requires_the_standard_package(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import workshop_builder
    monkeypatch.setattr(module, 'package_budget', lambda *args: {})
    (tmp_path / 'SKILL.md').write_text('---\nname: sample\nadapter_modules: []\n---\n')
    with pytest.raises(ValueError, match='standard capability package'):
        workshop_builder.export_tool('sample', tmp_path, capability=True)


def test_registration_bridge_gets_evidence_from_the_trusted_worker(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import workshop_sandbox
    import tools.terminal_tool as terminal
    template = ROOT / 'capability/templates/yimi-capability-template'
    files = {path.relative_to(template).as_posix(): path.read_text() for path in template.rglob('*') if path.is_file()}
    calls = []
    def execute(command, **kwargs):
        calls.append(command)
        assert command == 'python3 /opt/yimi/registration/runner.py --files'
        result = subprocess.run([sys.executable, str(ROOT /
            '01-product-half-finished/backend/services/personal-aios-integration/src/capability/registry/runner.py'), '--files'],
            input=kwargs['stdin_data'], capture_output=True, text=True, timeout=30)
        return {'returncode': result.returncode, 'output': result.stdout}
    monkeypatch.setattr(terminal, 'ensure_task_env', lambda task: SimpleNamespace(execute=execute))
    monkeypatch.setattr(terminal, '_evict_environment_for_task', lambda task: None)
    result = workshop_sandbox.check_capability(files)
    assert result['success'] and len(result['cases']) == 2
    assert all(not row['network'] and not row['writes'] for row in result['cases'])
    with pytest.raises(ValueError, match='portable'):
        workshop_sandbox.check_capability({**files, '../escape': 'not executed'})
    assert len(calls) == 1


def test_standard_package_editor_is_confined_to_the_build_draft(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios.workshop_capability import draft_files
    from hermes_cli import config
    import hermes_constants
    terminal = {'backend': 'yimi-workshop', 'owner_out': False}
    monkeypatch.setattr(config, 'load_config', lambda: {'terminal': dict(terminal)})
    monkeypatch.setattr(hermes_constants, 'get_hermes_home', lambda: tmp_path / 'workshop')
    files = {'plugin.json': '{}', 'server/server.py': '# package code\n'}
    assert draft_files('fixture', files)['success']
    read = draft_files('fixture')['files']
    assert read['plugin.json'] == '{}' and 'SKILL.md' in read
    draft_files('fixture', {'server/server.py': '# updated\n'})
    assert draft_files('fixture')['files']['plugin.json'] == '{}'
    with pytest.raises(ValueError, match='Invalid draft'):
        draft_files('fixture', {'../outside': 'no'})
    assert not (tmp_path / 'outside').exists()
    terminal.update(backend='local', owner_out=True)
    with pytest.raises(ValueError, match='isolated build'):
        draft_files('fixture', files)


def test_builder_config_and_package_request_use_env_authority(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import capability_packages, workshop
    for var in ('PAIOS_BUILDER_URL', 'PAIOS_BUILDER_TOKEN_FILE', 'PAIOS_BUILDER_CA_FILE'):
        monkeypatch.delenv(var, raising=False)
    assert workshop.builder_config() == {
        'builder_url': None,
        'builder_token_file': '/run/secrets/workshop-builder.key',
        'builder_ca_file': '/run/secrets/workshop-builder.crt',
    }
    monkeypatch.setenv('PAIOS_BUILDER_URL', 'https://builder.invalid:18664')
    monkeypatch.setenv('PAIOS_BUILDER_TOKEN_FILE', '/tmp/custom.key')
    monkeypatch.setenv('PAIOS_BUILDER_CA_FILE', '/tmp/custom.crt')
    assert workshop.builder_config() == {
        'builder_url': 'https://builder.invalid:18664',
        'builder_token_file': '/tmp/custom.key',
        'builder_ca_file': '/tmp/custom.crt',
    }
    calls = []
    monkeypatch.setattr(workshop, 'builder_request', lambda path, body, config=None, timeout=660:
                        calls.append((path, body, config)) or {'ok': True})
    assert capability_packages.request('/capability-check', {'files': {}}) == {'ok': True}
    assert calls == [('/capability-check', {'files': {}}, None)]


@pytest.mark.parametrize('with_registry', [True, False])
def test_repair_and_build_return_builder_not_configured_before_origin_or_admission(monkeypatch, with_registry):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    import personal_aios
    from personal_aios import call_context, workshop
    monkeypatch.delenv('PAIOS_BUILDER_URL', raising=False)
    admitted, context_reads, registry_calls, requests = [], [], [], []
    monkeypatch.setattr(personal_aios, 'require_new_task', lambda role: admitted.append(role))
    monkeypatch.setattr(call_context, 'tool_context', lambda provider: context_reads.append(provider) or {})
    monkeypatch.setattr(workshop, 'builder_request', lambda *args, **kwargs: requests.append(args))
    handlers = {}
    registry = (lambda action, body: registry_calls.append((action, body)) or {}) if with_registry else None
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, fn: handlers.update({name: fn})),
                      SimpleNamespace(), registry=registry)
    hub = handlers['skills_hub']
    expected = {'success': False, 'error_code': 'builder_not_configured', 'error': '还没有配置构建机'}
    assert json.loads(hub({'action': 'repair', 'value': 'Fix a product defect'})) == expected
    assert json.loads(hub({'action': 'build', 'name': 'sample', 'value': 'Build sample'})) == expected
    assert admitted == [] and context_reads == [] and registry_calls == [] and requests == []


def test_skills_hub_search_uses_hermes_index_timeout_and_structured_results(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import workshop, workshop_capability
    calls = []
    router = ['official', 'hermes-index']
    def meta(name, trust, idx=0):
        return SimpleNamespace(name=name, identifier=f'id/{name}-{idx}', source='hermes-index',
                               trust_level=trust, description=f'desc {name}')
    ranked = [meta(f'comm-{i}', 'community', i) for i in range(11)] + [meta('official-a', 'builtin'), meta('trusted-a', 'trusted')]
    state = {'results': ranked, 'timed_out': [], 'raise': None}
    def parallel_search_sources(sources, *, query='', source_filter='all', overall_timeout=30, **kwargs):
        calls.append((sources, query, source_filter, overall_timeout))
        if state['raise']:
            raise state['raise']
        return list(state['results']), {}, list(state['timed_out'])
    fake_hub = SimpleNamespace(
        create_source_router=lambda auth=None: router,
        parallel_search_sources=parallel_search_sources,
        _dedupe_by_trust=lambda items: list(items),
        TRUST_RANK={'builtin': 3, 'trusted': 2, 'community': 1},
    )
    monkeypatch.setitem(sys.modules, 'tools.skills_hub_search', fake_hub)
    found = workshop_capability.local_discovery('weather', 'hermes_hub')
    assert calls == [(router, 'weather', 'hermes-index', 10)]
    assert len(found['matches']) == 10
    assert [row['name'] for row in found['matches'][:2]] == ['official-a', 'trusted-a']
    assert set(found['matches'][0]) == {'name', 'identifier', 'source', 'trust_level', 'description'}
    assert workshop.local_hub('search', 'weather') == found
    state.update(results=[], timed_out=['hermes-index'])
    assert workshop_capability.local_discovery('weather', 'hermes_hub') == {'error': 'discovery_timeout'}
    state.update(results=[meta('official-a', 'builtin')], timed_out=['hermes-index'])
    assert [row['name'] for row in workshop_capability.local_discovery('weather', 'hermes_hub')['matches']] == ['official-a']
    state.update(results=[], timed_out=[], **{'raise': RuntimeError('hub down')})
    assert workshop_capability.local_discovery('weather', 'hermes_hub') == {'error': 'discovery_unavailable'}


def test_official_mcp_discovery_extracts_english_keywords_dedupes_and_bounds_budget(monkeypatch):
    import io
    from urllib.error import URLError
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import workshop_capability
    seen_urls = []
    class Response(io.BytesIO):
        def __enter__(self): return self
        def __exit__(self, *args): self.close()
    def fake_urlopen(url, timeout=None):
        seen_urls.append((url, timeout))
        if 'search=forecast' in url:
            raise URLError('transient failure')
        if 'search=weather' in url:
            payload = {'servers': [
                {'server': {'name': 'ai.precip/weather', 'version': '1.0.0'}},
                {'server': {'name': 'io.example/weather-a', 'version': '1.0.0'}},
            ]}
        else:
            payload = {'servers': [
                {'server': {'name': 'ai.precip/weather', 'version': '2.0.0'}},
                {'server': {'name': 'io.example/mcp-server', 'version': '1.0.0'}},
            ]}
        return Response(json.dumps(payload).encode())
    monkeypatch.setattr(workshop_capability, 'urlopen', fake_urlopen)
    assert workshop_capability.local_discovery('帮我找天气工具', 'official_mcp') == {'error': 'no_english_keywords'}
    assert seen_urls == []
    found = workshop_capability.local_discovery('帮我找 weather forecast WEATHER mcp-server ignored', 'official_mcp')
    assert [url for url, _ in seen_urls] == [
        'https://registry.modelcontextprotocol.io/v0.1/servers?search=weather&version=latest&limit=10',
        'https://registry.modelcontextprotocol.io/v0.1/servers?search=forecast&version=latest&limit=10',
        'https://registry.modelcontextprotocol.io/v0.1/servers?search=mcp-server&version=latest&limit=10',
    ]
    assert all(0 < timeout <= 10.0 for _, timeout in seen_urls)
    assert [row['server']['name'] for row in found['matches']] == [
        'ai.precip/weather', 'io.example/weather-a', 'io.example/mcp-server']
    assert found['matches'][0]['server']['version'] == '1.0.0'
    # All words failing returns discovery_unavailable.
    monkeypatch.setattr(workshop_capability, 'urlopen', lambda url, timeout=None: (_ for _ in ()).throw(URLError('down')))
    assert workshop_capability.local_discovery('weather forecast', 'official_mcp') == {'error': 'discovery_unavailable'}
    # Shared 10 s budget exhaustion returns discovery_timeout without running later keywords.
    clock = iter([100.0, 100.0, 111.0])
    timeouts = []
    def slow_urlopen(url, timeout=None):
        timeouts.append(timeout)
        raise URLError(TimeoutError('timed out'))
    monkeypatch.setattr(workshop_capability.time, 'monotonic', lambda: next(clock))
    monkeypatch.setattr(workshop_capability, 'urlopen', slow_urlopen)
    assert workshop_capability.local_discovery('weather forecast', 'official_mcp') == {'error': 'discovery_timeout'}
    assert timeouts == [10.0]
    # Unfiltered local_discovery uses the same per-source matches/error shape.
    monkeypatch.setattr(workshop_capability, 'search_hermes_hub', lambda q: {'matches': [{'name': 'skill-a'}]})
    monkeypatch.setattr(workshop_capability, 'search_official_mcp', lambda q: {'error': 'no_english_keywords'})
    assert workshop_capability.local_discovery('天气') == {'results': [
        {'source': 'installed', 'matches': [], 'scope': 'isolated_builder'},
        {'source': 'hermes_hub', 'matches': [{'name': 'skill-a'}]},
        {'source': 'official_mcp', 'error': 'no_english_keywords'},
    ]}


def test_capability_find_returns_structured_failure_for_refused_and_failed_registry_calls(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import call_context, workshop
    schemas, handlers = {}, {}
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, fn:
                                      (schemas.update({name: schema}), handlers.update({name: fn}))),
                      SimpleNamespace(), registry=workshop.registry_call)
    assert 'English' in schemas['capability_find']['description']
    find = handlers['capability_find']
    monkeypatch.setattr(call_context, 'dispatch_nested_tool',
                        lambda name, args: json.dumps({'error': '这项执行工具须由原生子任务调用。'}))
    assert json.loads(find({'query': 'weather'})) == {
        'success': False, 'error_code': 'registry_call_refused', 'error': '这项执行工具须由原生子任务调用。'}
    failed_receipt = {'status': {'state': 'failed', 'reason_code': 'query_invalid'}, 'content': [{'text': '{}'}]}
    monkeypatch.setattr(call_context, 'dispatch_nested_tool',
                        lambda name, args: json.dumps({'result': 'err', 'structuredContent': failed_receipt}))
    assert json.loads(find({'query': ' '})) == {
        'success': False, 'error_code': 'query_invalid', 'error': 'query_invalid'}
    unknown_receipt = {'status': {'state': 'unknown', 'reason_code': 'CAPABILITY_CALLBACK_UNCERTAIN'},
                       'unknowns': [{'about': '执行结果', 'why': '工具回调未证明最终执行结果'}],
                       'content': [{'text': '{}'}]}
    monkeypatch.setattr(call_context, 'dispatch_nested_tool',
                        lambda name, args: json.dumps({'result': 'err', 'structuredContent': unknown_receipt}))
    assert json.loads(find({'query': 'weather'})) == {
        'success': False, 'error_code': 'CAPABILITY_CALLBACK_UNCERTAIN', 'error': '工具回调未证明最终执行结果'}
