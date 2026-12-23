# AI_NATIVE_SPEC
# role: core
# responsibility: Run host-side release gates on a running stack: live-call drain, native readiness, health, capability wiring, and structural post-checks.
# invariants: Executes all probes via the caller-supplied Compose runner with stage service suffixes and never prints credentials or raw log bodies.
# forbidden: Do not bypass live-call idle checks, leak secrets in probe output, or mutate release pointers from gate checks.
# entry_usage: Imported by release.py and staging_snapshot_restore.py to gate switches and staging acceptance.
"""Host-side release gates on a running stack: drain, native readiness, health and structural post-check.

Every function receives `run(args, **options)`, which executes `docker compose <release inputs> args`, and the
stage's service suffix. Nothing here prints credentials or log bodies.
"""
import json
import re
import subprocess
import time

import release_migrations
from staging_snapshot_stack import call_idle

HERMES_PYTHON = '/opt/hermes/.venv/bin/python'

CAPABILITIES = '''
import json, os, sys, yaml
from pathlib import Path
from runpy import run_path
from capability.sdk.python import yimi_receipt
from integrations.hermes.yimi_gateway import Gateway
root=Path('/opt/paios/capability/packages'); home=Path(os.environ['HERMES_HOME'])
scoped=run_path('/opt/paios/hermes-init.py')['SCOPED_PROFILES']
provider=yaml.safe_load(Path('/opt/paios/hermes-product-config.yaml').read_text())['memory']['provider']
packages={}
for name in json.loads(sys.argv[1]):
 if name != 'yimi':
  extension=json.loads((root/name/'plugin.json').read_text())['extensions']['ai.yimi.capability']
  packages[name]=(extension['runtime']['server'], extension['tools'])
profiles={}
for profile, path in (('default',home),('yimi-build',home/'profiles/yimi-build')):
 config=yaml.safe_load((path/'config.yaml').read_text()); plugin=config['plugins']
 settings=plugin['entries']['yimi-gateway']['settings']; selected=set(config['personal_aios']['capability_tools'])
 catalog=set(Gateway(settings).rpc('catalog')['tools']); available=selected & catalog
 servers=config['mcp_servers']; toolsets=config['platform_toolsets']['api_server']
 required=packages if profile=='default' else {'ts-delivery':packages['ts-delivery']}
 search=config.get('tools',{}).get('tool_search',{})
 profiles[profile]={'search':search.get('enabled')=='on' and search.get('listing')=='off',
  'plugin':{'personal_aios','yimi-gateway'} <= set(plugin['enabled']),
  'memory':config['memory']['provider']==provider, 'identity':settings['profile']==profile,
  'registry':config['personal_aios']['capability_registry'] is True and 'platform_ts' in servers and 'platform_ts' in toolsets
   and 'mcp__platform_ts__paios_capability_registry' in available,
  'packages':{name:all('mcp__'+server+'__'+tool in available for tool in tools) and
   (server in servers and server in toolsets or 'yimi_shared' in toolsets and
    any(arg.startswith(server+'=') for arg in servers.get('yimi_shared',{}).get('args',[])))
              for name,(server,tools) in required.items()}}
children={}
for profile in scoped:
 if profile=='yimi-build': continue
 config=yaml.safe_load((home/'profiles'/profile/'config.yaml').read_text()); plugin=config['plugins']
 children[profile]={'search':config.get('tools',{}).get('tool_search',{}).get('enabled')=='off',
  'plugin':{'personal_aios','yimi-gateway'} <= set(plugin['enabled']),
  'memory':config['memory']['provider']==provider, 'identity':plugin['entries']['yimi-gateway']['settings']['profile']==profile}
passed=os.environ['HERMES_DASHBOARD']=='0' and all(
 row['search'] and row['plugin'] and row['memory'] and row['identity'] and row['registry'] and all(row['packages'].values())
 for row in profiles.values()) and all(all(row.values()) for row in children.values())
print(json.dumps({'passed':passed,'dashboard_disabled':os.environ['HERMES_DASHBOARD']=='0','profiles':profiles,'children':children}))
'''


def capabilities(run, contract, suffix='', env=None):
    if isinstance(contract, dict):
        off = release_migrations.conditional_off(contract, env or {})
        required = [name for name in contract.get('required_capability_packages', []) if name not in off]
    else:
        required = list(contract)
    out = run(['exec', '-T', '--user', '10000', '--workdir', '/tmp',
               'hermes' + suffix, HERMES_PYTHON, '-c', CAPABILITIES, json.dumps(required)],
              capture_output=True, text=True)
    return json.loads(out.stdout)

