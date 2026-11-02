"""First authority import must refuse to silently replace an unproven live model route."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import yaml


ROOT = Path(__file__).parents[2]
HERMES_SOURCE = Path(os.environ.get('HERMES_NATIVE_SOURCE', os.environ.get('HERMES_SOURCE', ROOT / '.scratch/hermes-source')))
HERMES_PYTHON = Path(os.environ.get('PAIOS_NATIVE_TEST_PYTHON', sys.executable))


def startup_program() -> str:
    script = (ROOT / 'deploy/mac-product/bin/start-hermes.sh').read_text()
    assert "<<'PY'" in script
    return script.split("<<'PY'\n", 1)[1].split('\nPY\n', 1)[0]


KEY_NAME = 'PAIOS_MODEL_KEY_0123456789ABCDEF01234567'


def matching_route(*, credentials=False):
    model = {'default': 'authority-model', 'provider': 'authority-provider',
             'base_url': 'https://authority.invalid/v1',
             'request_overrides': {'max_tokens': 8192}}
    provider = {'api': 'https://authority.invalid/v1', 'transport': 'chat_completions'}
    if credentials:
        model['key_env'] = KEY_NAME
        provider['key_env'] = KEY_NAME
    return {
        'model': model,
        'providers': {'authority-provider': provider},
        'fallback_providers': [],
        'auxiliary': {'title_generation': {'enabled': False, 'model_upgrade_enabled': False}},
    }


def matching_existing(selected):
    existing = json.loads(json.dumps(selected))
    # Mac product defaults already have these selector values before first authority import.
    existing['auxiliary'] = {'title_generation': {'enabled': False, 'model_upgrade_enabled': False}}
    return existing


def run_startup(tmp_path, existing, selected=None, *, authority_key=None, owner_key=None):
    runtime = tmp_path / 'runtime'
    home = runtime / 'hermes-home'
    home.mkdir(parents=True)
    selected = selected or matching_route()
    config_file = home / 'config.yaml'
    original_bytes = None
    if existing is not None:
        original_bytes = yaml.safe_dump(json.loads(json.dumps(existing)), sort_keys=False).encode()
        config_file.write_bytes(original_bytes)
    service = {}
    if authority_key is not None:
        # The existing credential owners: N15's owner key file and the authority's credential service (synthetic keys).
        (runtime / 'secrets').mkdir()
        (runtime / 'secrets/deepseek.key').write_text(owner_key + '\n')
        token = runtime / 'secrets/model-settings-service.key'
        token.write_text('synthetic-service-token')
        service = {'PAIOS_MODEL_SETTINGS_SERVICE_URL': credential_service(authority_key),
                   'PAIOS_MODEL_SETTINGS_TOKEN_FILE': str(token), 'NO_PROXY': '127.0.0.1', 'no_proxy': '127.0.0.1'}
    projection = {
        'environment_id': 'synthetic-first-import', 'profile': 'owner', 'revision': 1,
        'group': 'brain', 'configured': True,
        'credentials': ([{'name': KEY_NAME, 'handle': 'synthetic-handle'}]
                        if any('key_env' in value for value in selected.values()
                               if isinstance(value, dict)) else []),
        'config': selected,
    }
    projection_file = tmp_path / 'current.json'
    projection_file.write_text(json.dumps(projection))
    result = subprocess.run(
        [str(HERMES_PYTHON), '-', str(ROOT), str(runtime)], input=startup_program(),
        text=True, capture_output=True, cwd=ROOT,
        env={**os.environ, 'PYTHONPATH': str(HERMES_SOURCE), **service,
             'PAIOS_MODEL_SETTINGS_PROJECTION': str(projection_file)},
    )

    return result, config_file, original_bytes


def credential_service(key):
    """A synthetic model-settings credential endpoint: returns the key only for the projected handle and token."""
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            ok = (self.headers['Authorization'] == 'Bearer synthetic-service-token' and body['handle'] == 'synthetic-handle')
            payload = json.dumps({'key': key} if ok else {'error': 'MODEL_SETTINGS_CREDENTIAL_SCOPE_DENIED'}).encode()
            self.send_response(200 if ok else 403)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return 'http://127.0.0.1:%d' % server.server_address[1]


def test_first_import_refuses_projection_that_differs_from_existing_brain_route(tmp_path):
    result, config_file, original_bytes = run_startup(tmp_path, {
        'model': {'default': 'actual-brain-model', 'provider': 'actual-brain-provider',
                  'base_url': 'https://actual-brain.invalid/v1',
                  'request_overrides': {'max_tokens': 4096}},
        'providers': {'actual-brain-provider': {'api': 'https://actual-brain.invalid/v1',
                                               'transport': 'chat_completions'}},
        'fallback_providers': [],
        # No model_settings marker: this is a legacy home with no persisted adoption proof.
        'timezone': 'UTC',
    }, matching_route())

    assert result.returncode != 0, 'unproven legacy brain route must not be silently replaced'
    assert 'MODEL_SETTINGS_CONTINUITY_DIFFERENCE' in result.stderr
    assert config_file.read_bytes() == original_bytes
    assert yaml.safe_load(config_file.read_bytes())['model']['default'] == 'actual-brain-model'


@pytest.mark.parametrize('existing', [None, {'timezone': 'UTC'}])
def test_fresh_home_starts_with_the_approved_authority_values(tmp_path, existing):
    """N16-DELTA-D-RR3-P1-04: a home with no model configuration takes the authority values; nothing to prove."""
    result, config_file, _ = run_startup(tmp_path, existing)

    assert result.returncode == 0, result.stderr
    written = yaml.safe_load(config_file.read_bytes())
    assert written['model']['default'] == 'authority-model'
    assert written['model_settings']['revision'] == 1
    if existing:
        assert written['timezone'] == 'UTC'


def test_partial_model_configuration_still_needs_an_actual_import(tmp_path):
    result, config_file, original_bytes = run_startup(tmp_path, {'providers': {'x': {'api': 'https://x.invalid/v1'}}})

    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_ACTUAL_IMPORT_REQUIRED' in result.stderr
    assert config_file.read_bytes() == original_bytes


# Synthetic credential values; never real keys.
SAME_VALUE, AUTHORITY_VALUE, OWNER_VALUE = 'synthetic-same-0001', 'synthetic-authority-0002', 'synthetic-owner-0003'


def legacy_owner_home(selected):
    existing = matching_existing(selected)
    for route in (existing['model'], existing['providers']['authority-provider']):
        route['key_env'] = 'PAIOS_DEEPSEEK_API_KEY'
    return existing


def test_owner_home_key_env_is_mapped_through_its_credential_owner_and_written_with_a_preimage(tmp_path):
    """N16-DELTA-D-RR3-P1-04: N15's key_env maps to its owner key file; equal key proves continuity."""
    selected = matching_route(credentials=True)
    result, config_file, original_bytes = run_startup(tmp_path, legacy_owner_home(selected), selected,
                                                      authority_key=SAME_VALUE, owner_key=SAME_VALUE)

    assert result.returncode == 0, result.stderr
    assert SAME_VALUE not in result.stderr + result.stdout
    written = yaml.safe_load(config_file.read_bytes())
    assert written['model']['key_env'] == KEY_NAME and written['model_settings']['revision'] == 1
    backups = list((config_file.parent / 'backups/config').glob('mac-model-settings.*'))
    assert len(backups) == 1 and (backups[0] / 'before.yaml').read_bytes() == original_bytes
    assert (backups[0] / 'after.yaml').read_bytes() == config_file.read_bytes()


