"""The restore gate must fail closed and keep actionable per-check evidence."""
import json
import os
import asyncio
import base64
import struct
from pathlib import Path
import subprocess
import sys
import runpy
from types import SimpleNamespace

import pytest

STAGING = Path(__file__).parents[2] / 'deploy/cloud/staging'
sys.path.insert(0, str(STAGING))
import regression
import regression_effects
import regression_turns


def test_isolated_voice_fixture_accepts_a_call_and_returns_audio():
    from aiohttp import ClientSession, web

    async def exercise():
        app = web.Application()
        app.router.add_get('/realtime', regression_turns.realtime_fixture)
        runner = web.AppRunner(app)
        await runner.setup()
        server = web.TCPSite(runner, '127.0.0.1', 0)
        await server.start()
        try:
            port = server._server.sockets[0].getsockname()[1]
            async with ClientSession() as client, client.ws_connect(f'http://127.0.0.1:{port}/realtime') as socket:
                assert (await socket.receive_json())['type'] == 'session.created'
                await socket.send_json({'type': 'session.update'})
                assert (await socket.receive_json())['type'] == 'session.updated'
                await socket.send_json({'type': 'input_audio_buffer.append', 'audio': base64.b64encode(struct.pack('<h', 1000)).decode()})
                assert (await socket.receive_json())['type'] == 'input_audio_buffer.speech_started'
                await socket.send_json({'type': 'input_audio_buffer.append', 'audio': base64.b64encode(bytes(28800)).decode()})
                events = [await socket.receive_json() for _ in range(8)]
                assert [event['type'] for event in events[:3]] == [
                    'input_audio_buffer.speech_stopped', 'input_audio_buffer.committed',
                    'conversation.item.input_audio_transcription.completed']
                assert next(event for event in events if event['type'] == 'response.audio.delta')['delta']
                assert events[-1]['type'] == 'response.done'
        finally:
            await runner.cleanup()

    asyncio.run(exercise())


def test_dry_run_needs_no_files_environment_or_docker(tmp_path):
    result = subprocess.run([sys.executable, str(STAGING / 'regression.py'), '--dry-run',
                             '--settings', str(tmp_path / 'absent'), '--config', str(tmp_path / 'absent')],
                            env={**os.environ, 'PATH': ''}, capture_output=True, text=True)
    assert result.returncode == 0
    assert json.loads(result.stdout)['effects'] == ['payment', 'message', 'phone_task', 'ride', 'login', 'email']
    assert list(tmp_path.iterdir()) == []


def test_container_probe_requires_all_core_services():
    services = {name + '-staging': {'profiles': ['staging']}
                for name in ('front', 'gateway', 'hermes', 'postgres', 'livekit', 'workshop', 'workshop-link')}
    stack = SimpleNamespace(
        definition={'services': services},
        release_root=lambda: Path(__file__).parents[2],
        run=lambda *a, **k: SimpleNamespace(stdout='gateway-staging hermes-staging'))
    with pytest.raises(ValueError):
        regression.containers(stack, {})


def test_smoke_receipt_does_not_claim_business_regression(tmp_path, monkeypatch):
    receipt = tmp_path / 'snapshot-20261017T190500Z.json'
    receipt.write_text('{}')
    monkeypatch.setattr(regression, 'Stack', lambda *a, **k: SimpleNamespace())
    monkeypatch.setattr(regression, 'isolation', lambda *a: {'stage': 'staging'})
    monkeypatch.setattr(regression, 'health', lambda stack, config, record: record('gateway.healthz', lambda: {}))
    assert regression.execute({}, {}, receipt, smoke=True) == 0
    result = json.loads(receipt.with_suffix('.regression.json').read_text())
    assert result['smoke_passed'] and not result['passed']
    assert all(row['status'] == 'not_run' for row in result['checks'] if row['name'] in regression.BUSINESS)


