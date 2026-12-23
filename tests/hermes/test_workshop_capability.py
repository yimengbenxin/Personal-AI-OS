"""The native lifecycle delegates package state to one platform authority."""
import importlib.util
import json
import os
import runpy
from pathlib import Path
import sys
import subprocess
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
REGISTRY = ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src/capability/registry'
TEMPLATE = ROOT / 'capability/templates/yimi-capability-template'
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


def test_existing_candidate_publishes_and_rolls_back_via_same_registry(monkeypatch):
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
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, fn: handlers.update({name: fn})),
                      provider, registry=workshop.registry_call)
    assert json.loads(handlers['capability_find']({'query': 'sample'}))['success']
    hub = handlers['skills_hub']
    assert json.loads(hub({'action': 'build', 'name': 'sample', 'value': 'Build sample'}))['error_code'] == 'native_coding_enabled'
    assert json.loads(hub({'action': 'test', 'value': candidate}))['success']
    assert json.loads(hub({'action': 'promote', 'value': candidate}))['success']
    assert json.loads(hub({'action': 'revert', 'value': ''}))['success']
    assert [action for action, body in calls] == ['find', 'check', 'publish', 'rollback']


def test_capability_export_requires_the_standard_package(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from personal_aios import workshop_builder
    monkeypatch.setattr(module, 'package_budget', lambda *args: {})
    (tmp_path / 'SKILL.md').write_text('---\nname: sample\nadapter_modules: []\n---\n')
    with pytest.raises(ValueError, match='standard capability package'):
        workshop_builder.export_tool('sample', tmp_path, capability=True)


def test_privileged_runner_requires_drop_and_uses_native_namespaces(monkeypatch, tmp_path):
    run = runpy.run_path(str(REGISTRY / 'runner.py'))['run']
    monkeypatch.setattr(os, 'geteuid', lambda: 0)
    for uid, gid in [(None, None), (20001, None), (0, 10001), (20001, -1)]:
        with pytest.raises(ValueError, match='privileged_sandbox_drop_uid_required'):
            run(tmp_path, ['python3'], [], drop_uid=uid, drop_gid=gid)

    def launch(argv, **kwargs):
        assert argv[:7] == ['unshare', '--net', '--mount', '--pid', '--fork', '--kill-child', '--mount-proc']
        assert argv[-4:] == ['--drop-uid', '20001', '--drop-gid', '10001']
        raise OSError('launch intercepted')

    monkeypatch.setattr(subprocess, 'Popen', launch)
    with pytest.raises(OSError, match='launch intercepted'):
        run(tmp_path, ['python3'], [], drop_uid=20001, drop_gid=10001)


def test_registration_and_invocation_reject_escaping_paths(tmp_path):
    runner = runpy.run_path(str(REGISTRY / 'runner.py'))
    manifest = json.loads((TEMPLATE / 'plugin.json').read_text())
    tests = manifest['extensions']['ai.yimi.capability']['tests']
    tests['contract'] = '../outside'
    (tmp_path / 'plugin.json').write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match='package_path_invalid'):
        runner['check'](tmp_path, native_validation=False)
    tests['contract'] = 'contract.yaml'
    (tmp_path / 'plugin.json').write_text(json.dumps(manifest))
    (tmp_path / 'contract.yaml').write_bytes((TEMPLATE / 'tests/contract.yaml').read_bytes())
    (tmp_path / 'escape').symlink_to(tmp_path.parent / 'outside')
    for entry in ('escape', '/outside'):
        (tmp_path / 'mcp.json').write_text(json.dumps({'mcpServers': {
            'capability': {'command': 'python3', 'args': [entry]}}}))
        with pytest.raises(ValueError, match='package_path_invalid'):
            runner['check'](tmp_path, native_validation=False)
        with pytest.raises(ValueError, match='package_path_invalid'):
            runner['invoke'](tmp_path, {'method': 'tools/list'})


def test_privilege_drop_precedes_seccomp_and_tracer_restores_identity(monkeypatch):
    trace = runpy.run_path(str(REGISTRY / 'trace.py'))
    events = []
    def library(name, **kwargs):
        if name == 'libseccomp.so.2':
            raise OSError('seccomp reached')
        return SimpleNamespace(prctl=lambda op, arg, *_: events.append((op, arg)))
    monkeypatch.setattr(trace['ctypes'], 'CDLL', library)
    for name in ('setgroups', 'setgid', 'setuid', 'setegid', 'seteuid'):
        monkeypatch.setattr(os, name, lambda value, key=name: events.append((key, value)))
    monkeypatch.setattr(os, 'getuid', lambda: 20001)
    monkeypatch.setattr(os, 'geteuid', iter([0, 20001]).__next__)
    monkeypatch.setattr(os, 'getgid', lambda: 10001)
    monkeypatch.setattr(os, 'getegid', lambda: 10001)
    with pytest.raises(OSError, match='seccomp reached'):
        trace['drop_privileges'](20001, 10001)
    assert events == [(24, cap) for cap in range(41)] + [
        ('setgroups', []), ('setgid', 10001), ('setuid', 20001), (38, 1)]

    def readlink(path):
        events.append(path)
        return 'pipe:[42]'
    events.clear()
    monkeypatch.setattr(os, 'readlink', readlink)
    assert trace['_read_fd_link'](12, 4, 20001, 10001) == 'pipe:[42]'
    assert events == [('setegid', 10001), ('seteuid', 20001), '/proc/12/fd/4', ('seteuid', 0), ('setegid', 0)]


