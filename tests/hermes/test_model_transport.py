"""Authority generations replace legacy transport; native secrets stay out of tools."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
import yaml

ROOT = Path(__file__).parents[2]
NATIVE = Path(os.environ['PAIOS_NATIVE_SOURCE_TEST_ROOT'])
spec = importlib.util.spec_from_file_location('model_transport', ROOT / 'integrations/hermes/personal_aios/model_transport.py')
transport = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transport)


@pytest.mark.parametrize('route,model,budget_field', [
    ('direct', 'mimo-v2.6-pro', 'max_completion_tokens'),
    ('lookalike', 'mimo-v2.6-pro', 'max_tokens'),
    ('aggregator', 'xiaomi/mimo-v2.6-pro', 'max_tokens'),
])
def test_native_model_budget_field_on_sdk_wire(tmp_path, route, model, budget_field):
    from hermes_cli.auth import PROVIDER_REGISTRY
    base, path = PROVIDER_REGISTRY['xiaomi'].inference_base_url.rsplit('/', 1)
    url = {'direct': base.upper().replace('HTTPS://', 'https://') + ':443/' + path,
           'lookalike': base + '.evil.test/' + path,
           'aggregator': 'https://aggregator.example/v1'}[route]
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump({
        'model': {'streaming': False}, 'plugins': {'enabled': []},
        'memory': {'memory_enabled': False, 'user_profile_enabled': False},
        'compression': {'enabled': False}, 'auxiliary': {'title_generation': {'enabled': False}},
    }))
    code = '''
import httpx, json, socket, sys
url, model, budget_field = sys.argv[1:]
captured = []
def respond(self, request, **kwargs):
 captured.append(json.loads(request.content))
 return httpx.Response(200, json={'id':'fixture','object':'chat.completion','created':0,'model':model,
  'choices':[{'index':0,'finish_reason':'length' if len(captured)==1 else 'stop',
  'message':{'role':'assistant','content':'ok'}}]}, request=request)
def no_network(*args, **kwargs):
 raise RuntimeError('network disabled in fixture')
httpx.Client.send = respond
socket.socket.connect = no_network
from run_agent import AIAgent
agent = AIAgent(base_url=url, api_key='fixture', provider='custom:fixture', api_mode='chat_completions',
 model=model, max_tokens=2048, context_length=128000, enabled_toolsets=[], skip_context_files=True, skip_memory=True,
 skip_background_review=True, quiet_mode=True, load_soul_identity=False)
try:
 result = agent.run_conversation('synthetic task')
 assert result['completed'], result
 assert agent.run_conversation('next synthetic task')['completed']
 assert len(captured) == 3, captured
 for body in captured:
  assert {key for key in ('max_tokens','max_completion_tokens','max_output_tokens') if key in body} == {budget_field}
 assert captured[0][budget_field] == captured[2][budget_field] == 2048
 assert captured[1][budget_field] > captured[0][budget_field]
finally:
 agent.close()
'''
    result = subprocess.run([sys.executable, '-c', code, url, model, budget_field],
        env={**os.environ, 'HERMES_HOME': str(tmp_path), 'PYTHONPATH': str(NATIVE)},
        text=True, capture_output=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize('scenario', ['fallback', 'fallback_max', 'switch', 'precedence', 'invalid', 'continuation', 'provider_default'])
def test_native_custom_route_budget_and_credentials_on_sdk_wire(tmp_path, scenario, projection):
    config = {'model': {'streaming': False}, 'agent': {'api_max_retries': 1, 'auto_recovery_cycles': 0},
        'plugins': {'enabled': []}, 'memory': {'memory_enabled': False, 'user_profile_enabled': False},
        'compression': {'enabled': False}, 'auxiliary': {'title_generation': {'enabled': False}},
        'providers': {
            'alpha': {'api': 'https://alpha.invalid/v1', 'model': 'model-a', 'context_length': 128000,
                      'extra_body': {'max_tokens': 2048, 'enable_thinking': False}},
            'beta': {'api': 'https://beta.invalid/v1', 'model': 'model-b', 'context_length': 128000,
                     'extra_body': {'max_tokens': 5000, 'top_k': 20}},
        }}
    if scenario in ('fallback', 'fallback_max'):
        for name in ('alpha', 'beta'):
            config['providers'][name]['extra_body']['reasoning_effort'] = 'max' if scenario == 'fallback_max' else 'high'
    if scenario == 'provider_default':
        config['providers']['alpha']['extra_body'].pop('enable_thinking')
        config['providers']['alpha']['extra_body']['thinking'] = {'type': 'enabled'}
        config['agent'] = transport.projected_config({'agent': {**config['agent'], 'reasoning_effort': 'low',
            'reasoning_overrides': {'model-a': 'max'}}}, projection)['agent']
    if scenario == 'invalid':
        config['providers']['alpha']['extra_body']['max_tokens'] = False
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(config))
    code = '''
import httpx, json, os, socket, sys, yaml
from pathlib import Path
scenario = sys.argv[1]
captured = []
def respond(self, request, **kwargs):
 assert request.url.path.endswith('/chat/completions')
 host = request.url.host
 captured.append((host, request.headers.get('authorization'), json.loads(request.content)))
 if scenario in ('fallback', 'fallback_max') and host == 'alpha.invalid' and not any(row[0] == 'beta.invalid' for row in captured):
  return httpx.Response(503, json={'error': {'message': 'synthetic outage'}}, request=request)
 thinking_only = scenario == 'provider_default' and len(captured) == 1
 return httpx.Response(200, json={'id':'fixture','object':'chat.completion','created':0,'model':'fixture',
  'choices':[{'index':0,'finish_reason':'length' if scenario in ('continuation', 'provider_default') and len(captured) == 1 else 'stop',
  'message':{'role':'assistant','content':None if thinking_only else 'ok',
   **({'reasoning_content':'synthetic thought'} if thinking_only else {})}}]}, request=request)
def no_network(*args, **kwargs):
 raise RuntimeError('network disabled in fixture')
httpx.Client.send = respond
socket.socket.connect = no_network
from run_agent import AIAgent
from hermes_cli.config import load_config
from hermes_constants import resolve_reasoning_config
try:
 agent = AIAgent(model='model-a', provider='custom:alpha', base_url='https://alpha.invalid/v1',
  api_key='fixture-a', api_mode='chat_completions', context_length=128000,
  reasoning_config=resolve_reasoning_config(load_config(), 'model-a'),
  fallback_model=[{'provider':'custom:beta','model':'model-b','base_url':'https://beta.invalid/v1','api_key':'fixture-b'}],
  request_overrides={'max_tokens':32,'extra_body':{'max_tokens':64,'caller_only':1}} if scenario == 'precedence' else None,
  enabled_toolsets=[], skip_context_files=True, skip_memory=True, skip_background_review=True,
  quiet_mode=True, load_soul_identity=False)
except ValueError as exc:
 assert scenario == 'invalid' and 'positive integer' in str(exc) and not captured
 sys.exit(0)
assert scenario != 'invalid'
def check(row, host, token, model, cap, own, absent):
 actual_host, auth, body = row
 assert actual_host == host and auth == 'Bearer ' + token
 assert body['model'] == model and body['max_tokens'] == cap
 assert body.get(own[0]) == own[1] and absent not in body
try:
 assert agent.run_conversation('synthetic task')['completed']
 if scenario in ('fallback', 'fallback_max'):
  check(captured[0], 'alpha.invalid', 'fixture-a', 'model-a', 2048, ('enable_thinking', False), 'top_k')
  check(captured[-1], 'beta.invalid', 'fixture-b', 'model-b', 5000, ('top_k', 20), 'enable_thinking')
  assert all(row[2]['reasoning_effort'] == ('max' if scenario == 'fallback_max' else 'high') for row in captured)
 elif scenario == 'switch':
  path = Path(os.environ['HERMES_HOME']) / 'config.yaml'
  config = yaml.safe_load(path.read_text())
  config['providers']['beta']['extra_body']['max_tokens'] = False
  path.write_text(yaml.safe_dump(config))
  count = len(captured)
  try:
   agent.switch_model('model-b', 'custom:beta', api_key='fixture-b', base_url='https://beta.invalid/v1', api_mode='chat_completions')
  except ValueError as exc:
   assert 'positive integer' in str(exc)
  else:
   raise AssertionError('invalid budget accepted')
  assert len(captured) == count
 assert agent.run_conversation('next synthetic task')['completed']
 check(captured[-1], 'alpha.invalid', 'fixture-a', 'model-a', 32 if scenario == 'precedence' else 2048,
  ('thinking', {'type':'enabled'}) if scenario == 'provider_default' else ('enable_thinking', False), 'top_k')
 if scenario in ('fallback', 'fallback_max'):
  assert all(row[2]['reasoning_effort'] == ('max' if scenario == 'fallback_max' else 'high') for row in captured)
 if scenario == 'precedence':
  assert captured[-1][2]['caller_only'] == 1
 if scenario == 'continuation':
  assert len(captured) == 3 and captured[1][2]['max_tokens'] > captured[0][2]['max_tokens']
 if scenario == 'provider_default':
  assert len(captured) == 3
  assert all('reasoning_effort' not in row[2] and row[2]['thinking'] == {'type':'enabled'} for row in captured)
 if scenario == 'switch':
  config['providers']['beta']['extra_body']['max_tokens'] = 5000
  path.write_text(yaml.safe_dump(config))
  agent.switch_model('model-b', 'custom:beta', api_key='fixture-b', base_url='https://beta.invalid/v1', api_mode='chat_completions')
  assert agent.run_conversation('switched synthetic task')['completed']
  check(captured[-1], 'beta.invalid', 'fixture-b', 'model-b', 5000, ('top_k', 20), 'enable_thinking')
finally:
 agent.close()
'''
    result = subprocess.run([sys.executable, '-c', code, scenario],
        env={**os.environ, 'HERMES_HOME': str(tmp_path), 'PYTHONPATH': str(NATIVE)},
        text=True, capture_output=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.fixture
def projection(tmp_path):
    value = {'environment_id': 'test', 'profile': 'owner', 'revision': 7, 'group': 'brain',
             'configured': True, 'config': {'model': {'default': 'test-model', 'provider': 'test-provider'},
             'providers': {'test-provider': {'api': 'https://test.invalid/v1', 'transport': 'chat_completions', 'key_env': 'TEST_MODEL_KEY'}},
             'fallback_providers': [], 'delegation': {}, 'auxiliary': {}, 'cron': {}},
             'credentials': [{'name': 'TEST_MODEL_KEY', 'handle': 'opaque-test-7'}]}
    path = tmp_path / 'projection.json'
    path.write_text(json.dumps(value))
    return path


def test_generation_replaces_all_legacy_transport_and_keeps_product_policy(projection, monkeypatch):
    config = transport.projected_config({'model': {'default': 'legacy'}, 'fallback_model': {'model': 'legacy'},
        'custom_providers': [{'name': 'legacy'}], 'delegation': {'api_key': 'legacy', 'backend': 'model_map'},
        'auxiliary': {'vision': {'model': 'legacy'}}, 'terminal': {'backend': 'ssh'}}, projection)
    for key, value in transport.read_projection(projection)['config'].items():
        if key != 'delegation':
            assert config[key] == value
    from tools import delegate_tool
    monkeypatch.setattr(delegate_tool, '_load_config', lambda: config['delegation'])
    schema = delegate_tool.registry.get_definitions({'delegate_task'})[0]['function']['parameters']
    task_fields = schema['properties']['tasks']['items']['properties']
    assert {'reasoning_effort', 'service_tier'}.isdisjoint(task_fields)
    assert not {'fallback_model', 'custom_providers'} & config.keys()
    assert config['terminal'] == {'backend': 'ssh'}
    assert config['secrets']['environment'] == 'profile'


def test_unconfigured_projection_fails_closed(projection):
    value = json.loads(projection.read_text())
    value['configured'] = False
    projection.write_text(json.dumps(value))
    with pytest.raises(ValueError, match='模型与密钥'):
        transport.read_projection(projection)


def test_native_source_stays_private_through_reload_and_subprocesses(tmp_path, projection):
    config = transport.projected_config({}, projection)
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(config))
    code = '''
import os,subprocess,sys,json
from pathlib import Path
from agent.secret_sources.base import SecretSource,FetchResult
from agent.secret_sources.registry import register_source
class Fixture(SecretSource):
 name='personal_aios';shape='bulk'
 def fetch(self,cfg,home):return FetchResult(secrets={'TEST_MODEL_KEY':'fixture-private-sentinel'})
register_source(Fixture())
from hermes_cli.env_loader import load_hermes_dotenv, reset_secret_source_cache
from agent.secret_scope import get_secret
for i in range(2):
 load_hermes_dotenv()
 assert get_secret('TEST_MODEL_KEY')=='fixture-private-sentinel'
 assert 'TEST_MODEL_KEY' not in os.environ
 from agent.redact import redact_sensitive_text
 assert 'fixture-private-sentinel' not in redact_sensitive_text('failure fixture-private-sentinel',force=True)
 output=subprocess.check_output([sys.executable,'-c','import os;print(dict(os.environ))'],text=True)
 assert 'fixture-private-sentinel' not in output
 reset_secret_source_cache(Path(os.environ['HERMES_HOME']))
print('private native source, reload and subprocess: PASS')
'''
    env = {**os.environ, 'HERMES_HOME': str(tmp_path), 'PYTHONPATH': str(NATIVE)}
    result = subprocess.run([sys.executable, '-c', code], env=env, text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_build_scope_never_inherits_owner_credentials(tmp_path, projection):
    owner = transport.projected_config({}, projection)
    owner['terminal'] = {'backend': 'ssh', 'ssh_isolated': True, 'ssh_host': 'fixture.invalid'}
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(owner))
    child = tmp_path / 'workshop'
    child.mkdir()
    build = {**owner, 'secrets': {'environment': 'profile', 'personal_aios': {'enabled': True}}}
    (child / 'config.yaml').write_text(yaml.safe_dump(build))
    code = '''
import os
from pathlib import Path
from agent.secret_sources.base import SecretSource,FetchResult
from agent.secret_sources.registry import register_source
class Fixture(SecretSource):
 name='personal_aios';shape='bulk'
 def fetch(self,cfg,home):return FetchResult(secrets={'TEST_MODEL_KEY':'build-secret' if home.name=='workshop' else 'owner-secret'})
register_source(Fixture())
from hermes_cli.env_loader import load_hermes_dotenv
load_hermes_dotenv()
from agent.secret_scope import get_secret
assert get_secret('TEST_MODEL_KEY')=='owner-secret'
from gateway.run import _profile_runtime_scope
with _profile_runtime_scope(Path(os.environ['HERMES_HOME']) / 'workshop'):
 assert get_secret('TEST_MODEL_KEY')=='build-secret'
 assert 'TEST_MODEL_KEY' not in os.environ
assert get_secret('TEST_MODEL_KEY')=='owner-secret'
print('build profile credential isolation: PASS')
'''
    result = subprocess.run([sys.executable, '-c', code], text=True, capture_output=True,
        env={**os.environ, 'HERMES_HOME': str(tmp_path), 'PYTHONPATH': str(NATIVE)})
    assert result.returncode == 0, result.stdout + result.stderr


def test_failed_activation_keeps_old_native_generation(tmp_path, projection, monkeypatch):
    monkeypatch.syspath_prepend(str(NATIVE))
    from hermes_cli.env_loader import install_profile_secret_source_values, get_secret_source_values
    config = transport.projected_config({'terminal': {'backend': 'ssh'}}, projection)
    current = tmp_path / 'config.yaml'
    current.write_text(yaml.safe_dump(config))
    old = current.read_bytes()
    install_profile_secret_source_values(tmp_path, {'TEST_MODEL_KEY': 'old-private'})
    proposed = json.loads(projection.read_text())
    proposed['revision'] = 8
    proposed['config']['model']['default'] = 'new-model'
    monkeypatch.setattr(transport, 'credential', lambda *args: (_ for _ in ()).throw(ValueError('missing credential')))
    with pytest.raises(ValueError, match='missing credential'):
        transport.activate(tmp_path, [proposed])
    assert current.read_bytes() == old
    assert get_secret_source_values(tmp_path) == {'TEST_MODEL_KEY': 'old-private'}
    monkeypatch.setattr(transport, 'credential', lambda *args: 'new-private')
    assert transport.activate(tmp_path, [proposed]) == {'status': 'effective', 'revision': 8}
    assert yaml.safe_load(current.read_text())['model']['default'] == 'new-model'
    assert get_secret_source_values(tmp_path) == {'TEST_MODEL_KEY': 'new-private'}



def test_native_context_rejection_keeps_active_config_and_key_snapshot(tmp_path, projection, monkeypatch):
    from hermes_cli.env_loader import install_profile_secret_source_values, get_secret_source_values
    current = tmp_path / 'config.yaml'
    current.write_text(yaml.safe_dump(transport.projected_config({}, projection)))
    old = current.read_bytes()
    install_profile_secret_source_values(tmp_path, {'TEST_MODEL_KEY': 'old-private'})
    proposed = json.loads(projection.read_text())
    proposed['revision'] = 8
    proposed['config']['model']['context_length'] = 4096
    monkeypatch.setattr(transport, 'credential', lambda *args: pytest.fail('Invalid generation fetched a key'))
    with pytest.raises(ValueError, match='native Hermes minimum'):
        transport.activate(tmp_path, [proposed])
    assert current.read_bytes() == old
    assert get_secret_source_values(tmp_path) == {'TEST_MODEL_KEY': 'old-private'}
    projection.write_text(json.dumps(proposed))
    with pytest.raises(ValueError, match='native Hermes minimum'):
        transport.projected_config({}, projection)

def test_native_read_file_uses_terminal_namespace_for_host_secret_path(tmp_path, monkeypatch):
    """The real file tool must use its SSH file backend, including an absolute host path."""
    monkeypatch.syspath_prepend(str(NATIVE))
    from types import SimpleNamespace
    from tools import file_tools
    from tools.file_operations_common import ReadResult
    sentinel = tmp_path / 'innocent.txt'
    sentinel.write_text('host-model-secret-sentinel')
    seen = []
    class RemoteFiles:
        env = SimpleNamespace(__class__=SimpleNamespace(__name__='SSHEnvironment'))
        def read_file(self, path, offset, limit):
            seen.append(path)
            return ReadResult(error='File not found: ' + path)
    remote = RemoteFiles()
    monkeypatch.setattr(file_tools, '_get_file_ops', lambda task: remote)
    monkeypatch.setattr(file_tools, '_file_ops_uses_host_paths', lambda ops: False)
    output = file_tools.read_file_tool(str(sentinel), task_id='model-isolation-read')
    assert seen == [str(sentinel)]
    assert 'File not found' in output and 'host-model-secret-sentinel' not in output


def test_workshop_terminal_never_forwards_credentials(monkeypatch):
    monkeypatch.syspath_prepend(str(NATIVE))
    monkeypatch.setenv('TEST_MODEL_KEY', 'synthetic-owner-key-must-stay-off-remote')
    from tools.environments import ssh
    from integrations.hermes.personal_aios import workshop_environment

    environment = object.__new__(workshop_environment.WorkshopEnvironment)
    environment.owner_out = True
    environment.home = '/tmp/hermes-workshop-fixture'
    environment.scope_id = 'fixture'
    environment.ssh = ['ssh', '-o', 'StrictHostKeyChecking=yes', 'fixture']
    environment.stop = workshop_environment.threading.Event()
    seen = {}
    monkeypatch.setattr(workshop_environment.subprocess, 'Popen', lambda argv, **kwargs: seen.update(argv=argv, **kwargs))
    monkeypatch.setattr(ssh, 'resolve_passthrough_env', lambda **kwargs: pytest.fail('workshop requested host credentials'))
    environment._run_bash('env; python3 -c "import os; print(dict(os.environ))"')
    assert '/usr/bin/env -i' in seen['argv'][-1]
    assert not any('SendEnv' in part for part in seen['argv'])
    assert 'TEST_MODEL_KEY' not in json.dumps(seen)
    assert 'synthetic-owner-key-must-stay-off-remote' not in json.dumps(seen)


def test_tool_namespace_has_no_authority_or_vault_mounts():
    definition = yaml.safe_load((ROOT / 'deploy/cloud/compose.yaml').read_text())
    for name in ('workshop', 'workshop-staging'):
        service = definition['services'][name]
        assert not any('model-settings' in mount or '/run/secrets' in mount or 'owner-data' in mount
                       for mount in service['volumes'])
    builder = yaml.safe_load((ROOT / 'deploy/cloud/compose.workshop-build.yaml').read_text())
    assert not any('/run/secrets' in mount or 'model-settings' in mount
                   for mount in builder['services']['workshop']['volumes'])


@pytest.mark.parametrize('effort,fallback_effort', [('high', 'low'), ('max', 'low'), ('high', None)])
def test_native_same_provider_role_parameters_reach_agent_atomically(tmp_path, effort, fallback_effort):
    config = {'model': {'default': 'same-model', 'provider': 'same-provider', 'base_url': 'https://model.invalid/v1',
        'streaming': False, 'context_length': 128000, 'request_overrides': {'max_tokens': 32, 'temperature': .2, 'reasoning_effort': effort,
        'extra_body': {'thinking': {'type': 'enabled'}}}},
        'providers': {'same-provider': {'api': 'https://model.invalid/v1', 'transport': 'chat_completions',
            'key_env': 'TEST_NATIVE_ROUTE_KEY', 'context_length': 262144, 'extra_body': {'max_tokens': 128,
                'reasoning_effort': effort, 'thinking': {'type': 'enabled'}}}},
        'fallback_providers': [{'provider': 'same-provider', 'model': 'fallback-model',
            'base_url': 'https://model.invalid/v1', 'key_env': 'TEST_NATIVE_ROUTE_KEY'}],
        'agent': {'api_max_retries': 0}, 'plugins': {'enabled': []},
        'platform_toolsets': {'api_server': []}, 'memory': {'memory_enabled': False, 'user_profile_enabled': False},
        'compression': {'enabled': False}, 'auxiliary': {'title_generation': {'enabled': False}},
        'delegation': {'provider': 'same-provider', 'model': 'same-model', 'base_url': 'https://model.invalid/v1',
            'key_env': 'TEST_NATIVE_ROUTE_KEY',
            'context_length': 64000, 'request_overrides': {'max_tokens': 16, 'temperature': .7,
            'extra_body': {'thinking': {'type': 'disabled'}}}, 'fallback_providers': []}}
    if fallback_effort:
        config['fallback_providers'][0]['request_overrides'] = {'reasoning_effort': fallback_effort,
            'extra_body': {'thinking': {'type': 'enabled'}}}
    config['cron'] = {**config['delegation'], 'model_provider': 'same-provider'}
    projection = tmp_path / 'projection.json'
    projection.write_text(json.dumps({'configured': True, 'environment_id': 'test', 'profile': 'owner', 'revision': 1,
        'group': 'brain', 'credentials': [], 'config': {key: value for key, value in config.items() if key in transport.TRANSPORT_FIELDS}}))
    config = transport.projected_config(config, projection)
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(config))
    code = '''
import httpx, json, os, socket, sys
from pathlib import Path
effort,fallback_effort=sys.argv[1],sys.argv[2] or None
captured=[]
fail_primary=False
def respond(self,request,**kwargs):
 body=json.loads(request.content);captured.append(body)
 if fail_primary and body['model']=='same-model':
  return httpx.Response(503,json={'error':{'message':'synthetic outage'}},request=request)
 return httpx.Response(200,json={'id':'fixture','object':'chat.completion','created':0,'model':body['model'],
  'choices':[{'index':0,'finish_reason':'stop','message':{'role':'assistant','content':'ok'}}]},request=request)
def no_network(*args,**kwargs):raise RuntimeError('network disabled in fixture')
httpx.Client.send=respond
socket.socket.connect=no_network
from agent.secret_sources.base import SecretSource,FetchResult
from agent.secret_sources.registry import register_source
class Fixture(SecretSource):
 name='personal_aios';shape='bulk'
 def fetch(self,cfg,home):return FetchResult(secrets={'TEST_NATIVE_ROUTE_KEY':'fixture-native-role-key-0123456789'})
register_source(Fixture())
from hermes_cli.env_loader import load_hermes_dotenv
load_hermes_dotenv()
from hermes_cli.config import load_config
from gateway.run import _resolve_runtime_agent_kwargs
from tools.delegate_tool_config import _resolve_delegation_credentials
from run_agent import AIAgent
config=load_config()
kwargs=_resolve_runtime_agent_kwargs();kwargs.pop('model',None)
a=AIAgent(model='same-model',**kwargs,fallback_model=config['fallback_providers'],enabled_toolsets=[],skip_context_files=True,skip_memory=True,
 skip_background_review=True,quiet_mode=True,load_soul_identity=False)
try:
 assert a.max_tokens==32,(a.max_tokens,a.request_overrides)
 assert a._config_context_length==128000,a._config_context_length
 assert a.request_overrides['temperature']==.2
 from cron.scheduler import _load_cron_job_config,_job_fallback_chain
 cron=_load_cron_job_config({'model':'legacy-job-model','provider':'legacy-provider'},'test','test')
 assert cron.model=='same-model'
 assert _job_fallback_chain({'model':'legacy-job-model'},config) is None
 child=_resolve_delegation_credentials(config['delegation'],a)
 b=AIAgent(model='same-model',provider=child['provider'],base_url=child['base_url'],api_key=child['api_key'],
  api_mode=child['api_mode'],request_overrides=child['request_overrides'],context_length=config['delegation']['context_length'],
  enabled_toolsets=[],skip_context_files=True,skip_memory=True,skip_background_review=True,quiet_mode=True,load_soul_identity=False)
 try:
  assert b.max_tokens==16,b.max_tokens
  assert b._config_context_length==64000,b._config_context_length
  assert b.request_overrides['temperature']==.7
  assert a.max_tokens==32 and a._config_context_length==128000
  for prompt in ('primary request','another primary request'):
   assert a.run_conversation(prompt)['completed']
   assert (captured[-1]['model'],captured[-1].get('reasoning_effort'),captured[-1].get('thinking')) == (
    'same-model',effort,{'type':'enabled'})
  assert b.run_conversation('child request')['completed']
  assert (captured[-1]['model'],captured[-1].get('reasoning_effort'),captured[-1].get('thinking')) == (
   'same-model',None,{'type':'disabled'})
  if effort=='high' and fallback_effort=='low':
   from unittest.mock import patch
   from cron.scheduler import run_job
   job={'id':'legacy-cron','prompt':'scheduled request','reasoning_effort':'max','enabled_toolsets':[]}
   with patch('gateway.session_cron.current_execution',return_value=(None,'cron-session','legacy-cron',None)), \
        patch('cron.scheduler._open_cron_session_db',return_value=None), patch('cron.scheduler._init_cron_mcp_tools'):
    result=run_job(job)
   assert result[0],result
   assert (captured[-1]['model'],captured[-1].get('reasoning_effort'),captured[-1].get('thinking')) == (
    'same-model',None,{'type':'disabled'})
  count=len(captured)
  fail_primary=True
  assert a.run_conversation('fallback request')['completed']
  assert all(body['reasoning_effort']==effort and body['thinking']=={'type':'enabled'} for body in captured[count:-1])
  assert (captured[-1]['model'],captured[-1].get('reasoning_effort'),captured[-1].get('thinking')) == (
   'fallback-model',fallback_effort,{'type':'enabled'} if fallback_effort else None)
 finally:b.close()
finally:a.close()
print('same provider/model roles: output/context/temperature/thinking are independent and atomic: PASS')
'''
    result = subprocess.run([sys.executable, '-c', code, effort, fallback_effort or ''], env={**os.environ, 'HERMES_HOME': str(tmp_path),
        'PYTHONPATH': str(NATIVE)}, text=True, capture_output=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr



@pytest.mark.parametrize('role_thinking', [False, True])
def test_revision_10_auxiliary_provider_parameters_survive_projection(tmp_path, monkeypatch, role_thinking):
    import copy
    import httpx
    from openai import OpenAI
    from agent import auxiliary_client
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override

    tasks = ('approval', 'background_review', 'call_intent', 'compression', 'curator', 'goal_judge',
        'kanban_decomposer', 'mcp', 'memory_query_rewrite', 'moa_aggregator', 'moa_reference', 'monitor',
        'profile_describer', 'review', 'skills_hub', 'triage_specifier', 'tts_audio_tags', 'vision')
    endpoints = {'deepseek-paios': 'https://deepseek.invalid/v1', 'opencode-go-paios': 'https://opencode.invalid/v1'}
    providers = {name: {'api': url, 'transport': 'chat_completions', 'extra_body': {
        'thinking': {'type': 'enabled'}, 'max_tokens': 8192}} for name, url in endpoints.items()}
    auxiliary = {}
    for task in tasks:
        provider = 'opencode-go-paios' if task == 'vision' else 'deepseek-paios'
        auxiliary[task] = {'provider': provider, 'model': 'glm-5.3-flash' if task == 'vision' else 'deepseek-flash',
            'base_url': endpoints[provider], 'api_mode': 'chat_completions', 'role_id': task,
            'fallback_chain': [], 'extra_body': ({'thinking': {'type': 'enabled'}, 'max_tokens': 8192}
                if role_thinking else {})}
    auxiliary['call_intent']['extra_body'] = {'thinking': {'type': 'disabled'}, 'max_tokens': 128}
    config = {'model': {'default': 'deepseek-flash', 'provider': 'deepseek-paios',
        'base_url': endpoints['deepseek-paios'], 'context_length': 128000,
        'request_overrides': {'max_tokens': 8192, 'extra_body': {'thinking': {'type': 'enabled'}}}},
        'providers': providers, 'fallback_providers': [], 'auxiliary': auxiliary}
    projected = transport.projected_config({}, _write_projection(tmp_path, config))
    baseline = copy.deepcopy(projected)
    baseline['providers'] = providers
    configured = copy.deepcopy(projected)
    configured['auxiliary']['review']['extra_body'] = {'thinking': {'type': 'disabled'}, 'reasoning_effort': 'max'}
    captured, clients = [], []

    def send(request):
        body = json.loads(request.content)
        captured.append({name: body[name] for name in ('thinking', 'max_tokens', 'reasoning_effort') if name in body})
        return httpx.Response(200, json={'id': 'fixture', 'object': 'chat.completion', 'created': 0,
            'model': body['model'], 'choices': [{'index': 0, 'finish_reason': 'stop',
            'message': {'role': 'assistant', 'content': 'ok'}}]})

    def client(api_key, base_url, **kwargs):
        result = OpenAI(api_key='fixture', base_url=base_url, max_retries=0,
            http_client=httpx.Client(transport=httpx.MockTransport(send)))
        clients.append(result)
        return result

    monkeypatch.setattr(auxiliary_client, '_create_openai_client', client)
    try:
        for index, value in enumerate((baseline, projected, configured)):
            home = tmp_path / str(index)
            home.mkdir()
            (home / 'config.yaml').write_text(yaml.safe_dump(value))
            token = set_hermes_home_override(home)
            try:
                for task in tasks:
                    auxiliary_client.call_llm(task=task, messages=[{'role': 'user', 'content': 'fixture'}],
                        api_key='fixture', max_tokens=128)
            finally:
                auxiliary_client.shutdown_cached_clients()
                reset_hermes_home_override(token)
    finally:
        for value in clients:
            value.close()
    before, after, selected = (dict(zip(tasks, captured[n:n + len(tasks)])) for n in (0, len(tasks), 2 * len(tasks)))
    assert len(captured) == 3 * len(tasks) and after == before
    assert before['approval'] == ({'thinking': {'type': 'enabled'}} if role_thinking else {})
    assert before['call_intent'] == {'thinking': {'type': 'disabled'}}
    assert before['moa_reference'] == {**before['approval'], 'max_tokens': 128}
    assert selected == {**after, 'review': {'thinking': {'type': 'disabled'}, 'reasoning_effort': 'max'}}


def test_native_delegate_children_take_the_projected_role_key_and_limit_at_every_depth(tmp_path):
    # The real projector's output, with distinct brain and delegation keys: a child must never carry the brain's key.
    service = ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src'
    code = """
