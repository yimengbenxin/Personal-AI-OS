"""The owner's N15 Mac home starts on N16: routes are compared after the locked Hermes resolves them, not by format.

The home is the N15 Mac template and start script exactly as tracked at 07846c835, read from Git (the test skips in
history-free exports); the owner's real Mac configuration and key files are never read. Keys are synthetic.
"""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import yaml

from test_mac_model_settings_first_import_continuity import HERMES_PYTHON, HERMES_SOURCE, ROOT, startup_program

N15 = '07846c835'
N15_AVAILABLE = subprocess.run(['git', 'cat-file', '-e', N15 + '^{commit}'], cwd=ROOT, capture_output=True).returncode == 0
pytestmark = pytest.mark.skipif(not N15_AVAILABLE, reason='requires actual N15 Git artifact 07846c835, absent from history-free exports')


def n15_file(path):
    return subprocess.run(['git', 'show', f'{N15}:{path}'], cwd=ROOT, capture_output=True, text=True, check=True).stdout


# Synthetic values; the authority vault and N15's owner key files hold the same synthetic key per provider.
KEYS = {'deepseek': 'synthetic-deepseek-0001', 'siliconflow': 'synthetic-siliconflow-0002',
        'dashscope': 'synthetic-dashscope-0003', 'vidu': 'synthetic-vidu-0004'}
KEY_FILES = {'deepseek.key': 'deepseek', 'siliconflow.key': 'siliconflow'}
TOKEN = '-'.join(['synthetic', 'service', 'bearer'])


def test_the_n15_start_script_names_the_key_owners_the_continuity_check_maps():
    exported = dict(re.findall(r'export (PAIOS_\w+_API_KEY)="\$\(<\$M/secrets/([\w.]+)\)"',
                               n15_file('deploy/mac-product/bin/start-hermes.sh')))
    spec = importlib.util.spec_from_file_location('cloud_policy', ROOT / 'deploy/cloud/hermes-init.py')
    policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(policy)
    assert exported == policy.LEGACY_MAC_KEY_FILES


def project(tmp_path):
    """The N16 projection of the tracked Mac import, through the real settings CLI."""
    master = tmp_path / 'master.key'
    master.write_bytes(bytes(range(32)))
    master.chmod(0o600)
    output = tmp_path / 'projections'
    subprocess.run(['node', str(ROOT / 'deploy/cloud/model-settings-project.ts'), '--directory', str(tmp_path / 'authority'),
                    '--master', str(master), '--environment', 'mac-n15-home', '--output', str(output), '--profile', 'owner',
                    '--revision', 'current', '--group', 'brain', '--publish', '--bootstrap', '--keys-stdin',
                    '--import', str(ROOT / 'deploy/mac-product/model-settings-import.example.json')],
                   input=json.dumps(KEYS), text=True, capture_output=True, check=True)
    projection = json.loads((output / 'current.json').read_text())
    imported = json.loads((ROOT / 'deploy/mac-product/model-settings-import.example.json').read_text())
    reference = {provider['id']: provider['credential_ref'] for provider in imported['providers']}
    names = {route['key_env']: KEYS[reference[provider]] for provider, route in projection['config']['providers'].items()}
    return output / 'current.json', {binding['handle']: names[binding['name']] for binding in projection['credentials']}


def credential_service(keys):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            ok = self.headers['Authorization'] == 'Bearer ' + TOKEN and body['handle'] in keys
            payload = json.dumps({'key': keys[body['handle']]} if ok else {'error': 'DENIED'}).encode()
            self.send_response(200 if ok else 403)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, 'http://127.0.0.1:%d' % server.server_address[1]


def start_n15_home(tmp_path, edit=lambda home, selected: None, owner_keys=KEY_FILES):
    projection, handles = project(tmp_path)
    selected = json.loads(projection.read_text())['config']
    runtime = tmp_path / 'runtime'
    (runtime / 'hermes-home').mkdir(parents=True)
    (runtime / 'secrets').mkdir()
    home = yaml.safe_load(n15_file('deploy/mac-product/hermes-home/config.yaml'))
    edit(home, selected)
    config_file = runtime / 'hermes-home/config.yaml'
    original = yaml.safe_dump(home, allow_unicode=True, sort_keys=False).encode()
    config_file.write_bytes(original)
    for name, provider in owner_keys.items():
        (runtime / 'secrets' / name).write_text(KEYS[provider] + '\n')
    (runtime / 'secrets/model-settings-service.key').write_text(TOKEN)
    server, url = credential_service(handles)
    try:
        result = subprocess.run(
            [str(HERMES_PYTHON), '-', str(ROOT), str(runtime)], input=startup_program(), text=True, capture_output=True,
            cwd=ROOT, timeout=300,
            env={**os.environ, 'PYTHONPATH': str(HERMES_SOURCE), 'PAIOS_MODEL_SETTINGS_PROJECTION': str(projection),
                 'PAIOS_MODEL_SETTINGS_SERVICE_URL': url, 'PAIOS_MODEL_SETTINGS_TOKEN_FILE': str(runtime / 'secrets/model-settings-service.key'),
                 'NO_PROXY': '127.0.0.1', 'no_proxy': '127.0.0.1'})
    finally:
        server.shutdown()
    for value in KEYS.values():
        assert value not in result.stdout + result.stderr
    return result, config_file, original, home


