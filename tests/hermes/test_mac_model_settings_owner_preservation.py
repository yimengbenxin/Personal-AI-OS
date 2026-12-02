"""Regression for owner policy lost by the real Mac startup composition block."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import yaml


ROOT = Path(__file__).parents[2]
HERMES_SOURCE = Path(os.environ.get('HERMES_NATIVE_SOURCE', os.environ.get('HERMES_SOURCE', ROOT / '.scratch/hermes-source')))
HERMES_PYTHON = Path(os.environ.get('PAIOS_NATIVE_TEST_PYTHON', sys.executable))


def startup_program() -> str:
    script = (ROOT / 'deploy/mac-product/bin/start-hermes.sh').read_text()
    assert "<<'PY'" in script, 'Mac startup must compose the authority projection'
    return script.split("<<'PY'\n", 1)[1].split('\nPY\n', 1)[0]


def test_actual_mac_startup_keeps_owner_policy_while_authority_model_wins(tmp_path, monkeypatch):
    runtime = tmp_path / 'runtime'
    home = runtime / 'hermes-home'
    home.mkdir(parents=True)
    projection_file = tmp_path / 'current.json'
    key_name = 'PAIOS_MODEL_KEY_0123456789ABCDEF01234567'
    projection = {
        'environment_id': 'synthetic-mac', 'profile': 'owner', 'revision': 3,
        'group': 'brain', 'configured': True,
        'credentials': [{'name': key_name, 'handle': 'synthetic-handle'}],
        'config': {
            'model': {'default': 'authority-brain', 'provider': 'brain',
                      'base_url': 'https://brain.invalid/v1', 'key_env': key_name,
                      'context_length': 128000, 'request_overrides': {'max_tokens': 8192}},
            'providers': {'brain': {'api': 'https://brain.invalid/v1',
                                    'transport': 'chat_completions', 'key_env': key_name}},
            'fallback_providers': [],
            'delegation': {'enabled': False, 'max_concurrent_children': 3,
                           'max_spawn_depth': 2, 'oneshot_max_children': 0,
                           'child_timeout_seconds': 0},
            'auxiliary': {'transient_retries': 2,
                          'vision': {'enabled': False},
                          'title_generation': {'enabled': False,
                                               'model_upgrade_enabled': False}},
            'cron': {'enabled': False, 'wrap_response': False,
                     'allowed_scripts': ['personal-aios-reminder.py']},
        },
    }
    projection_file.write_text(json.dumps(projection))

    existing = {
        'model': {'default': 'legacy-model', 'provider': 'legacy-provider',
                  'key_env': 'LEGACY_MODEL_KEY'},
        'providers': {'legacy-provider': {'api': 'https://legacy.invalid/v1',
                                          'transport': 'chat_completions'}},
        'custom_providers': {'legacy-custom': {'api': 'https://legacy.invalid/v1'}},
        'fallback_model': 'legacy-fallback-model',
        'fallback_providers': ['legacy-provider'],
        'mcp_servers': {'owner_custom': {
            'command': '/usr/bin/true', 'args': ['owner'],
            'env': {'OWNER_SETTING': 'synthetic'}, 'timeout': 17, 'disabled': True,
        }},
        'owner_mapping': {'nested': ['synthetic', {'preserve': True}]},
        'owner_list': ['synthetic', 7, None],
        'owner_scalar': 'synthetic-string',
        'owner_null': None,
        'agent': {'max_tool_calls': 77, 'owner_policy': {'mode': 'synthetic-owner'}},
        'tools': {'owner_policy': {'search_mode': 'synthetic-owner'}},
        'display': {'owner_policy': {'footer': 'synthetic-owner'}},
        'memory': {'owner_policy': {'profile': 'synthetic-owner'}},
        'timezone': 'UTC',
        'delegation': {
            'enabled': True, 'provider': 'legacy-provider', 'model': 'legacy-delegation',
            'backend': 'model_map',
            'max_concurrent_children': 11, 'max_spawn_depth': 4,
            'oneshot_max_children': 2, 'child_timeout_seconds': 77,
            'owner_policy': {'parallelism': 'synthetic-owner'},
        },
        'cron': {
            'enabled': True, 'provider': 'legacy-provider', 'model': 'legacy-cron',
            'wrap_response': True, 'allowed_scripts': ['owner-task.py'],
            'owner_policy': {'approval': 'synthetic-owner'},
        },
        'auxiliary': {
            'transient_retries': 9,
            'vision': {'enabled': True, 'provider': 'legacy-provider',
                       'model': 'legacy-vision', 'owner_policy': 'synthetic-owner'},
            'title_generation': {'enabled': True, 'model_upgrade_enabled': True,
                                 'owner_policy': 'synthetic-owner'},
            'owner_policy': {'response_style': 'synthetic-owner'},
        },
        'workshop': {
            'owner_policy': {'allowed_network': False},
            'allowed_templates': ['synthetic-owner-template'],
        },
        'secrets': {
            'environment': 'profile',
            'bitwarden': {'enabled': True, 'project_id': 'synthetic-owner-project',
                          'access_token_env': 'OWNER_SOURCE_TOKEN'},
            'personal_aios': {'enabled': False, 'projection': '/synthetic/old.json'},
        },
        # This home is already managed. A new acknowledged authority revision may replace its model route.
        'model_settings': {'environment_id': 'synthetic-mac', 'profile': 'owner',
                           'revision': 2, 'group': 'brain'},
    }
    config_file = home / 'config.yaml'
    config_file.write_text(yaml.safe_dump(existing, sort_keys=False))

    env = {
        **os.environ,
        'PYTHONPATH': str(HERMES_SOURCE),
        'PAIOS_MODEL_SETTINGS_PROJECTION': str(projection_file),
    }
    result = subprocess.run(
        [str(HERMES_PYTHON), '-', str(ROOT), str(runtime)],
        input=startup_program(), text=True, capture_output=True, cwd=ROOT, env=env,
    )
    assert result.returncode == 0, result.stderr

    actual = yaml.safe_load(config_file.read_text())
    assert actual['model']['default'] == 'authority-brain'
    assert actual['providers']['brain']['api'] == 'https://brain.invalid/v1'
    assert actual['model_settings'] == {
        'environment_id': 'synthetic-mac', 'profile': 'owner',
        'revision': 3, 'group': 'brain',
    }
    serialized = json.dumps(actual)
    assert not any(name in serialized for name in
                   ('legacy-model', 'legacy-provider', 'legacy-fallback-model'))
    assert 'custom_providers' not in actual and 'fallback_model' not in actual
    from tools import delegate_tool
    monkeypatch.setattr(delegate_tool, '_load_config', lambda: actual['delegation'])
    fields = delegate_tool.registry.get_definitions({'delegate_task'})[0]['function']['parameters']['properties']['tasks']['items']['properties']
    assert {'reasoning_effort', 'service_tier'}.isdisjoint(fields)

    missing = []
    if actual.get('mcp_servers', {}).get('owner_custom') != existing['mcp_servers']['owner_custom']:
        missing.append('mcp_servers.owner_custom')
    for name in ('owner_mapping', 'owner_list', 'owner_scalar', 'owner_null'):
        if actual.get(name) != existing[name]:
            missing.append(name)
    for section, key in (('agent', 'max_tool_calls'), ('agent', 'owner_policy'),
                         ('tools', 'owner_policy'), ('display', 'owner_policy'),
                         ('memory', 'owner_policy')):
        if actual.get(section, {}).get(key) != existing[section][key]:
            missing.append(f'{section}.{key}')
    if actual.get('timezone') != 'UTC':
        missing.append('timezone')
    for key in ('max_concurrent_children', 'max_spawn_depth',
                'oneshot_max_children', 'child_timeout_seconds', 'owner_policy'):
        if actual.get('delegation', {}).get(key) != existing['delegation'][key]:
            missing.append(f'delegation.{key}')
    for key in ('wrap_response', 'allowed_scripts', 'owner_policy'):
        if actual.get('cron', {}).get(key) != existing['cron'][key]:
            missing.append(f'cron.{key}')
    if actual.get('auxiliary', {}).get('transient_retries') != existing['auxiliary']['transient_retries']:
        missing.append('auxiliary.transient_retries')
    for section, key in (('vision', 'owner_policy'), ('title_generation', 'owner_policy')):
        if actual.get('auxiliary', {}).get(section, {}).get(key) != existing['auxiliary'][section][key]:
            missing.append(f'auxiliary.{section}.{key}')
    if actual.get('auxiliary', {}).get('owner_policy') != existing['auxiliary']['owner_policy']:
        missing.append('auxiliary.owner_policy')
    for key in ('owner_policy', 'allowed_templates'):
        if actual.get('workshop', {}).get(key) != existing['workshop'][key]:
            missing.append(f'workshop.{key}')
    if actual.get('secrets', {}).get('bitwarden') != existing['secrets']['bitwarden']:
        missing.append('secrets.bitwarden')
    if actual.get('secrets', {}).get('personal_aios', {}).get('projection') != str(projection_file.resolve()):
        missing.append('secrets.personal_aios.projection')

    assert missing == [], 'Mac startup lost owner-owned settings: ' + ', '.join(missing)