def test_owner_home_with_a_different_key_refuses_without_writing(tmp_path):
    selected = matching_route(credentials=True)
    result, config_file, original_bytes = run_startup(tmp_path, legacy_owner_home(selected), selected,
                                                      authority_key=AUTHORITY_VALUE, owner_key=OWNER_VALUE)

    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_CREDENTIAL_MISMATCH' in result.stderr
    for value in (AUTHORITY_VALUE, OWNER_VALUE):
        assert value not in result.stderr
    assert config_file.read_bytes() == original_bytes


def test_first_import_compares_model_parameters(tmp_path):
    selected = matching_route()
    existing = matching_existing(selected)
    existing['model']['request_overrides']['max_tokens'] = 4096
    result, config_file, original_bytes = run_startup(tmp_path, existing, selected)

    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_DIFFERENCE' in result.stderr
    assert config_file.read_bytes() == original_bytes


def test_managed_projection_cannot_move_back_to_an_older_revision(tmp_path):
    existing = {'model': {'default': 'already-managed'},
                'model_settings': {'environment_id': 'synthetic-first-import', 'profile': 'owner',
                                  'revision': 4, 'group': 'brain'}}
    result, config_file, original_bytes = run_startup(tmp_path, existing)

    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_STALE_PROJECTION' in result.stderr
    assert config_file.read_bytes() == original_bytes


def test_first_import_hides_secret_and_url_credentials_in_difference_report(tmp_path):
    existing = matching_route()
    existing = matching_existing(existing)
    existing['model']['api_key'] = 'synthetic-provider-secret'
    # The endpoint the named provider actually serves differs (a route difference, not a format one).
    existing['model']['base_url'] = existing['providers']['authority-provider']['api'] = (
        'https://user:synthetic-url-secret@actual.invalid/v1?token=synthetic-query-secret#secret-fragment')
    selected = matching_route()
    selected['model']['api_key'] = 'proposed-provider-secret'
    result, config_file, original_bytes = run_startup(tmp_path, existing, selected)

    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_DIFFERENCE' in result.stderr
    for secret in ('synthetic-provider-secret', 'proposed-provider-secret', 'synthetic-url-secret',
                   'synthetic-query-secret', 'secret-fragment', 'user:'):
        assert secret not in result.stderr
    assert 'https://actual.invalid/v1' in result.stderr
    assert 'https://authority.invalid/v1' in result.stderr
    assert config_file.read_bytes() == original_bytes


def test_first_import_compares_fallback_order(tmp_path):
    selected = matching_route()
    selected['fallback_providers'] = [
        {'provider': 'fallback-one', 'model': 'fallback-model-one'},
        {'provider': 'fallback-two', 'model': 'fallback-model-two'},
    ]
    existing = matching_existing(selected)
    existing['fallback_providers'].reverse()
    result, config_file, original_bytes = run_startup(tmp_path, existing, selected)

    assert result.returncode != 0
    assert 'MODEL_SETTINGS_CONTINUITY_DIFFERENCE' in result.stderr
    assert config_file.read_bytes() == original_bytes