@pytest.mark.parametrize('smoke', [True, False])
@pytest.mark.parametrize('readable', [True, False])
def test_unfrozen_rehearsal_requires_restored_store_reads(tmp_path, monkeypatch, readable, smoke):
    receipt = tmp_path / 'snapshot-20261017T190500Z.json'
    receipt.write_text(json.dumps({'consistency': 'online-read-only-unfrozen'}))
    monkeypatch.setattr(regression, 'isolation', lambda *a: {'stage': 'staging'})
    monkeypatch.setattr(regression, 'isolation_evidence', lambda *a: {'containers': 7})
    monkeypatch.setattr(regression_turns, 'bootstrap', lambda *a: {'pairing_file': '/stage-private/pair.json'})
    monkeypatch.setattr(regression_turns, 'run', lambda stack, config, evidence, record:
                        [record(name, lambda: {}) for name in regression.BUSINESS])
    monkeypatch.setattr(regression_effects, 'run', lambda *a: None)
    monkeypatch.setattr(regression, 'health', lambda stack, config, record: record('gateway.healthz', lambda: {}))
    def read(*args, **kwargs):
        if args[0][0] == 'restart':
            return SimpleNamespace(stdout='')
        if not readable:
            raise ValueError('fixture store unavailable')
        return SimpleNamespace(stdout=json.dumps({'timeline_sample': 1, 'errands_read': True}))
    monkeypatch.setattr(regression, 'Stack', lambda *a, **k: SimpleNamespace(run=read))
    config = {'turns': {'chat': {}, 'call': {}}}
    assert regression.execute({}, config, receipt, smoke=smoke) == (0 if readable else 1)
    result = json.loads(receipt.with_suffix('.regression.json').read_text())
    assert result['smoke_passed' if smoke else 'passed'] is readable
    assert next(row for row in result['checks'] if row['name'] == 'rehearsal.data')['status'] == ('passed' if readable else 'failed')


def test_health_failure_writes_failed_receipt_and_does_not_run_turns(tmp_path, monkeypatch):
    receipt = tmp_path / 'snapshot-20261017T190500Z.json'
    receipt.write_text('{}')
    monkeypatch.setattr(regression, 'Stack', lambda *a, **k: SimpleNamespace(run=lambda *a, **k: None))
    monkeypatch.setattr(regression, 'isolation', lambda *a: {'stage': 'staging'})
    monkeypatch.setattr(regression, 'isolation_evidence', lambda *a: {'containers': 7})
    monkeypatch.setattr(regression_turns, 'bootstrap', lambda *a: {'pairing_file': '/stage-private/pair.json'})
    def health(stack, config, record):
        record('gateway.healthz', lambda: (_ for _ in ()).throw(subprocess.CalledProcessError(
            1, 'secret', stderr='Traceback (most recent call last):\nValueError: fixture token mismatch')))
        record('front.nginx', lambda: {'exit_code': 0})
    monkeypatch.setattr(regression, 'health', health)
    config = {'turns': {'chat': {}, 'call': {}}, 'effects': {}}
    previous = receipt.with_suffix('.regression')
    previous.mkdir()
    (previous / 'message.json').write_text('{"run_id":"old-success"}')
    assert regression.execute({}, config, receipt) == 1
    assert not (previous / 'message.json').exists()
    archived = list(tmp_path.glob(previous.name + '.previous-*'))
    assert len(archived) == 1
    assert json.loads((archived[0] / 'message.json').read_text())['run_id'] == 'old-success'
    result = json.loads(receipt.with_suffix('.regression.json').read_text())
    assert not result['passed']
    statuses = {row['name']: row['status'] for row in result['checks']}
    assert statuses['gateway.healthz'] == 'failed' and statuses['front.nginx'] == 'passed'
    assert all(statuses[name] == 'not_run' for name in regression.BUSINESS)
    assert 'secret' not in json.dumps(result)
    row = next(row for row in result['checks'] if row['name'] == 'gateway.healthz')
    assert row['reason'] == 'ValueError: fixture token mismatch'
    assert row['error_type'] == 'CalledProcessError' and row['evidence']['exit_code'] == 1


def test_isolated_rehearsal_continues_after_health_failure_without_passing(tmp_path, monkeypatch):
    receipt = tmp_path / 'snapshot-20261017T190500Z.json'
    receipt.write_text(json.dumps({'consistency': 'online-read-only-unfrozen'}))
    monkeypatch.setattr(regression, 'Stack', lambda *a, **k: SimpleNamespace(
        run=lambda *a, **k: SimpleNamespace(stdout='{}')))
    monkeypatch.setattr(regression, 'isolation', lambda *a: {})
    monkeypatch.setattr(regression, 'isolation_evidence', lambda *a: {})
    monkeypatch.setattr(regression_turns, 'bootstrap', lambda *a: {'pairing_file': '/stage-private/pair.json'})
    monkeypatch.setattr(regression, 'health', lambda stack, config, record:
                        record('hermes.health', lambda: (_ for _ in ()).throw(ValueError('unhealthy'))))
    monkeypatch.setattr(regression_turns, 'run', lambda stack, config, evidence, record:
                        [record(name, lambda: {}) for name in regression.BUSINESS])
    monkeypatch.setattr(regression_effects, 'run', lambda *a: None)
    assert regression.execute({}, {'turns': {'chat': {}, 'call': {}}}, receipt) == 1
    result = json.loads(receipt.with_suffix('.regression.json').read_text())
    statuses = {row['name']: row['status'] for row in result['checks']}
    assert not result['passed'] and result['diagnostic_continuation']
    assert statuses['hermes.health'] == 'failed'
    assert statuses['rehearsal.data'] == statuses['chat.accepted'] == 'passed'