def owner_fields(home, field):
    """The N15 owner's value of a field N16 must keep. N16's product adds only its own skill-group selection
    (namespaced personal_aios image skills) next to the owner's personal_aios settings."""
    if field != 'personal_aios':
        return home[field]
    product = yaml.safe_load((ROOT / 'deploy/mac-product/hermes-home/config.yaml').read_text())['personal_aios']
    return {**home[field], 'skill_groups': product['skill_groups']}


def explicit_auxiliary(home, selected):
    """N15's format (custom_providers list, legacy key names) with each auxiliary task on its endpoint, so Hermes
    applies the provider body to it as N16's providers dict does: the same requests in the other spelling."""
    legacy = {entry['base_url']: entry['key_env'] for entry in home['custom_providers']}
    for task, route in selected['auxiliary'].items():
        if isinstance(route, dict) and route.get('provider'):
            home['auxiliary'][task] = {'base_url': route['base_url'], 'key_env': legacy[route['base_url']], 'model': route['model']}


def test_a_format_only_n15_home_starts_on_n16_and_keeps_the_owner_fields(tmp_path):
    result, config_file, original, home = start_n15_home(tmp_path, explicit_auxiliary)

    assert result.returncode == 0, result.stderr[-3000:]
    written = yaml.safe_load(config_file.read_bytes())
    assert 'custom_providers' not in written and set(written['providers']) == {'deepseek-paios', 'siliconflow-paios'}
    assert written['model']['default'] == 'deepseek-flash' and written['model_settings']['revision'] == 1
    assert written['auxiliary']['vision']['model'] == 'zai-org/GLM-5.3-Flash'
    assert written['auxiliary']['compression']['model'] == 'deepseek-flash', 'N15 ran compression on the brain route'
    for field in ('agent', 'platform_toolsets', 'mcp_servers', 'plugins', 'personal_aios', 'skills', 'timezone', 'kanban'):
        assert written[field] == owner_fields(home, field), field
    backups = list((config_file.parent / 'backups/config').glob('mac-model-settings.*'))
    assert len(backups) == 1 and (backups[0] / 'before.yaml').read_bytes() == original


def test_the_tracked_n15_home_starts_with_the_owner_approval_of_the_auxiliary_body(tmp_path):
    """Auxiliary requests carry the provider-level thinking and max_tokens, as on the cloud."""
    result, config_file, original, home = start_n15_home(tmp_path)

    assert result.returncode == 0, result.stderr[-3000:]
    written = yaml.safe_load(config_file.read_bytes())
    assert 'custom_providers' not in written and written['auxiliary']['compression']['model'] == 'deepseek-flash'
    for field in ('agent', 'platform_toolsets', 'mcp_servers', 'plugins', 'personal_aios', 'timezone'):
        assert written[field] == owner_fields(home, field), field


def change_vision_model(home, selected):
    home['auxiliary']['vision']['model'] = 'zai-org/GLM-4.6V'


def change_brain_endpoint(home, selected):
    home['custom_providers'][0]['base_url'] = 'https://deepseek.invalid/v1'


def drop_brain_thinking(home, selected):
    del home['custom_providers'][0]['extra_body']['thinking']


def unapproved_auxiliary_parameter(home, selected):
    home['auxiliary']['approval'] = {'extra_body': {'top_p': 0.5}}


def test_any_other_real_difference_still_refuses_and_names_the_fields(tmp_path):
    for edit, path in ((change_vision_model, 'auxiliary.vision/model'), (change_brain_endpoint, 'model/base_url'),
                       (drop_brain_thinking, 'model/parameters/extra_body'),
                       (unapproved_auxiliary_parameter, 'auxiliary.approval/parameters/top_p')):
        case = tmp_path / edit.__name__
        case.mkdir()
        result, config_file, original, _ = start_n15_home(case, edit)
        assert result.returncode != 0, edit.__name__
        assert 'MODEL_SETTINGS_CONTINUITY_DIFFERENCE' in result.stderr, result.stderr[-2000:]
        differences = json.loads(result.stderr.split('ValueError: MODEL_SETTINGS_CONTINUITY_DIFFERENCE: ', 1)[1].splitlines()[0])
        assert any(item['path'].startswith(path) for item in differences), (edit.__name__, differences)
        assert config_file.read_bytes() == original


def test_a_different_owner_key_refuses_without_writing(tmp_path):
    result, config_file, original, _ = start_n15_home(tmp_path, owner_keys={'deepseek.key': 'siliconflow', 'siliconflow.key': 'siliconflow'})
    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_CREDENTIAL_MISMATCH' in result.stderr
    assert config_file.read_bytes() == original