@pytest.fixture
def sandbox(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes'))
    from hermes_cli import config
    from personal_aios import workshop_sandbox
    terminal = {'ssh_host': 'builder.invalid', 'ssh_user': 'root', 'ssh_key': 'fixture'}
    monkeypatch.setattr(config, 'load_config', lambda: {'terminal': terminal})
    return workshop_sandbox


def test_registration_bridge_gets_evidence_from_the_trusted_worker(sandbox, monkeypatch):
    from personal_aios.capability_packages import request
    monkeypatch.delenv('PAIOS_BUILDER_URL', raising=False)
    files = {path.relative_to(TEMPLATE).as_posix(): path.read_text() for path in TEMPLATE.rglob('*') if path.is_file()}
    calls, run = [], subprocess.run
    def ssh(argv, **kwargs):
        assert argv[0] == 'ssh' and argv[-2] == 'root@builder.invalid'
        assert argv[argv.index('-i') + 1] == 'capability_ed25519'
        calls.append((argv[-1], kwargs['timeout']))
        mode = {'workshop-scope capability-check': '--files', 'workshop-scope capability-invoke': '--invoke-files'}
        drop = ['--drop-uid', '20001', '--drop-gid', '10001'] if os.geteuid() == 0 else []
        return run([sys.executable, str(REGISTRY / 'runner.py'), mode[argv[-1]], *drop], **kwargs)
    monkeypatch.setattr(subprocess, 'run', ssh)
    result = request('/capability-check', files)
    assert result['success'] and len(result['cases']) == 2
    assert all(not row['network'] and not row['writes'] for row in result['cases'])
    with pytest.raises(ValueError, match='portable'):
        sandbox.check_capability({**files, '../escape': 'not executed'})
    # An observe tool may use IPC without a filesystem write.
    files['server/server.py'] = "import os\nos.write(os.pipe()[1], b'x')\n" + files['server/server.py']
    response = request('/capability-invoke', {'files': files, 'call': {'method': 'tools/call', 'params': {'name': 'sample'}}})
    assert response['result']['structuredContent']['status']['state'] == 'succeeded'
    assert calls == [('workshop-scope capability-check', 300), ('workshop-scope capability-invoke', 120)]


@pytest.mark.parametrize('code', [1, 0, 'timeout'])
def test_sandbox_failure_logs_only_bounded_diagnostics(sandbox, monkeypatch, caplog, code):
    output = b'Permission denied sk-synthetic_canary_test synthetic_credential_test token=private ' + b'x' * 500
    def ssh(argv, **kwargs):
        if code == 'timeout':
            raise subprocess.TimeoutExpired(argv, kwargs['timeout'], stderr=output)
        return subprocess.CompletedProcess(argv, code, stdout=output, stderr=b'')
    monkeypatch.setattr(subprocess, 'run', ssh)
    with pytest.raises(sandbox.BuilderRefusal, match='Capability execution sandbox failed'):
        sandbox.invoke_capability({'files': {'plugin.json': '{}'}, 'call': {'method': 'tools/list'}})
    warning = caplog.records[-1].getMessage()
    assert f'returncode={code}' in warning and 'Permission denied' in warning
    assert len(warning) <= 240 and 'synthetic' not in warning and 'private' not in warning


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
    for var in ('PAIOS_BUILDER_URL', 'PAIOS_BUILDER_TOKEN_FILE'):
        monkeypatch.delenv(var, raising=False)
    assert workshop.builder_config() == {
        'builder_url': None,
        'builder_token_file': '/run/builder-credentials/workshop-builder.key',
    }
    monkeypatch.setenv('PAIOS_BUILDER_URL', 'http://127.0.0.1:18664')
    monkeypatch.setenv('PAIOS_BUILDER_TOKEN_FILE', '/tmp/custom.key')
    assert workshop.builder_config() == {
        'builder_url': 'http://127.0.0.1:18664',
        'builder_token_file': '/tmp/custom.key',
    }
    calls = []
    monkeypatch.setattr(workshop, 'builder_request', lambda path, body, config=None, timeout=660:
                        calls.append((path, body, config)) or {'ok': True})
    assert capability_packages.request('/capability-check', {'files': {}}) == {'ok': True}
    assert calls == [('/capability-check', {'files': {}}, None)]


@pytest.mark.parametrize('with_registry', [True, False])
def test_unconfigured_repair_and_retired_build_skip_admission(monkeypatch, with_registry):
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
    assert json.loads(hub({'action': 'build'}))['error_code'] == 'native_coding_enabled'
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