def test_failure_reason_keeps_last_line_caps_bytes_and_redacts_credentials():
    error = subprocess.CalledProcessError(1, ['never-copy-command'], stderr=(
        'never-copy-earlier-lines\nValueError: credential mismatch Authorization: Bearer abc123 '
        'api_key="key-value" password=secret-value https://user:pass@example.test/?token=private'))
    reason = regression.failure_reason(error)
    assert reason.startswith('ValueError: credential mismatch')
    assert all(secret not in reason for secret in ('abc123', 'key-value', 'secret-value', 'user:pass', 'private', 'never-copy'))
    assert len(regression.failure_reason(subprocess.CalledProcessError(1, 'secret', stderr='ValueError: ' + '错' * 2048)).encode()) <= 2048
    assert regression.failure_reason(ValueError('Fixture sink was truncated')) == 'Fixture sink was truncated'


def test_enabled_payment_fails_isolation(tmp_path, monkeypatch):
    monkeypatch.setattr(regression, 'preflight', lambda *a: None)
    cloud = tmp_path / 'cloud.json'
    cloud.write_text(json.dumps({'payment': {'enabled': True, 'staging': True}}))
    services = {name + '-staging': {'image': name, 'environment': {'PAIOS_STAGE': 'staging'}}
                for name in ('gateway', 'hermes')}
    stack = SimpleNamespace(settings={}, definition={'services': services}, config_mount=lambda: cloud)
    with pytest.raises(ValueError, match='Payment'):
        regression.isolation(stack, {'stores_verified': True, 'candidate_images':
                             {name.removesuffix('-staging'): service['image'] for name, service in services.items()}})


def test_isolation_checks_the_running_native_build_profile(tmp_path, monkeypatch):
    identities = {group: {'environment_id': 'staging-fixture', 'profile': profile, 'revision': 1, 'group': group}
                  for group, profile in [('brain', 'owner'), ('build', 'workshop')]}
    home = tmp_path / 'home'
    for group, path in [('brain', home), ('build', home / 'profiles/yimi-build')]:
        path.mkdir(parents=True, exist_ok=True)
        (path / 'config.yaml').write_text(json.dumps({'model_settings': identities[group]}))
    (home / 'workshop').mkdir()
    (home / 'workshop/config.yaml').write_text('{}')
    cloud = tmp_path / 'cloud.json'
    cloud.write_text(json.dumps({'payment': {'enabled': False, 'staging': True},
                                 'product_resources': {'staging_effect_sink_file': '/fixture'}}))
    projection = {group: {**value, 'configured': True} for group, value in identities.items()}
    monkeypatch.setattr(regression, 'preflight', lambda *a: projection)
    services = {name + '-staging': {'environment': {'PAIOS_STAGE': 'staging'}} for name in ('gateway', 'hermes')}
    stack = SimpleNamespace(settings={}, definition={'services': services}, config_mount=lambda: cloud,
        run=lambda args, **kwargs: subprocess.run([sys.executable, '-c', args[-1]],
            env={**os.environ, 'HERMES_HOME': str(home)}, check=True, **kwargs))
    source = {'stores_verified': True, 'candidate_images': {}, 'model_settings': regression.projection_receipt(projection)}
    assert regression.isolation(stack, source)['stores_verified']