TASK_WATCHDOG = '''
import {readFileSync,existsSync,accessSync,constants} from 'node:fs';
const token=readFileSync('/run/task-watchdog/token','utf8').trim();
const root='http://127.0.0.1:'+process.env.PAIOS_INTEGRATION_PORT;
const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
const paths=['/internal/admission/background-fence','/internal/hermes/gateway/lifecycle',
 '/internal/payment/executor/checkpoints','/internal/voiceprint/owner','/v1/events/d:1/cancel?session_id=s'];
const snapshot=await fetch(root+'/internal/watchdog/snapshot',{headers,signal:AbortSignal.timeout(20000)});
const denied=await Promise.all(paths.map(async path=>(await fetch(root+path,
 {method:'POST',headers,body:'{}',signal:AbortSignal.timeout(20000)})).status));
let data_writable=true;try{accessSync('/var/lib/paios',constants.W_OK);}catch{data_writable=false;}
const processStatus=readFileSync('/proc/1/status','utf8');
console.log(JSON.stringify({uid:Number(processStatus.match(/^Uid:\\s*(\\d+)/m)[1]),caps:processStatus.match(/^CapEff:\\s*(\\S+)/m)[1],
 docker_socket:existsSync('/var/run/docker.sock'),internal_key:existsSync('/run/secrets/hermes-internal.key'),
 data_writable,snapshot:snapshot.status,denied}));
'''


def task_watchdog(run, suffix=''):
    # The service identity must perform the access check itself.
    result = run(['run', '--rm', '--no-deps', '-T', '--pull', 'never', '--entrypoint', 'node',
                  'task-watchdog' + suffix, '--input-type=module', '-e', TASK_WATCHDOG],
                 capture_output=True, text=True)
    probe = json.loads(result.stdout)
    probe['passed'] = (probe['uid'] == 10002 and int(probe['caps'], 16) == 0 and not probe['docker_socket']
                       and not probe['internal_key'] and not probe['data_writable'] and probe['snapshot'] == 200
                       and all(status == 401 for status in probe['denied']))
    return probe

# Expiring leases and active runs are in-flight work a restart would cut. Persisted process completions survive a
# restart and are delivered afterwards, so they never block a switch.
NATIVE_DRAIN = '''
import json, os, sqlite3, time, urllib.request
from pathlib import Path
home=Path(os.environ['HERMES_HOME']); source=home/'state.db'
with sqlite3.connect(source.as_uri()+'?mode=ro',uri=True) as db:
 db.execute('BEGIN')
 counts={t:db.execute('SELECT COUNT(*) FROM '+t+' WHERE expires_at > ?',(time.time(),)).fetchone()[0] for t in ('session_turn_leases','compression_locks')}
request=urllib.request.Request('http://127.0.0.1:'+os.environ['PAIOS_HERMES_PORT']+'/health/detailed',headers={'Authorization':'Bearer '+Path('/run/secrets/hermes-api.key').read_text().strip()})
with urllib.request.urlopen(request,timeout=10) as r: q=json.load(r)['readiness']['checks']['background_queues']
counts.update({k:q[k] for k in ('active_api_runs','active_delegations')})
print(json.dumps(counts))
'''
ERRANDS = ("import json; from pathlib import Path; files=list(Path('/var/lib/paios/state/errands').iterdir()); "
           "print(json.dumps({'running_errands':sum(p.name.endswith('.running.json') for p in files), "
           "'pending_errands':sum(p.name.endswith('.request.json') for p in files)}))")
# The gateway's own system-notice endpoint on its loopback listener, with the key it already holds (no new channel).
NOTICE = ("import json,os,sys,urllib.request; from pathlib import Path; "
          "r=urllib.request.Request('http://127.0.0.1:'+os.environ['PAIOS_INTEGRATION_PORT']+'/internal/hermes/scheduled-delivery',"
          "data=sys.stdin.buffer.read(),headers={'Authorization':'Bearer '+Path('/run/secrets/hermes-internal.key').read_text().strip(),"
          "'Content-Type':'application/json'}); "
          "print(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(r,timeout=20).read().decode())")
FAULTS = re.compile(r'HERMES_HTTP_401|out of memory|\bpanic\b|Unhandled|L5_.*EXHAUSTED', re.I)


def inside(run, service, interpreter, code):
    return json.loads(run(['exec', '-T', '--user', '10000', '--workdir', '/tmp', service, interpreter, '-c', code],
                          capture_output=True, text=True).stdout)


def containers(run):
    ids = run(['ps', '-a', '-q'], capture_output=True, text=True).stdout.split()
    if not ids:
        raise ValueError('FAIL: no containers')
    return json.loads(subprocess.run(['docker', 'inspect', *ids], check=True, capture_output=True, text=True).stdout)