import {ModelSettingsAuthority} from PROCESS_AUTHORITY;
import {projectModelSettings} from PROCESS_PROJECTION;
const authority=ModelSettingsAuthority.open(process.argv[1],{environment_id:'test',master_key:Buffer.alloc(32,7)});
try {
  const provider=id=>({id,display_name:id,wire_protocol:'chat_completions',base_url:`https://${id}.invalid/v1`,credential_ref:id});
  const role=(id,provider_ref,model_id,context_limit,max_output_tokens)=>({id,profile:'owner',provider_ref,model_id,
    parameters:{context_limit,max_output_tokens},ordered_fallbacks:[],activation_boundary:'brain_idle'});
  authority.bootstrap({providers:[provider('brain-provider'),provider('route-provider')],roles:[
    role('brain','brain-provider','brain-model',128000,32),role('delegation','route-provider','child-model',64000,16)]},
    {'brain-provider':'fixture-brain-key-0123456789','route-provider':'fixture-route-key-0123456789'});
  const projection=projectModelSettings(authority,'owner',1,'brain');
  const secrets=Object.fromEntries(projection.credentials.map(({name,handle})=>[name,
    authority.credential({environment_id:'test',profile:'owner',revision:1,handle})]));
  console.log(JSON.stringify({projection,secrets}));
} finally {authority.close();}
""".replace('PROCESS_AUTHORITY', json.dumps((service / 'model-settings.ts').as_uri())).replace(
        'PROCESS_PROJECTION', json.dumps((service / 'model-settings-projection.ts').as_uri()))
    result = subprocess.run(['node', '--input-type=module', '-e', code, str(tmp_path / 'db')], text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr
    produced = json.loads(result.stdout)
    path = tmp_path / 'projection.json'
    path.write_text(json.dumps(produced['projection']))
    config = transport.projected_config({'agent': {'api_max_retries': 0}, 'plugins': {'enabled': []},
        'platform_toolsets': {'api_server': []}, 'memory': {'memory_enabled': False, 'user_profile_enabled': False},
        'compression': {'enabled': False}}, path)
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(config))
    code = """