def test_isolation_checks_running_native_generations_after_target_projection_check(tmp_path, monkeypatch):
    projections = {group: {'environment_id': 'staging-fixture', 'profile': profile, 'revision': 2,
                         'group': group, 'configured': True} for group, profile in [('brain', 'owner'), ('build', 'workshop')]}
    monkeypatch.setattr(regression, 'preflight', lambda *args: projections)
    cloud = tmp_path / 'cloud.json'
    cloud.write_text(json.dumps({'payment': {'enabled': False, 'staging': True},
                                'product_resources': {'staging_effect_sink_file': 'fixture'}}))
    services = {name+'-staging': {'image': name, 'environment': {'PAIOS_STAGE': 'staging'}} for name in ('gateway', 'hermes')}
    stale = {group: {key: value for key, value in receipt.items() if key != 'configured'} for group, receipt in projections.items()}
    stale['brain']['revision'] = 1
    stack = SimpleNamespace(settings={}, definition={'services': services}, config_mount=lambda: cloud,
                            run=lambda *args, **kwargs: SimpleNamespace(stdout=json.dumps(stale)))
    with pytest.raises(ValueError, match='Running Hermes model-settings generation'):
        regression.isolation(stack, {'stores_verified': True, 'model_settings': projections,
                             'candidate_images': {name.removesuffix('-staging'): service['image'] for name, service in services.items()}})


@pytest.mark.parametrize('provider', ['agentbay', 'off'])
@pytest.mark.parametrize('source', ['/opt/paios/integrations/hermes/personal_aios/staging/fake_phone.py',
                                    '/opt/paios/capability/packages/phone/fake/server.py'])
def test_fixture_hook_preserves_model_and_existing_fake_phone_environment(tmp_path, monkeypatch, provider, source):
    import yaml
    original = {'model': {'default': 'unchanged'}, 'providers': {'example': {'key_env': 'EXAMPLE_KEY'}},
                'mcp_servers': {'phone': {'command': '/opt/hermes/.venv/bin/python',
                    'args': [source],
                    'env': {'PAIOS_FAKE_PHONE_LOG': '/opt/data/fake-phone.jsonl'}}}}
    path = tmp_path / 'config.yaml'
    path.write_text(yaml.safe_dump(original))
    directory = tmp_path / 'channel_directory.json'
    directory.write_text(json.dumps({'platforms': {'wechat': [{'id': 'existing', 'name': 'existing'}]}}))
    aliases = tmp_path / 'channel_aliases.json'
    aliases.write_text(json.dumps({'wechat': {'existing': 'existing'}}))
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setenv('PAIOS_STAGE', 'production')
    with pytest.raises(SystemExit):
        runpy.run_path(str(STAGING / 'regression-init.py'))
    assert yaml.safe_load(path.read_text()) == original
    monkeypatch.setenv('PAIOS_STAGE', 'staging')
    monkeypatch.setenv('PAIOS_PHONE_PROVIDER', provider)
    if provider == 'off':
        original['mcp_servers'].pop('phone')
        path.write_text(yaml.safe_dump(original))
        with pytest.raises(SystemExit) as stopped:
            runpy.run_path(str(STAGING / 'regression-init.py'))
        assert stopped.value.code == 0
        assert yaml.safe_load(path.read_text()) == original
        assert len(json.loads(directory.read_text())['platforms']['wechat']) == 1
        assert len(json.loads(aliases.read_text())['wechat']) == 1
        return
    runpy.run_path(str(STAGING / 'regression-init.py'))
    actual = yaml.safe_load(path.read_text())
    assert actual['mcp_servers']['phone'].pop('args') == [
        '/stage-kit/regression_effects.py', '--fixture-config', '/stage-private/effects.json', source]
    original['mcp_servers']['phone'].pop('args')
    assert actual == original
    from integrations.hermes.personal_aios.send_recipients import wechat_recipient
    from gateway import channel_directory
    monkeypatch.setattr(channel_directory, '_directory_path', lambda: directory)
    monkeypatch.setattr(channel_directory, '_aliases_path', lambda: aliases)
    # A native directory rebuild discards cached entries; aliases are applied on every read.
    directory.write_text(json.dumps({'platforms': {'personal_aios': []}}))
    contacts = channel_directory.load_directory()
    assert wechat_recipient('wechat:regression-fixture', contacts)['target'] == 'wechat:id:regression-fixture'
    assert wechat_recipient('wechat:existing', contacts)['target'] == 'wechat:id:existing'
    actual['mcp_servers']['phone']['args'] = [source]
    path.write_text(yaml.safe_dump(actual))
    runpy.run_path(str(STAGING / 'regression-init.py'))
    assert len(json.loads(aliases.read_text())['wechat']) == 2


