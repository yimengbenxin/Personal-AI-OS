"""Run the native Hermes tool loop against a fake model and execute its fixture tool."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).parents[2]


@pytest.mark.parametrize('fixture_bytes', [0, 196608])
def test_fake_model_build_register_use_repair_revert(tmp_path, fixture_bytes):
    native = Path(os.environ['PAIOS_NATIVE_SOURCE_TEST_ROOT'])
    script = r'''
import importlib.util, json, os, subprocess, sys, threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
root, home = Path(sys.argv[1]), Path(sys.argv[2])
fixture_bytes = int(sys.argv[3])
sys.path.insert(0,str(root/'integrations/hermes/personal_aios'))
import model_task_admission
model_task_admission.preflight=lambda role: None  # This loop's external budget-service fixture admits the build.
def module(name, path):
 spec=importlib.util.spec_from_file_location(name,path)
 value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
builder=module('workshop_builder',root/'integrations/hermes/personal_aios/workshop_builder.py')
lifecycle=module('tool_lifecycle',root/'integrations/hermes/personal_aios/tool_lifecycle.py')
init=module('builder_init',root/'deploy/cloud/workshop-builder-init.py')
state={'phase':0,'calls':0,'headers':[],'tools':[],'value':'original'}
class Model(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_POST(self):
  body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
  print('fixture HTTP:',self.path,sorted(body),flush=True)
  if self.path=='/api/show':
   assert set(body)=={'name'},sorted(body)
   self.send_response(404);self.send_header('Content-Length','0');self.end_headers();return
  assert self.path=='/v1/chat/completions',self.path
  assert body['model']=='fixture-model',body.get('model')
  state['instructions']='\n'.join(str(m.get('content','')) for m in body['messages'] if m.get('role')=='system')
  for msg in body['messages']:
   if msg.get('role')=='tool': print('fixture tool result:',msg.get('content'),flush=True)
  state['headers'].append(self.headers.get('x-opencode-session'))
  phase=state['phase'];state['phase']+=1;state['calls']+=1
  doc='---\nname: fixture-tool\ndescription: Run the fixture converter and its regression checks.\nadapter_modules: []\n---\nRun scripts/run.py; verify with scripts/test.py.\n'
  if fixture_bytes:
   doc=doc.replace('adapter_modules: []', 'adapter_modules: []\nbudget_reason: The offline converter needs its complete reference fixture.')
  value=state['value']
  code=f'print({value!r})\n'
  test='import subprocess,sys\nresult=subprocess.run([sys.executable,"scripts/run.py"],capture_output=True,text=True)\nassert result.returncode==0\nassert result.stdout=='+repr(value+'\n')+'\n'
  if phase==0: name,args='skills_hub',{'action':'search','value':'fixture converter'}
  elif phase==1:
   first={'action':'create','name':'fixture-tool','category':'workshop','content':doc} if value=='original' else {'action':'patch','name':'fixture-tool','content':doc}
   name,args='skill_manage',{'action':'create','name':'fixture-tool','operations':[first,{'action':'write_file','name':'fixture-tool','file_path':'scripts/run.py','file_content':code},{'action':'write_file','name':'fixture-tool','file_path':'scripts/test.py','file_content':test}]}
   if fixture_bytes:
    args['operations'].append({'action':'write_file','name':'fixture-tool','file_path':'references/fixture.txt','file_content':'x'*fixture_bytes})
  elif phase==2:
   name,args='terminal',{'command':'python scripts/test.py'}
  else:
   message={'role':'assistant','content':'Fixture found, built and tested.'}
   name=None
  if name:
   state['tools'].append(name)
   message={'role':'assistant','content':None,'tool_calls':[{'id':'call_'+str(phase),'type':'function','function':{'name':name,'arguments':json.dumps(args)}}]}
  response={'id':'fake','object':'chat.completion','created':1,'model':body['model'],'choices':[{'index':0,'message':message,'finish_reason':'tool_calls' if name else 'stop'}],'usage':{'prompt_tokens':200,'completion_tokens':30,'total_tokens':230}}
  if body.get('stream'):
   delta=dict(message)
   if name:delta['tool_calls']=[{**message['tool_calls'][0],'index':0}]
   chunk={'id':'fake','object':'chat.completion.chunk','created':1,'model':body['model'],'choices':[{'index':0,'delta':delta,'finish_reason':None}]}
   end={**chunk,'choices':[{'index':0,'delta':{},'finish_reason':'tool_calls' if name else 'stop'}]}
   data=('data: '+json.dumps(chunk)+'\n\ndata: '+json.dumps(end)+'\n\ndata: [DONE]\n\n').encode()
  else:data=json.dumps(response).encode()
  self.send_response(200);self.send_header('Content-Type','text/event-stream' if body.get('stream') else 'application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
server=ThreadingHTTPServer(('127.0.0.1',0),Model)
thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
os.environ['HERMES_HOME']=str(home)
projection={'environment_id':'fixture','profile':'builder','revision':1,'group':'build','configured':True,
 'config':{'model':{'default':'fixture-model','provider':'fixture-builder','base_url':f'http://127.0.0.1:{server.server_port}/v1',
  'context_length':262144,'request_overrides':{'max_tokens':8192,'temperature':0,'extra_body':{'thinking':{'type':'disabled'}}}},
 'providers':{'fixture-builder':{'api':f'http://127.0.0.1:{server.server_port}/v1','key_env':'TEST_BUILDER_KEY',
 'transport':'chat_completions','session_affinity_header':'x-opencode-session'}},'fallback_providers':[],
 'auxiliary':{'title_generation':{'enabled':False},'vision':{'enabled':False},'compression':{'enabled':False}}},
 'credentials':[{'name':'TEST_BUILDER_KEY','handle':'test-build-handle'}]}
home.mkdir(parents=True,exist_ok=True)
projection_path=home/'authority.json';projection_path.write_text(json.dumps(projection))
os.environ['PAIOS_MODEL_SETTINGS_PROJECTION']=str(projection_path)
config=init.prepare_builder_home(home, home/'access')
from hermes_cli.env_loader import install_profile_secret_source_values
for profile in (home,home/'workshop'):install_profile_secret_source_values(profile,{'TEST_BUILDER_KEY':'synthetic-not-a-secret'})
import yaml
config['workshop']={'repair':{**projection['config']['model'],'model':'repair-only-fixture','fallback_providers':[]}}
config['compression']={'enabled':False}
for profile in (home,home/'workshop'):
 (profile/'config.yaml').write_text(yaml.safe_dump(config))
from hermes_cli import skills_hub
from tools import skills_hub_search
skills_hub.do_search=lambda query,console:console.print('Fixture discovery: no reusable tool')
skills_hub_search.create_source_router=lambda auth=None:[]
# Replace only the external SSH boundary. Execute real fixture code in a private local directory.
import tools.terminal_tool as terminal
from tools.registry import registry
def execute(args,**kwargs):
 tool=home/'skills/workshop/fixture-tool'
 result=subprocess.run([sys.executable,'scripts/test.py'],cwd=tool,capture_output=True,text=True,timeout=10)
 return json.dumps({'exit_code':result.returncode,'output':result.stdout+result.stderr})
registry.register(name='terminal',toolset='terminal',schema=terminal.TERMINAL_SCHEMA,handler=execute,override=True)
try:
 candidate=builder.build_tool({'name':'fixture-tool','input':'Build a reusable fixture converter with synthetic data.'})
 assert candidate['budget']['status']=='ready'
 assert bool(candidate['budget']['overruns'])==bool(fixture_bytes)
 assert state['tools']==['skills_hub','skill_manage','terminal'],state
 assert 'adapter_modules' in state['instructions'] and '200 physical lines' in state['instructions']
 assert 'JSON／HTML／纯文本' in state['instructions']
 assert state['calls']==4 and len(set(state['headers']))==1 and state['headers'][0]
 from hermes_constants import set_hermes_home_override,reset_hermes_home_override
 token=set_hermes_home_override(home/'production')
 def verify(path):
  result=subprocess.run([sys.executable,'scripts/test.py'],cwd=path,capture_output=True,text=True,timeout=10)
  return {'success':result.returncode==0,'output':result.stdout+result.stderr}
 try:
  release=lifecycle.ToolLifecycle(verify)
  pending=release.stage(candidate['name'],candidate['files'])['pending_id']
  assert release.test(pending)['success'];assert release.promote(pending)['success']
  path=Path(release.status('fixture-tool')['path'])
  assert subprocess.check_output([sys.executable,path/'scripts/run.py'],text=True)=='original\n'
  # A real dependency-style outage is observable by the monitor; the tool itself stays unchanged.
  run=path/'scripts/run.py';saved=run.read_text();run.write_text('raise RuntimeError("outage")\n')
  assert release.monitor('fixture-tool')['verification']['success'] is False
  run.write_text(saved)
 finally:reset_hermes_home_override(token)
 state.update(phase=0,value='repaired',tools=[])
 # A fresh builder recovers reusable source from the production skill, without owner context.
 import shutil
 shutil.rmtree(home/'skills/workshop/fixture-tool')
 repaired=builder.build_tool({'name':'fixture-tool','input':'Repair the fixture converter with synthetic data.','files':candidate['files']})
 assert len(set(state['headers']))==2
 token=set_hermes_home_override(home/'production')
 try:
  pending=release.stage(repaired['name'],repaired['files'])['pending_id']
  assert release.test(pending)['success'];assert release.promote(pending)['success']
  assert subprocess.check_output([sys.executable,path/'scripts/run.py'],text=True)=='repaired\n'
  assert release.revert('fixture-tool')['success']
  assert subprocess.check_output([sys.executable,path/'scripts/run.py'],text=True)=='original\n'
 finally:reset_hermes_home_override(token)
 # Exercise the plugin bridge across build, production and scratch-test profile contexts.
 sys.path.insert(0,str(root/'integrations/hermes'))
 from personal_aios import workshop
 os.environ['PAIOS_BUILDER_URL']='https://fixture.invalid'
 config['personal_aios']={'builder_url':'https://fixture.invalid','builder_token_file':'unused'}
 (home/'config.yaml').write_text(yaml.safe_dump(config))
 def remote(path,body,config=None):
  assert config['builder_url']=='https://fixture.invalid'
  import tempfile
  with tempfile.TemporaryDirectory() as directory:
   folder=Path(directory)
   for name,content in body.items():
    path=folder/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_text(content)
   return verify(folder)
 workshop.builder_request=remote
 handlers={}
 from integrations.hermes import yimi_call_context as yimi_gateway
 ids={'session_id':'build-session','task_id':'build-task','turn_id':'build-turn',
      'tool_call_id':'build-call','api_request_id':'build-request'}
 yimi_gateway.current_call=lambda fields=None:dict(ids)
 def bound_context(action,body):
  assert action=='tool-context' and body==ids
  return {'workshop':{'build_home':str(home),'publication_home':str(home/'production')}}
 workshop.register(SimpleNamespace(register_tool=lambda name,toolset,schema,fn:handlers.update({name:fn})),
                   SimpleNamespace(_gateway_request=bound_context))
 hub=handlers['skills_hub']
 token=set_hermes_home_override(home/'production')
 try:pending=release.stage(repaired['name'],repaired['files'])['pending_id']
 finally:reset_hermes_home_override(token)
 assert json.loads(hub({'action':'test','value':pending}))['success']
 assert json.loads(hub({'action':'promote','value':pending}))['success']
 assert json.loads(hub({'action':'monitor','value':'fixture-tool'}))['verification']['success']
 assert json.loads(hub({'action':'revert','value':''}))['success']
 # Execute the actual sandbox-verifier command at a local SSH seam, including failure propagation.
 def sandbox(command,stdin_data,**kwargs):
  assert len(command)<4096
  command=command.replace('dir="/workshop"','dir='+json.dumps(str(home)))
  result=subprocess.run(command,input=stdin_data,shell=True,capture_output=True,text=True,timeout=10)
  return {'returncode':result.returncode,'output':result.stdout+result.stderr}
 terminal.ensure_task_env=lambda task:SimpleNamespace(execute=sandbox)
 checked=builder.test_tool({**candidate['files'],'assets/payload.txt':'x'*131072})
 assert checked['success'],checked
 assert not builder.test_tool({**candidate['files'],'scripts/test.py':'assert False, "broken"\n'})['success']
 print('find-build-test-register-use-break-repair-revert passed')
finally:server.shutdown();server.server_close()
'''
    result = subprocess.run([sys.executable, '-B', '-c', script, str(ROOT), str(tmp_path / 'home'), str(fixture_bytes)],
        cwd=native, env={**os.environ, 'PYTHONPATH': os.pathsep.join((str(native), str(ROOT))), 'PYTHONDONTWRITEBYTECODE': '1',
                         'HERMES_HOME': str(tmp_path / 'home'), 'HERMES_DISABLE_LAZY_INSTALLS': '1'},
        capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'find-build-test-register-use-break-repair-revert passed' in result.stdout


@pytest.mark.parametrize('workshop, expected_model, shallow', [(None, 'm', True), ({}, 'm', False),
    ({'repair_model': 'stronger-fixture'}, 'stronger-fixture', True)])
def test_product_repair_queues_the_committed_patch_on_the_accepted_base(tmp_path, monkeypatch,
                                                                      workshop, expected_model, shallow):
    sys.path.insert(0, str(ROOT / 'integrations/hermes/personal_aios'))
    import workshop_builder as builder
    import run_agent
    import hermes_cli.config as hermes_config
    import tools.terminal_tool as terminal
    spool = tmp_path / 'requests'
    spool.mkdir()
    source, fixture = tmp_path / 'source.git', tmp_path / 'fixture'
    subprocess.run(['git', 'init', '--bare', str(source)], check=True, capture_output=True)
    subprocess.run(['git', 'init', str(fixture)], check=True, capture_output=True)
    packages = ('phase0/gateway', 'services/personal-aios-integration', 'services/platform-data', 'services/qwen-embedded')
    for package in packages:
        file = fixture / '01-product-half-finished/backend' / package / 'fixture.txt'
        file.parent.mkdir(parents=True)
        file.write_text('accepted source\n')
    (fixture / '.gitignore').write_text('node_modules\n')
    subprocess.run(['git', '-C', str(fixture), 'add', '.'], check=True)
    subprocess.run(['git', '-C', str(fixture), '-c', 'user.name=fixture', '-c', 'user.email=f@paios.invalid',
                    'commit', '-m', 'accepted base'], check=True, capture_output=True)
    base = subprocess.check_output(['git', '-C', str(fixture), 'rev-parse', 'HEAD'], text=True).strip()
    subprocess.run(['git', '-C', str(source), 'fetch', str(fixture), 'HEAD:refs/paios/accepted'], check=True,
                   capture_output=True)
    if shallow:
        (source / 'shallow').write_text(base + '\n')
    (spool / 'base.json').write_text(json.dumps({'commit': base}))
    import release_preflight
    monkeypatch.setattr(release_preflight, 'prepare', lambda selected, request_id: {
        'request_id': request_id, 'base': base, 'parity': {'equal': True}})
    monkeypatch.setenv('PAIOS_RELEASE_REQUESTS', str(spool))
    import hermes_cli.runtime_provider as native_runtime
    monkeypatch.setattr(native_runtime, 'resolve_runtime_with_fallback', lambda *args, **kwargs: ({
        'provider': 'p', 'base_url': 'u', 'api_key': 'fixture', 'api_mode': 'chat_completions',
        'request_overrides': {'extra_headers': {'x-opencode-session': 'native-fixture'}}}, None))
    seen = {}
    class Agent:
        def __init__(self, **options):
            seen['options'] = options
        def run_conversation(self, text):
            seen['input'] = text
            prepare = seen['options']['ephemeral_system_prompt'].split('Prepare the source once: ', 1)[1].split('. Reproduce the failure first', 1)[0]
            prepare = prepare.replace('/srv/source.git', str(source))
            workspace = tmp_path / re.search(r'/workshop/(repair-[0-9a-f]+)', prepare).group(1)
            seen['workspace'] = workspace
            prepare = re.sub(r'/workshop/repair-[0-9a-f]+', str(workspace), prepare)
            execution = subprocess.run(prepare, shell=True, text=True, capture_output=True, timeout=15)
            assert execution.returncode == 0, execution.stdout + execution.stderr
            assert (workspace / '.git/shallow').exists() is shallow
            if shallow:
                assert (workspace / '.git/shallow').read_text() == base + '\n'
            assert (workspace / '.git/objects/info/alternates').read_text().strip() == str(source / 'objects')
            assert not list((workspace / '.git/objects/pack').glob('*'))
            assert (workspace / '01-product-half-finished/backend/phase0/gateway/fixture.txt').read_text() == 'accepted source\n'
            assert (workspace / 'node_modules').is_symlink()
            assert (workspace / '.gitignore').read_text() == (fixture / '.gitignore').read_text()
            ignored = subprocess.run(['git', '-C', str(workspace), '-c', 'core.excludesFile=/dev/null',
                                      'check-ignore', '--verbose', 'node_modules'],
                                     text=True, capture_output=True)
            assert ignored.returncode == 0 and ignored.stdout.startswith('.gitignore:'), ignored.stdout + ignored.stderr
            return {'completed': not seen.get('failed'), 'final_response': 'fixed the timestamp unit'}
        def close(self):
            pass
    patch_text = 'From 0000 Mon Sep 17 00:00:00 2001\n--- a/x.py\n+++ b/integrations/x.py\n@@ -1 +1 @@\n-a\n+b\n'
    class Environment:
        def execute(self, command, **options):
            if command.startswith('rm -rf -- '):
                shutil.rmtree(seen['workspace'])
                return {'returncode': 0, 'output': ''}
            seen['export'] = command
            return {'returncode': 1 if seen.get('export_fails') else 0, 'output': patch_text}
    monkeypatch.setattr(run_agent, 'AIAgent', Agent)
    config = {'model': {'default': 'm', 'provider': 'p', 'base_url': 'u'}, 'agent': {}}
    config['workshop'] = {'repair': {'provider':'p','model':expected_model,'base_url':'u',
        'api_mode':'chat_completions','fallback_providers':[],'request_overrides':{}}}
    monkeypatch.setattr(hermes_config, 'load_config', lambda: config)
    monkeypatch.setattr(terminal, 'ensure_task_env', lambda task: Environment())
    monkeypatch.setattr(terminal, '_evict_environment_for_task', lambda task: None)
    origin = {'kind': 'system_selfcheck', 'principal_id': 'owner-1', 'device_id': 'phone-1',
              'origin_processed_event_id': 'd:delegated-owner', 'failed_card': 'failed-child:0',
              'title': 'Read weather', 'evidence_ref': {'tool': 'session_search', 'session_id': 'failed-child'}}
    result = builder.repair_product({'input': '摄像头画面总是超时', 'origin': origin})
    assert not seen['workspace'].exists()
    assert seen['options']['model'] == expected_model
    assert (seen['options']['provider'], seen['options']['base_url'], seen['options']['api_key'],
            seen['options']['api_mode']) == ('p', 'u', 'fixture', 'chat_completions')
    assert config['model']['default'] == 'm'
    queued = spool / result['request_id']
    assert json.loads((queued / 'request.json').read_text())['base'] == base
    assert json.loads((queued / 'request.json').read_text())['origin'] == origin
    assert 'system self-check of failed-child:0' in seen['options']['ephemeral_system_prompt']
    assert "in the owner's words" not in seen['options']['ephemeral_system_prompt']
    assert (queued / 'candidate.patch').read_text() == patch_text and result['files'] == ['integrations/x.py']
    assert f'git checkout --detach {base}' in seen['options']['ephemeral_system_prompt']
    instructions = seen['options']['ephemeral_system_prompt']
    assert 'ln -s /opt/paios-test-deps/$package/node_modules' in instructions
    for package in ('phase0/gateway', 'services/personal-aios-integration', 'services/platform-data', 'services/qwen-embedded'):
        assert package in instructions
    assert 'node --test --test-concurrency=1' in instructions and 'Do not download Node' in instructions
    assert 'skills_hub' not in seen['options']['enabled_toolsets'] and seen['input'] == '摄像头画面总是超时'
    assert f'merge-base --is-ancestor {base} HEAD' in seen['export']
    assert builder.release_status({'request_id': result['request_id']})['status'] == 'queued'
    (queued / 'result.json').write_text(json.dumps({'steps': {'source': 'passed'}, 'failure': 'RuntimeError: SUITES_FAILED'}))
    assert builder.release_status({'request_id': result['request_id']})['failure'] == 'RuntimeError: SUITES_FAILED'
    for bad in ({'input': ''}, {'input': 'x', 'base': base}):
        try:
            builder.repair_product(bad)
        except builder.BuilderRefusal:
            continue
        raise AssertionError('accepted an invalid repair request')
    seen['export_fails'] = True
    try:
        builder.repair_product({'input': 'no change', 'origin': origin})
    except builder.BuilderRefusal as error:
        assert 'no committed change' in str(error)
    else:
        raise AssertionError('queued a repair without a committed change')
    assert not seen['workspace'].exists()
    seen['failed'] = True
    with pytest.raises(RuntimeError, match='Repair did not complete'):
        builder.repair_product({'input': 'repair failed', 'origin': origin})
    assert not seen['workspace'].exists()
    assert list(spool.glob('*/request.json')) == [queued / 'request.json']


def test_builder_activation_status_codes_draft_cleanup_and_atomic_rollback(tmp_path, monkeypatch):
    import threading
    from types import SimpleNamespace
    from urllib.error import HTTPError
    from urllib.request import Request, urlopen

    sys.path.insert(0, str(ROOT / 'integrations/hermes/personal_aios'))
    import workshop_builder as builder
    from integrations.hermes.personal_aios import workshop

    service_token = tmp_path / 'model-service.key'
    service_token.write_text('model-service-secret')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(service_token))
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))

    entered, release = threading.Event(), threading.Event()
    monkeypatch.setattr(builder, 'test_tool', lambda body: (entered.set(), release.wait(5), {'success': True})[2])
    server = builder.builder_server(('127.0.0.1', 0), 'builder-secret')
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f'http://127.0.0.1:{server.server_port}'

    def post(path, token, body):
        req = Request(base + path, data=json.dumps(body).encode(),
                      headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
        try:
            with urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except HTTPError as err:
            return err.code, json.loads(err.read())

    holder = threading.Thread(target=lambda: post('/test', 'builder-secret', {'SKILL.md': 'x'}))
    holder.start()
    try:
        assert entered.wait(5)
        status, body = post('/api/model-settings/activate', 'model-service-secret', {'revision': 2, 'projections': []})
        assert (status, body) == (409, {'status': 'pending'})
        status_other, body_other = post('/test', 'builder-secret', {'SKILL.md': 'y'})
        assert (status_other, body_other) == (503, {'error': 'busy'})
    finally:
        release.set()
        holder.join(5)

    bad_status, bad_body = post('/api/model-settings/activate', 'model-service-secret',
                                {'revision': 2, 'projections': [{'group': 'brain', 'revision': 2}]})
    assert bad_status == 422 and bad_body['status'] == 'failed'

    # Empty projections and mismatched revision fail 422 BEFORE shutting down cached clients; credential TimeoutError -> 422.
    import agent.auxiliary_client as aux_client
    import model_transport as mt
    shutdowns = []
    monkeypatch.setattr(aux_client, 'shutdown_cached_clients', lambda: shutdowns.append(1))
    for invalid_payload in (
        {'revision': 2, 'projections': []},
        {'revision': 2, 'projections': [{'group': 'build', 'revision': 3}]},
    ):
        st, bd = post('/api/model-settings/activate', 'model-service-secret', invalid_payload)
        assert st == 422 and bd['status'] == 'failed'
    assert shutdowns == []

    (tmp_path / 'config.yaml').write_text('model: {default: old}\n')
    build_proj = {
        'environment_id': 'test', 'profile': 'builder', 'revision': 2, 'group': 'build', 'configured': True,
        'config': {'model': {'default': 'm', 'provider': 'p', 'base_url': 'https://p.invalid/v1'},
                   'providers': {'p': {'api': 'https://p.invalid/v1', 'transport': 'chat_completions', 'key_env': 'K'}},
                   'fallback_providers': []},
        'credentials': [{'name': 'K', 'handle': 'h-2'}],
    }
    monkeypatch.setattr(mt, 'credential', lambda *a: (_ for _ in ()).throw(TimeoutError('credential fetch timed out')))
    to_status, to_body = post('/api/model-settings/activate', 'model-service-secret',
                              {'revision': 2, 'projections': [build_proj]})
    assert (to_status, to_body) == (422, {'status': 'failed', 'error': 'TimeoutError'})

    # Request-body read timeout still returns HTTP 408.
    import socket as _sock
    slow_server = builder.builder_server(('127.0.0.1', 0), 'builder-secret', read_timeout=0.05)
    slow_thread = threading.Thread(target=slow_server.serve_forever, daemon=True)
    slow_thread.start()
    try:
        with _sock.create_connection(('127.0.0.1', slow_server.server_port), timeout=2) as conn:
            conn.sendall(b'POST /test HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer builder-secret\r\nContent-Length: 100\r\n\r\n{')
            raw_resp = conn.makefile('rb').read()
        assert b'408' in raw_resp and b'"timeout"' in raw_resp
    finally:
        slow_server.shutdown()
        slow_server.server_close()

    server.shutdown()
    server.server_close()

    # Stale draft files from an aborted build are cleared on the next build_tool() run.
    import hermes_cli.config as hermes_config
    import hermes_constants
    import run_agent
    monkeypatch.setattr(builder, '_admit_build', lambda: None)
    monkeypatch.setattr(hermes_config, 'load_config', lambda: {
        'terminal': {'backend': 'yimi-workshop', 'owner_out': False},
        'plugins': {'enabled': []}, 'model': {'default': 'm'}, 'agent': {}})
    import gateway.run as gateway_run
    monkeypatch.setattr(gateway_run, '_resolve_runtime_agent_kwargs', lambda: {'model': 'm'})
    stale_dir = tmp_path / 'skills/workshop/clean-me'
    (stale_dir / 'scripts').mkdir(parents=True)
    (stale_dir / 'stale.txt').write_text('leftover')

    class FakeBuildAgent:
        def __init__(self, **kwargs):
            pass
        def run_conversation(self, prompt):
            assert not (stale_dir / 'stale.txt').exists()
            (stale_dir / 'scripts').mkdir(parents=True, exist_ok=True)
            (stale_dir / 'SKILL.md').write_text('---\nname: clean-me\ndescription: clean.\nadapter_modules: []\n---\n')
            (stale_dir / 'scripts/test.py').write_text('assert True\n')
            return {'completed': True, 'final_response': 'built'}
        def close(self):
            pass

    monkeypatch.setattr(run_agent, 'AIAgent', FakeBuildAgent)
    token = hermes_constants.set_hermes_home_override(tmp_path)
    try:
        exported = builder.build_tool({'name': 'clean-me', 'input': 'Build clean-me'})
    finally:
        hermes_constants.reset_hermes_home_override(token)
    assert 'stale.txt' not in exported['files'] and 'scripts/test.py' in exported['files']

    # release_rollback writes atomically into spool / 'rollback' without leaving .tmp files.
    spool = tmp_path / 'release-spool'
    (spool / 'rollback').mkdir(parents=True)
    monkeypatch.setenv('PAIOS_RELEASE_SPOOL', str(spool))
    from integrations.hermes import yimi_call_context
    monkeypatch.setattr(yimi_call_context, 'current_call', lambda fields=None: {'session_id': 's', 'task_id': 't', 'turn_id': 'u', 'tool_call_id': 'c', 'api_request_id': 'a'})
    handlers = {}
    provider = SimpleNamespace(
        _gateway_request=lambda op, body: {'context': {'run_id': 'r', 'session_id': 's'}},
        _request=lambda path, body: {'allow_owner_mutation': True, 'owner_request_text': '换回上一版'}
            if path == '/internal/hermes/schedule-context' else {},
    )
    monkeypatch.setattr(workshop, 'publish_receipt', lambda *args, **kwargs: None, raising=False)
    import integrations.hermes.personal_aios as paios_pkg
    monkeypatch.setattr(paios_pkg, 'publish_receipt', lambda *args, **kwargs: None)
    workshop.register(SimpleNamespace(register_tool=lambda n, ts, s, fn: handlers.update({n: fn})), provider)
    rollback_out = json.loads(handlers['skills_hub']({'action': 'release_rollback', 'value': 'rollback'}))
    assert rollback_out['status'] == 'queued'
    written_files = list((spool / 'rollback').iterdir())
    assert len(written_files) == 1 and not written_files[0].name.startswith('.')
    assert json.loads(written_files[0].read_text())['reason'] == '换回上一版'