from agent.secret_sources.base import SecretSource,FetchResult
from agent.secret_sources.registry import register_source
class Fixture(SecretSource):
 name='personal_aios';shape='bulk'
 def fetch(self,cfg,home):return FetchResult(secrets=SECRETS)
register_source(Fixture())
from hermes_cli.env_loader import load_hermes_dotenv
load_hermes_dotenv()
from hermes_cli.config import load_config
from gateway.run import _resolve_runtime_agent_kwargs
from tools.delegate_tool import _build_children,_routes_for
from run_agent import AIAgent
config=load_config()
kwargs=_resolve_runtime_agent_kwargs();kwargs.pop('model',None)
parent=AIAgent(model='brain-model',**kwargs,enabled_toolsets=[],skip_context_files=True,skip_memory=True,
 skip_background_review=True,quiet_mode=True,load_soul_identity=False)
agents=[parent]
try:
 assert parent.max_tokens==32,parent.max_tokens
 for depth in (1,2):
  tasks=[{'goal':'synthetic task'}]
  routes,error=_routes_for(tasks,config['delegation'],None,agents[-1])
  assert error is None,error
  children,error=_build_children(tasks,[None],routes,top_role='leaf',max_iterations=8,
   parent_agent=agents[-1],live_deleg_id=None,live_writers=[])
  assert error is None,error
  child=children[0][-1];agents.append(child)
  assert child._delegate_depth==depth,child._delegate_depth
  assert (child.model,child.max_tokens,child._config_context_length)==('child-model',16,64000),(child.model,child.max_tokens,child._config_context_length)
  assert child.api_key=='fixture-route-key-0123456789' and child.base_url=='https://route-provider.invalid/v1'
 assert parent.max_tokens==32 and parent.api_key=='fixture-brain-key-0123456789'