def test_effect_observer_uses_native_key_without_a_device_bearer(tmp_path, monkeypatch):
    import regression_effects
    key, config = tmp_path / 'hermes.key', tmp_path / 'exam.json'
    key.write_text('fixture-native-key')
    profiles = {'owner': {'origin': 'http://127.0.0.1:18662', 'home': str(tmp_path), 'key_file': str(key)}}
    config.write_text(json.dumps({'profiles': profiles, 'timeout_s': 20, 'poll_s': 1}))
    monkeypatch.setenv('PAIOS_STAGE', 'staging')
    monkeypatch.setattr(regression_effects, 'native_pid', lambda: 42)
    checked = []
    monkeypatch.setattr(regression_effects, 'preflight', lambda exam: checked.append(exam['hermes_pid']))
    client, exam = regression_effects.client({'exam_config': str(config)})
    assert checked == [42]
    assert client.origin == profiles['owner']['origin'] and client.key == 'fixture-native-key'
    assert client.gateway_origin is None and client.device_key is None
    assert {path.name for path in tmp_path.iterdir()} == {'exam.json', 'hermes.key'}


@pytest.mark.parametrize('production_key', ['vidu.key', 'bark-key', 'bark-device'])
def test_isolation_evidence_is_captured_from_the_running_stack_for_this_run(tmp_path, monkeypatch, production_key):
    private, secrets = tmp_path / 'private', tmp_path / 'staging-secrets'
    private.mkdir()
    secrets.mkdir()
    (secrets / 'hermes-internal.key').write_text('k')
    (private / 'exam.json').write_text(json.dumps({'isolation_receipt': '/stage-private/isolation.json'}))
    (private / 'isolation.json').write_text(json.dumps({'expires_at': '2000-01-01T00:00:00+00:00', 'exam_id': 'x',
        'network_evidence': '/stage-private/network.txt', 'observer_evidence': '/stage-private/observer.txt'}))
    cloud = tmp_path / 'staging.json'
    cloud.write_text(json.dumps({'payment': {'enabled': False, 'staging': True},
                                 'product_resources': {'staging_effect_sink_file': '/sink.jsonl'}}))
    stack = SimpleNamespace(definition={'name': 'paios-n-stg', 'services': {'hermes-staging': {'volumes': [
        {'source': str(private), 'target': '/stage-private'}]}}}, config_mount=lambda: str(cloud))
    container = {'Config': {'Labels': {'com.docker.compose.service': 'gateway-staging'}, 'Env': ['PAIOS_STAGE=staging']},
                 'Image': 'sha256:' + 'a' * 64, 'HostConfig': {'NetworkMode': 'service:front-staging'},
                 'NetworkSettings': {'Ports': {}, 'Networks': {}},
                 'Mounts': [{'Source': str(secrets / 'hermes-internal.key'), 'Destination': '/run/secrets/hermes-internal.key'}]}
    def docker(command, **options):
        return SimpleNamespace(stdout='c1\n' if command[1] == 'ps' else json.dumps([container]))
    monkeypatch.setattr(subprocess, 'run', docker)
    monkeypatch.setattr(os, 'chown', lambda *a: None)
    config = {'effects': {'exam_config': '/stage-private/exam.json'}}
    evidence = regression.isolation_evidence(stack, config, {'candidate_images': {'gateway': container['Image']}})
    receipt = json.loads((private / 'isolation.json').read_text())
    assert receipt['expires_at'] == evidence['expires_at'] > '2026' and receipt['exam_id'] == 'x'
    assert 'gateway-staging image=sha256:' in (private / 'network.txt').read_text()
    (secrets / production_key).write_text('production only')
    with pytest.raises(ValueError, match='production-only'):
        regression.isolation_evidence(stack, config, {'candidate_images': {}})


def test_health_probes_both_gateway_ports_with_configured_env(monkeypatch):
    monkeypatch.setenv('PAIOS_GATEWAY_PORT', '19787')
    monkeypatch.setenv('PAIOS_INTEGRATION_PORT', '19661')
    monkeypatch.setattr(regression, 'containers', lambda stack, cfg: {'running': []})
    probed = {}
    monkeypatch.setattr(regression, 'probe', lambda stack, svc, cmd: {'svc': svc, 'script': cmd[-1]})
    stack = SimpleNamespace(definition={'services': {'postgres-staging': {
        'command': ['postgres', '-p', '5432'], 'environment': {'POSTGRES_USER': 'u', 'POSTGRES_DB': 'd'}}}})
    regression.health(stack, {}, lambda name, fn: probed.update({name: fn()}))
    assert 'gateway.healthz' in probed and '19787' in probed['gateway.healthz']['script']
    assert 'gateway.health' in probed and '19661' in probed['gateway.health']['script']
    assert 'gateway.health' in regression.plan()['checks']
