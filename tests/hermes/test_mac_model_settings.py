"""Mac startup consumes the existing authority generation before inference starts."""
import json
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

import yaml
import pytest

ROOT = Path(__file__).parents[2]
MAC = ROOT / 'deploy/mac-product'
pytestmark = pytest.mark.skipif(not (MAC / 'mac-product.json').is_file(),
                                reason='Requires the separately supplied Mac deployment profile')


def startup_program():
    script = (MAC / 'bin/start-hermes.sh').read_text()
    assert "<<'PY'" in script, 'Mac startup must compose the authority projection'
    return script.split("<<'PY'\n", 1)[1].split('\nPY\n', 1)[0]


def test_mac_startup_has_no_parallel_model_provider_authority():
    policy = yaml.safe_load((MAC / 'hermes-home/config.yaml').read_text())
    assert not {'model', 'providers', 'custom_providers', 'fallback_providers'} & policy.keys()
    assert 'max_tokens' not in policy['agent']
    assert not {'provider', 'model'} & policy.get('auxiliary', {}).get('vision', {}).keys()
    script = (MAC / 'bin/start-hermes.sh').read_text()
    assert 'PAIOS_DEEPSEEK_API_KEY' not in script and 'PAIOS_SILICONFLOW_API_KEY' not in script
    assert 'secrets/deepseek.key' not in script and 'secrets/siliconflow.key' not in script
    assert 'PAIOS_MODEL_SETTINGS_PROJECTION' in script
    product = json.loads((MAC / 'mac-product.json').read_text())
    settings = product['model_settings']
    runtime = str(Path(product['core_profile']['profile_home']).parent)
    assert settings == {'environment_id': 'mac-product',
        'master_key_file': runtime + '/secrets/model-settings-master.key',
        'service_key_file': runtime + '/secrets/model-settings-service.key',
        'projection_dir': runtime + '/model-projections', 'import_file': runtime + '/model-settings-import.json'}


def test_mac_startup_composes_actual_authority_projection_and_retains_policy(tmp_path):
    # Fail before creating fixtures on the old launcher, which never composed a projection.
    program = startup_program()
    master = tmp_path / 'master.key'
    master.write_bytes(bytes(range(32)))
    master.chmod(0o600)
    projections = tmp_path / 'model-projections'
    command = ['node', str(ROOT / 'deploy/cloud/model-settings-project.ts'), '--directory', str(tmp_path / 'authority'),
               '--master', str(master), '--environment', 'mac-product', '--output', str(projections), '--profile', 'owner',
               '--revision', 'current', '--group', 'brain', '--import', str(MAC / 'model-settings-import.example.json'),
               '--bootstrap', '--keys-stdin', '--publish']
    imported = subprocess.run(command, input=json.dumps({'deepseek': 'fixture-brain', 'siliconflow': 'fixture-vision'}),
                              text=True, capture_output=True)
    assert imported.returncode == 0, imported.stderr
    home = tmp_path / 'hermes-home'
    home.mkdir()
    # Normal restart starts from a generation produced by the real authority consumer.
    # Legacy first-import differences must refuse; that contract has its own regression.
    spec = importlib.util.spec_from_file_location('actual_mac_transport',
        ROOT / 'integrations/hermes/personal_aios/model_transport.py')
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    existing = transport.projected_config({'timezone': 'UTC'}, projections / 'current.json')
    existing['custom_providers'] = [{'name': 'stale'}]
    (home / 'config.yaml').write_text(yaml.safe_dump(existing))
    environment = {**os.environ, 'PAIOS_MODEL_SETTINGS_PROJECTION': str(projections / 'current.json')}
    result = subprocess.run([sys.executable, '-c', program, str(ROOT), str(tmp_path)],
                            env=environment, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    config = yaml.safe_load((home / 'config.yaml').read_text())
    assert config['model']['default'] == 'deepseek-flash'
    assert config['model']['context_length'] == 262144
    assert config['model']['request_overrides']['max_tokens'] == 8192
    assert config['model']['request_overrides']['extra_body']['thinking'] == {'type': 'enabled'}
    assert config['auxiliary']['vision']['model'] == 'zai-org/GLM-5.3-Flash'
    assert config['fallback_providers'] == []
    assert config['agent']['max_tool_calls'] == 120
    assert config['timezone'] == 'UTC'
    assert config['model_settings']['environment_id'] == 'mac-product'
    assert config['secrets']['personal_aios']['projection'] == str(projections / 'current.json')
    assert not {'custom_providers', 'PAIOS_DEEPSEEK_API_KEY', 'PAIOS_SILICONFLOW_API_KEY'} & config.keys()
    assert 'fixture-brain' not in (home / 'config.yaml').read_text()
    assert 'fixture-vision' not in (home / 'config.yaml').read_text()


def test_mac_startup_missing_projection_times_out_without_rewriting_profile(tmp_path, monkeypatch):
    import time
    import pytest
    program = startup_program()
    home = tmp_path / 'hermes-home'
    home.mkdir()
    retained = home / 'config.yaml'
    retained.write_text('timezone: UTC\n')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(tmp_path / 'absent.json'))
    monkeypatch.setattr(sys, 'argv', ['startup', str(ROOT), str(tmp_path)])
    clock = iter((0, 91))
    monkeypatch.setattr(time, 'monotonic', lambda: next(clock))
    with pytest.raises(RuntimeError, match='explicit vault import required'):
        exec(compile(program, 'mac-startup', 'exec'), {})
    assert retained.read_text() == 'timezone: UTC\n'