def drain(run, suffix=''):
    """Owner-call closure through the gateway authority, then in-flight native, errand and fault evidence."""
    call_idle(run, 'gateway' + suffix)
    oom = [r['Config']['Labels']['com.docker.compose.service'] for r in containers(run) if r['State']['OOMKilled']]
    native = inside(run, 'hermes' + suffix, HERMES_PYTHON, NATIVE_DRAIN)
    errands = inside(run, 'gateway' + suffix, 'python3', ERRANDS)
    logs = run(['logs', '--no-color', '--since', '5m', 'gateway' + suffix, 'hermes' + suffix], capture_output=True, text=True).stdout
    report = {'native': native, **errands, 'log_faults': len(FAULTS.findall(logs)), 'oom': oom}
    report['passed'] = not (any(native.values()) or any(errands.values()) or report['log_faults'] or oom)
    return report


def native_ready(run, suffix=''):
    code = ("import{readFile}from'node:fs/promises';"
            "import{loadHostConfiguration}from'/opt/paios/01-product-half-finished/backend/services/personal-aios-integration/src/host-configuration.ts';"
            "import{HermesClient}from'/opt/paios/01-product-half-finished/backend/services/personal-aios-integration/src/hermes-client.ts';"
            "const c=await loadHostConfiguration('/etc/paios/cloud.json');const key=(await readFile(c.hermes_key_file,'utf8')).trim();"
            "const ready=await new HermesClient(c.hermes_base_url,key,c.native_request_timeout_ms,c.max_read_bytes).ready(c.max_request_bytes);"
            "console.log(JSON.stringify({official_native_ready:ready}));process.exitCode=ready?0:1;")
    result = run(['run', '--rm', '--no-deps', '-T', '--pull', 'never', 'gateway' + suffix, 'node', '--input-type=module', '-e', code],
                 capture_output=True, text=True, timeout=120)
    return json.loads(result.stdout.strip().splitlines()[-1])


def wait_health(run, suffix='', attempts=60, interval=5):
    code = ("import os,urllib.request\n"
            "for p,path in (('PAIOS_INTEGRATION_PORT','/health'),('PAIOS_GATEWAY_PORT','/healthz')):\n"
            " assert urllib.request.urlopen('http://127.0.0.1:'+os.environ[p]+path,timeout=5).status==200")
    for attempt in range(1, attempts + 1):
        try:
            run(['exec', '-T', 'gateway' + suffix, 'python3', '-c', code], capture_output=True)
            return {'gateway_health_seconds': (attempt - 1) * interval}
        except subprocess.CalledProcessError:
            time.sleep(interval)
    raise RuntimeError('GATEWAY_HEALTH_TIMEOUT')


def postcheck(run, suffix='', expected=None, core_only=False, edge_forward=False, release=None, services=None):
    """Structural smoke: required services running, healthy and on the accepted immutable images."""
    expected = expected or {}
    required = {s + suffix for s in ('gateway', 'hermes', 'postgres', 'livekit', 'front')}
    if not core_only:
        required |= set(release_migrations.unit_roles(release, services, suffix=suffix)) | ({'frpc'} if edge_forward else set())
    rows, seen, services = containers(run), set(), []
    for r in rows:
        name = r['Config']['Labels']['com.docker.compose.service']
        seen.add(name)
        if core_only and name not in required:
            continue
        state = r['State']
        health = state.get('Health', {}).get('Status', 'none')
        ok = (state['Running'] and not state['OOMKilled'] and health in ('healthy', 'none')
              and (name not in expected or expected[name] == r['Image']))
        services.append({'service': name, 'image': r['Image'], 'ok': ok, 'health': health, 'restarts': r['RestartCount']})
    for service, interpreter, checks in [
            ('gateway', 'python3', "(('PAIOS_INTEGRATION_PORT','/health'),('PAIOS_GATEWAY_PORT','/healthz'))"),
            ('hermes', HERMES_PYTHON, "(('PAIOS_HERMES_PORT','/health'),)")]:
        code = ("import os,urllib.request\nfor p,path in " + checks + ":\n"
                " assert urllib.request.urlopen('http://127.0.0.1:'+os.environ[p]+path,timeout=10).status==200")
        run(['exec', '-T', service + suffix, interpreter, '-c', code], capture_output=True)
    run(['exec', '-T', 'front' + suffix, 'nginx', '-t', '-q'], capture_output=True)
    missing = sorted((required | {name for name in expected if not core_only}) - seen)
    return {'services': services, 'missing': missing,
            'passed': not missing and all(row['ok'] for row in services)}


def notice(run, suffix, body):
    """Accept the gateway's delivered acknowledgement; system events also bind its exact event id."""
    out = run(['exec', '-T', 'gateway' + suffix, 'python3', '-c', NOTICE], input=json.dumps(body), capture_output=True, text=True).stdout
    receipt = json.loads(out.strip().splitlines()[-1])
    if receipt.get('status') != 'delivered' or ('system_event' in body and receipt.get('system_event_id') != body['id']):
        raise ValueError('NOTICE_NOT_ACCEPTED')
    return receipt