finally:
 for agent in reversed(agents):agent.close()
print('PASS')
""".replace('SECRETS', repr(produced['secrets']))
    result = subprocess.run([sys.executable, '-c', code], env={**os.environ, 'HERMES_HOME': str(tmp_path),
        'PYTHONPATH': str(NATIVE)}, text=True, capture_output=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr


def _write_projection(tmp_path, config):
    path = tmp_path / 'projection.json'
    path.write_text(json.dumps({'environment_id': 'test', 'profile': 'owner', 'revision': 1, 'group': 'brain',
        'configured': True, 'config': config, 'credentials': [{'name': 'TEST_NATIVE_ROUTE_KEY', 'handle': 'opaque-route-1'}]}))
    return path


def test_managed_auxiliary_rejects_unknown_task_and_keeps_declared_role(monkeypatch):
    from agent import auxiliary_client
    from hermes_cli import config
    monkeypatch.setattr(config, 'load_config_readonly', lambda: {
        'model_settings': {'revision': 2}, 'auxiliary': {
            'call_intent': {'enabled': True, 'role_id': 'call.intent'}}})
    assert auxiliary_client._get_auxiliary_task_config('call_intent')['role_id'] == 'call.intent'
    with pytest.raises(auxiliary_client.AuxiliaryClientUnavailable, match='not configured'):
        auxiliary_client._get_auxiliary_task_config('unknown_paid_task')
    with pytest.raises(auxiliary_client.AuxiliaryClientUnavailable, match='require a configured task'):
        auxiliary_client._resolve_task_provider_model()


def test_inert_control_profile_installs_hooks_without_keys_then_only_brain_activates(tmp_path, projection):
    inert = {'environment_id': 'test', 'profile': 'owner', 'revision': 0, 'group': 'brain',
        'configured': False, 'config': {'model': {'enabled': False}, 'providers': {},
        'fallback_providers': [], 'delegation': {'enabled': False}, 'cron': {'enabled': False},
        'auxiliary': {'compression': {'enabled': False}}}, 'credentials': []}
    inactive = tmp_path / 'inert.json'
    inactive.write_text(json.dumps(inert))
    active = json.loads(projection.read_text())
    active['config']['model'].update(base_url='https://test.invalid/v1', key_env='TEST_MODEL_KEY',
        context_length=128000, request_overrides={'max_tokens': 16})
    projection.write_text(json.dumps(active))
    code = '''
import json, os
from pathlib import Path
import yaml
import model_transport as transport
home = Path(os.environ['HERMES_HOME'])
initial = Path(os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
(home / 'config.yaml').write_text(yaml.safe_dump(transport.projected_config({}, initial)))
build = home / 'workshop'; build.mkdir()
value = json.loads(initial.read_text()); value.update(profile='workshop', group='build')
build_projection = home / 'build-inert.json'; build_projection.write_text(json.dumps(value))
(build / 'config.yaml').write_text(yaml.safe_dump(transport.projected_config({}, build_projection)))
os.environ['OPENAI_API_KEY'] = 'inherited-provider-key'
os.environ['PAIOS_MODEL_KEY_OLD'] = 'inherited-authority-key'
(home / '.env').write_text('PAIOS_MODEL_KEY_FILE_OLD=inherited-file-key\\n')
transport.credential = lambda *args: (_ for _ in ()).throw(AssertionError('Inert startup fetched a credential'))
from agent import process_bootstrap
native_proxy = process_bootstrap._get_proxy_for_base_url
native_builder = process_bootstrap.build_keepalive_http_client
transport.initialize_credentials(home)
assert process_bootstrap._get_proxy_for_base_url is native_proxy, 'Startup replaced native proxy resolution'
assert process_bootstrap.build_keepalive_http_client is native_builder, 'Startup replaced native HTTP builder'
assert 'OPENAI_API_KEY' not in os.environ and 'PAIOS_MODEL_KEY_OLD' not in os.environ
assert 'inherited-file-key' not in (home / '.env').read_text()
from agent import model_usage
from agent.process_bootstrap import _model_usage_observer
assert model_usage.new_task_admission is not None and _model_usage_observer is not None
from run_agent import AIAgent
try:
 AIAgent(model='forged', provider='custom', base_url='https://test.invalid/v1', api_key='forged')
 raise AssertionError('Inert main accepted an agent')
except ValueError as error:
 assert 'MODEL_SETTINGS_NOT_CONFIGURED' in str(error)
active = json.loads(Path(os.environ['FIXTURE_ACTIVE_PROJECTION']).read_text())
import asyncio, socket
from aiohttp import ClientSession
from gateway.config import PlatformConfig
from gateway.platforms.api_server import APIServerAdapter
class ControlAPI(APIServerAdapter):
 async def activate_model_settings(self, request):
  return await transport.activation_request(self, request)
 def _http_route_table(self):
  return super()._http_route_table() + [('POST', '/api/model-settings/activate', self.activate_model_settings)]
async def activate_over_native_http():
 with socket.socket() as reservation:
  reservation.bind(('127.0.0.1', 0)); port = reservation.getsockname()[1]
 service_token = 'fixture-private-inference-service-token'
 service_file = home / 'service.key'; service_file.write_text(service_token)
 os.environ['PAIOS_MODEL_SETTINGS_TOKEN_FILE'] = str(service_file)
 adapter = ControlAPI(PlatformConfig(enabled=True, extra={
  'host': '127.0.0.1', 'port': port, 'key': 'fixture-native-control-api-token'}))
 assert await adapter.connect(), 'Inert native control API failed to connect'
 try:
  async with ClientSession() as client:
   async with client.get(f'http://127.0.0.1:{port}/health') as response:
    assert response.status == 200
   transport.credential = lambda *args: 'active-private-model-key'
   async with client.post(f'http://127.0.0.1:{port}/api/model-settings/activate',
    headers={'Authorization': 'Bearer ' + service_token},
    json={'revision': active['revision'], 'projections': [active]}) as response:
    assert response.status == 200, await response.text()
    assert await response.json() == {'status': 'effective', 'revision': active['revision']}
 finally:
  await adapter.disconnect()
asyncio.run(activate_over_native_http())
from gateway.run import _resolve_runtime_agent_kwargs
runtime = _resolve_runtime_agent_kwargs(); model = runtime.pop('model', active['config']['model']['default'])
runtime.pop('_fallback_notice', None)
agent = AIAgent(model=model, **runtime, enabled_toolsets=[], skip_memory=True,
 skip_background_review=True, skip_context_files=True, quiet_mode=True)
assert agent.model == 'test-model' and agent.max_tokens == 16
agent.close()
from gateway.run import _profile_runtime_scope
with _profile_runtime_scope(home / 'workshop', hydrate_secrets=False):
 try:
  AIAgent(model='forged', provider='custom', base_url='https://test.invalid/v1', api_key='forged')
  raise AssertionError('Brain activation enabled the build agent')
 except ValueError as error:
  assert 'MODEL_SETTINGS_NOT_CONFIGURED' in str(error)
print('inert startup -> brain active / build inert: PASS')
'''
    result = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True,
        env={**os.environ, 'HERMES_HOME': str(tmp_path), 'PAIOS_MODEL_SETTINGS_PROJECTION': str(inactive),
             'FIXTURE_ACTIVE_PROJECTION': str(projection),
             'PYTHONPATH': os.pathsep.join((str(NATIVE), str(ROOT / 'integrations/hermes/personal_aios')))})
    assert result.returncode == 0, result.stdout + result.stderr



def test_native_route_validation_leaves_product_workshop_roles_to_projection_owner():
    from hermes_cli.runtime_provider import validate_agent_route_contexts

    validate_agent_route_contexts({'model': {}, 'workshop': {'repair': {'context_length': 1}}})


@pytest.mark.parametrize('fallback', [False, True])
@pytest.mark.parametrize('context_length', [1, -1, True])
def test_product_repair_validation_rejects_invalid_generation_before_keys_or_config_change(
        tmp_path, projection, monkeypatch, fallback, context_length):
    from hermes_cli.env_loader import install_profile_secret_source_values, get_secret_source_values

    current = tmp_path / 'config.yaml'
    current.write_text(yaml.safe_dump(transport.projected_config({}, projection)))
    before = current.read_bytes()
    install_profile_secret_source_values(tmp_path, {'TEST_MODEL_KEY': 'old-private'})
    proposed = json.loads(projection.read_text())
    proposed['revision'] = 8
    invalid = {'provider': 'fixture', 'context_length': context_length}
    repair = {'provider': 'fixture', 'context_length': 128000, 'fallback_providers': [invalid]} if fallback else invalid
    proposed['config']['workshop'] = {'repair': repair}
    monkeypatch.setattr(transport, 'credential', lambda *args: pytest.fail('Invalid repair generation fetched a key'))
    with pytest.raises(ValueError, match='context_length'):
        transport.activate(tmp_path, [proposed])
    assert current.read_bytes() == before
    assert get_secret_source_values(tmp_path) == {'TEST_MODEL_KEY': 'old-private'}
    projection.write_text(json.dumps(proposed))
    with pytest.raises(ValueError, match='context_length'):
        transport.projected_config({}, projection)


@pytest.mark.parametrize('repair', [
    {'enabled': False, 'context_length': 1, 'fallback_providers': [{'context_length': 1}]},
    {'provider': 'lmstudio', 'context_length': 1, 'fallback_providers': [{'provider': 'lmstudio', 'context_length': 1}]},
    {'context_length': 128000, 'fallback_providers': [{'enabled': False, 'context_length': 1}]},
])
def test_product_repair_validation_keeps_native_disabled_and_local_provider_rules(projection, repair):
    value = json.loads(projection.read_text())
    value['config']['workshop'] = {'repair': repair}
    projection.write_text(json.dumps(value))
    transport.projected_config({}, projection)


@pytest.mark.parametrize('profile,group', [('owner', 'brain'), ('workshop', 'build'), ('builder', 'build')])
@pytest.mark.parametrize('disabled_review', [False, True])
def test_actual_producer_policy_survives_bootstrap_and_same_revision_native_cache_transition(
        tmp_path, monkeypatch, profile, group, disabled_review):
    monkeypatch.syspath_prepend(str(NATIVE))
    service = ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src'
    code = """
import {ModelSettingsAuthority} from PROCESS_AUTHORITY;
import {writeModelSettingsProjection} from PROCESS_PROJECTION;
const [directory,profile,group,disabled]=process.argv.slice(1);
const authority=ModelSettingsAuthority.open(directory+'/db',{environment_id:'test',master_key:Buffer.alloc(32,7)});
try {
  const main={id:group==='brain'?'brain':'build.workshop',profile,provider_ref:'fixture',model_id:'fresh-model',
    parameters:{context_limit:262144,max_output_tokens:16},ordered_fallbacks:[],activation_boundary:group==='brain'?'brain_idle':'build_idle'};
  authority.bootstrap({providers:[{id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
    base_url:'https://fixture.invalid/v1',credential_ref:null}],roles:[main,
    {...main,id:'auxiliary.background_review',disabled:disabled==='true'}]});
  console.log(JSON.stringify(writeModelSettingsProjection(authority,directory+'/projections',profile,1,group,true)));
} finally {authority.close();}
""".replace('PROCESS_AUTHORITY', json.dumps((service / 'model-settings.ts').as_uri())).replace(
        'PROCESS_PROJECTION', json.dumps((service / 'model-settings-projection.ts').as_uri()))
    result = subprocess.run(['node', '--input-type=module', '-e', code, str(tmp_path), profile, group,
                             str(disabled_review).lower()], text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr
    projection = json.loads(result.stdout)
    pointer = tmp_path / 'projections' / ('current.json' if group == 'brain' else 'build-current.json')
    stale = {'cron': {'api_key': 'stale-key', 'failure_delivery': {'personal_aios': 'wrong'}},
             'auxiliary': {'background_review': {'include_delegated': False, 'api_key': 'stale-key'}},
             'model': {'default': 'stale-model'}, 'terminal': {'backend': 'local'}}
    initial = transport.projected_config(stale, pointer)
    assert initial['cron']['failure_delivery'] == {'personal_aios': 'raw_always'}
    assert initial['auxiliary']['background_review']['include_delegated'] is True
    assert (initial['auxiliary']['background_review'].get('enabled') is False) == disabled_review
    assert 'api_key' not in initial['cron'] and 'api_key' not in initial['auxiliary']['background_review']
    assert initial['terminal'] == {'backend': 'local'}
    home = tmp_path / 'native'
    target = home if group == 'brain' else home / 'workshop'
    target.mkdir(parents=True)
    (target / 'config.yaml').write_text(yaml.safe_dump(stale))
    generation = target / 'model-settings/revisions/1'
    generation.mkdir(parents=True)
    legacy = generation / (profile + '.json')
    # N15's real projection had no projection_version and lived in the version-1 directory.
    old = {key: value for key, value in projection.items() if key not in {'projection_version', 'selection_fields'}}
    old_bytes = json.dumps({**old, 'config': {**projection['config'], 'cron': {'enabled': False}}})
    legacy.write_text(old_bytes)
    legacy.chmod(0o400)
    assert transport.activate(home, [projection]) == {'status': 'effective', 'revision': 1}
    current = yaml.safe_load((target / 'config.yaml').read_text())
    expected = {**initial, 'secrets': {**initial['secrets'], 'personal_aios': {
        **initial['secrets']['personal_aios'], 'projection': current['secrets']['personal_aios']['projection']}}}
    assert current == expected
    assert legacy.read_text() == old_bytes
    assert projection['projection_version'] == 5
    derived = [target / 'model-settings/revisions-v5/1' / (profile + '.json')]
    assert derived[0].is_file() and list(generation.iterdir()) == [legacy]
    assert json.loads(derived[0].read_text()) == projection
    assert derived[0].stat().st_mode & 0o777 == 0o400
    assert current['secrets']['personal_aios']['projection'] == str(derived[0].resolve())
    assert transport.activate(home, [projection]) == {'status': 'effective', 'revision': 1}
    assert list(generation.iterdir()) == [legacy] and len(list(derived[0].parent.iterdir())) == 1
    assert legacy.read_text() == old_bytes
    config_before_corruption = (target / 'config.yaml').read_bytes()
    derived[0].chmod(0o600)
    derived[0].write_text('corrupted derived cache')
    with pytest.raises(ValueError, match='Model revision is immutable'):
        transport.activate(home, [projection])
    assert (target / 'config.yaml').read_bytes() == config_before_corruption
    assert legacy.read_text() == old_bytes


def test_native_transport_keeps_environment_proxy_policy(monkeypatch):
    """Text routes use native Hermes proxy policy; only Live accepts a settings proxy."""
    import httpcore
    import httpx
    from agent import process_bootstrap
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
                 'NO_PROXY', 'no_proxy'):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv('HTTPS_PROXY', 'http://127.0.0.1:18793')
    client = process_bootstrap.build_keepalive_http_client('https://test.invalid/v1')
    assert client is not None
    try:
        pool = client._transport_for_url(httpx.URL('https://test.invalid/v1'))._pool
        assert isinstance(pool, httpcore.HTTPProxy)
        assert pool._proxy_url.port == 18793
    finally:
        client.close()
    monkeypatch.setenv('NO_PROXY', 'test.invalid')
    client = process_bootstrap.build_keepalive_http_client('https://test.invalid/v1')
    assert client is not None
    try:
        assert not isinstance(client._transport_for_url(httpx.URL('https://test.invalid/v1'))._pool,
                              httpcore.HTTPProxy)
    finally:
        client.close()


def test_authority_rejects_text_proxy_and_accepts_live_proxy():
    """The removed proxy wrapper served no route accepted by the model authority."""
    script = '''
import assert from 'node:assert/strict';
import {validateModelSnapshot} from './01-product-half-finished/backend/services/personal-aios-integration/src/model-settings-contract.ts';
const provider={id:'fixture',display_name:'Fixture',wire_protocol:'chat_completions',
 base_url:'https://provider.invalid/v1',credential_ref:'fixture-key',egress_proxy:'https://proxy.invalid/'};
for(const wire_protocol of ['chat_completions','codex_responses','anthropic_messages']){
 assert.throws(()=>validateModelSnapshot({providers:[{...provider,wire_protocol}],roles:[]}),
  /MODEL_SETTINGS_EGRESS_PROXY_UNSUPPORTED/);
}
validateModelSnapshot({providers:[{...provider,wire_protocol:'openai_live'}],roles:[]});
'''
    result = subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT,
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_brain_activation_syncs_scoped_profiles_and_checks_profile_adapters_outside_locks(tmp_path, projection, monkeypatch):
    import asyncio
    import threading
    from contextlib import nullcontext
    from types import SimpleNamespace
    monkeypatch.syspath_prepend(str(NATIVE))
    from aiohttp.test_utils import make_mocked_request
    from cron import scheduler
    from hermes_cli.env_loader import get_secret_source_values, install_profile_secret_source_values
    from tools import async_delegation

    token_file = tmp_path / 'service.token'
    token_file.write_text('service-secret')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(token_file))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', 'http://127.0.0.1:9')
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))

    seen_timeouts = []
    def fake_urlopen(req, timeout=None):
        seen_timeouts.append(timeout)
        return nullcontext(SimpleNamespace(read=lambda n: b'{"key":"rotated-secret"}'))
    monkeypatch.setattr(transport, 'urlopen', fake_urlopen)

    seed = transport.projected_config({'terminal': {'backend': 'ssh'}}, projection)
    scoped = [tmp_path, *(tmp_path / 'profiles' / name for name in ('yimi-guest', 'yimi-uncertain', 'yimi-care'))]
    for folder in scoped:
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'config.yaml').write_text(yaml.safe_dump(seed))
        install_profile_secret_source_values(folder, {'TEST_MODEL_KEY': 'stale-secret'})

    proposed = json.loads(projection.read_text())
    proposed['revision'] = 9
    proposed['config']['model']['default'] = 'synced-brain-model'
    proposed['config']['auxiliary'] = {'background_review': {'enabled': True, 'include_delegated': True}}

    busy_child = SimpleNamespace(active_agent_work_count=lambda: 1, _model_settings_aux=0)
    default_adapter = SimpleNamespace(
        active_agent_work_count=lambda: 0,
        _model_settings_aux=0,
        gateway_runner=SimpleNamespace(_profile_adapters={'yimi-build': {'api_server': busy_child}}),
    )

    def make_req(payload):
        req = make_mocked_request('POST', '/api/model-settings/activate',
                                  headers={'Authorization': 'Bearer service-secret'})
        req.json = lambda: asyncio.sleep(0, result=payload)
        return req

    busy_resp = asyncio.run(transport.activation_request(
        default_adapter, make_req({'revision': 9, 'projections': [proposed]})))
    assert busy_resp.status == 409
    assert json.loads(busy_resp.body) == {'status': 'pending', 'revision': 9}
    assert not seen_timeouts

    busy_child.active_agent_work_count = lambda: 0
    loop_threads = []
    real_cred = transport.credential
    def checked_cred(proj, handle):
        assert not scheduler._running_lock.locked()
        assert not async_delegation._records_lock.locked()
        loop_threads.append(threading.get_ident())
        return real_cred(proj, handle)
    monkeypatch.setattr(transport, 'credential', checked_cred)

    async def run_idle():
        main_tid = threading.get_ident()
        resp = await transport.activation_request(
            default_adapter, make_req({'revision': 9, 'projections': [proposed]}))
        return main_tid, resp

    main_tid, ok_resp = asyncio.run(run_idle())
    assert ok_resp.status == 200
    assert json.loads(ok_resp.body) == {'status': 'effective', 'revision': 9}
    assert seen_timeouts == [15.0]
    assert loop_threads and all(tid != main_tid for tid in loop_threads)
    for folder in scoped:
        cfg_path = folder / 'config.yaml'
        assert cfg_path.stat().st_mode & 0o777 == 0o600
        loaded = yaml.safe_load(cfg_path.read_text())
        assert loaded['model']['default'] == 'synced-brain-model'
        assert loaded['auxiliary']['background_review']['enabled'] is (folder == tmp_path)
        assert get_secret_source_values(folder) == {'TEST_MODEL_KEY': 'rotated-secret'}


def test_activation_reserves_event_loop_across_adapters_and_blocks_racing_admissions(tmp_path, projection, monkeypatch):
    import ast
    import asyncio
    import threading
    from types import SimpleNamespace
    monkeypatch.syspath_prepend(str(NATIVE))
    from aiohttp import web
    from aiohttp.test_utils import make_mocked_request
    from gateway.config import PlatformConfig
    from gateway.platforms.api_server import APIServerAdapter
    from integrations.hermes.personal_aios import run_api

    token_file = tmp_path / 'service.token'
    token_file.write_text('service-secret')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(token_file))
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))

    tree = ast.parse(Path(run_api.__file__).read_text())
    cls_node = next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == 'PersonalAIOSAPIServer')
    ns = {**vars(run_api), 'APIServerAdapter': APIServerAdapter, 'web': web, 'load_config': lambda: {}}
    exec(compile(ast.Module(body=[cls_node], type_ignores=[]), run_api.__file__, 'exec'), ns)
    ServerCls = ns['PersonalAIOSAPIServer']

    adapter = ServerCls(PlatformConfig(enabled=True, extra={'host': '127.0.0.1', 'port': 0, 'key': 'k' * 32}))
    child = ServerCls(PlatformConfig(enabled=True, extra={'host': '127.0.0.1', 'port': 0, 'key': 'k' * 32}))
    adapter.gateway_runner = SimpleNamespace(adapters={'api_server': adapter}, _profile_adapters={'yimi-guest': {'api_server': child}})
    adapter._check_auth = lambda request: None
    child._check_auth = lambda request: None
    routes = {(m, p): h for m, p, h in adapter._http_route_table()}

    entered, release = threading.Event(), threading.Event()
    fail_commit = [False]
    def gated_activate(home, projections, **kwargs):
        entered.set()
        assert release.wait(5)
        if fail_commit[0]:
            raise OSError('disk write failed')
        return {'status': 'effective', 'revision': projections[0]['revision']}

    monkeypatch.setattr(transport, 'credential', lambda *a: 'rotated-secret')
    monkeypatch.setattr(transport, 'activate', gated_activate)
    proposed = json.loads(projection.read_text())
    proposed['revision'] = 11

    def make_req(payload):
        req = make_mocked_request('POST', '/api/model-settings/activate',
                                  headers={'Authorization': 'Bearer service-secret'})
        req.json = lambda: asyncio.sleep(0, result=payload)
        return req

    async def exercise():
        task = asyncio.create_task(transport.activation_request(
            adapter, make_req({'revision': 11, 'projections': [proposed]})))
        await asyncio.to_thread(entered.wait, 5)
        assert adapter._model_settings_activating is True and child._model_settings_activating is True
        # Vision, aux, call-intent, native /v1/runs, and child adapter admissions all reject with 503 during rotation.
        for path in ('/v1/paios/vision', '/v1/paios/call-intent', '/v1/paios/auxiliary', '/v1/runs'):
            resp = await routes[('POST', path)](make_mocked_request('POST', path))
            assert resp.status == 503, (path, resp.status)
        assert child._draining_response().status == 503
        # Concurrent activation also receives 409 pending without clearing the reservation.
        second = await transport.activation_request(
            adapter, make_req({'revision': 11, 'projections': [proposed]}))
        assert second.status == 409
        release.set()
        ok = await task
        assert ok.status == 200
        assert adapter._model_settings_activating is False and child._model_settings_activating is False

        # Failure/restore also releases the reservation on all adapters.
        entered.clear(); release.clear(); fail_commit[0] = True
        fail_task = asyncio.create_task(transport.activation_request(
            adapter, make_req({'revision': 11, 'projections': [proposed]})))
        await asyncio.to_thread(entered.wait, 5)
        assert adapter._model_settings_activating is True and child._model_settings_activating is True
        release.set()
        err = await fail_task
        assert err.status == 422
        assert adapter._model_settings_activating is False and child._model_settings_activating is False

    asyncio.run(exercise())
