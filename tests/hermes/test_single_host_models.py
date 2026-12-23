"""First-run import uses the real model authority and preserves later settings."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sqlite3
import shutil
import sys
import pytest

ROOT = Path(__file__).parents[2]
spec = importlib.util.spec_from_file_location('single_host_models', ROOT / 'deploy/cloud/single_host_models.py')
models = importlib.util.module_from_spec(spec)
spec.loader.exec_module(models)


def saved_revision(path):
    """The latest saved revision as stored: the N15-readable base row and the N16-only extension row."""
    with sqlite3.connect(path) as db:
        revision, body = db.execute('SELECT revision, body FROM model_revisions ORDER BY revision DESC LIMIT 1').fetchone()
        extension = db.execute('SELECT body FROM model_revision_extensions WHERE revision<=? ORDER BY revision DESC LIMIT 1',
                               (revision,)).fetchone()
    return {'base': json.loads(body), 'extension': json.loads(extension[0]) if extension else {'roles': []}}


@pytest.mark.parametrize('voice_roles', [(), ('realtime',), ('realtime', 'tts')])
def test_single_host_import_publishes_both_profiles_and_never_reimports(tmp_path, monkeypatch, voice_roles):
    for role in models.ROLES:
        monkeypatch.delenv('PAIOS_' + role.upper() + '_MODEL', raising=False)
    monkeypatch.setenv('PAIOS_BRAIN_MODEL', 'fixture-brain')
    monkeypatch.setenv('PAIOS_BRAIN_BASE_URL', 'https://model.example.com/v1')
    monkeypatch.setenv('PAIOS_BRAIN_CONTEXT_LIMIT', '32768')
    monkeypatch.setenv('PAIOS_BRAIN_MAX_OUTPUT_TOKENS', '128')
    monkeypatch.setenv('PAIOS_EXECUTOR_FAST_MODEL', 'fixture-executor')
    monkeypatch.setenv('PAIOS_EXECUTOR_FAST_BASE_URL', 'https://executor.example.com/v1')
    monkeypatch.setenv('PAIOS_EXECUTOR_THOROUGH_MODEL', 'fixture-vision-executor')
    monkeypatch.setenv('PAIOS_EXECUTOR_THOROUGH_BASE_URL', 'https://vision-executor.example.com/v1')
    for role in voice_roles:
        prefix = 'PAIOS_' + role.upper()
        monkeypatch.setenv(prefix + '_MODEL', 'fixture-' + role)
        monkeypatch.setenv(prefix + '_BASE_URL', 'wss://voice.example.com/' + role)
        monkeypatch.setenv(prefix + '_VOICE', 'fixture-' + role + '-voice')
    cloud = tmp_path / 'deploy/cloud'
    cloud.mkdir(parents=True)
    for name in ('prepare-build.py', 'release_migrations.py', 'staging_config.py', 'single_host_models.py', 'cloud.json',
                 'release-contract.json', 'model-settings-import.example.json', 'front.conf.in', 'paios-staging-snapshot.timer',
                 'paios_roaming_guard.js.in'):
        shutil.copyfile(ROOT / 'deploy/cloud' / name, cloud / name)
    subprocess.run([sys.executable, str(cloud / 'prepare-build.py'), '--config-only'],
                   env={**os.environ, 'PAIOS_DEPLOYMENT': 'single-host', 'PAIOS_PUBLIC_HOST': 'ai.example.invalid'},
                   check=True, capture_output=True)
    production = json.loads((cloud / '.build/production.json').read_text())
    import_data = json.loads((cloud / '.build/model-settings-import.json').read_text())
    seed = json.loads((ROOT / 'deploy/cloud/model-settings-import.example.json').read_text())
    client_roles = [role for role in seed['roles'] if role['activation_boundary'] == 'client_restart']
    assert [role for role in import_data['roles'] if role['activation_boundary'] == 'client_restart'] == client_roles
    assert len(client_roles) == 2
    executor_routes = [role for role in import_data['roles'] if role['profile'] == 'executor' and not role['id'].startswith('executor.ocr.')]
    assert {role['id'] for role in executor_routes} == {
        'executor.thorough', *('executor.fast.' + role for role in ('manager', 'executor', 'fast_agent', 'app_opener', 'structured_output'))}
    assert all(role['activation_boundary'] == 'brain_idle' for role in executor_routes)
    assert all(role['model_id'] == ('fixture-vision-executor' if role['id'] == 'executor.thorough' else 'fixture-executor')
               for role in executor_routes)
    snapshot = tmp_path / 'import.json'
    snapshot.write_text(json.dumps(import_data))
    master = tmp_path / 'master.key'
    master.write_bytes(bytes(range(32)))
    master.chmod(0o600)
    output = tmp_path / 'projections'
    command = ['node', str(ROOT / 'deploy/cloud/model-settings-project.ts'),
               '--directory', str(tmp_path / 'authority'), '--master', str(master),
               '--environment', 'single-host', '--output', str(output), '--revision', 'current', '--publish']
    keys = {'single-host-brain': 'fixture-brain-credential', 'single-host-executor-fast': 'fixture-fast',
            'single-host-executor-thorough': 'fixture-thorough'}
    keys.update({'single-host-' + role: 'fixture-' + role + '-credential' for role in voice_roles})
    brain = [*command, '--profile', 'owner', '--group', 'brain', '--import', str(snapshot),
             '--bootstrap', '--keys-stdin']
    imported = subprocess.run(brain, input=json.dumps(keys), capture_output=True, text=True)
    assert imported.returncode == 0, imported.stderr
    subprocess.run([*command, '--profile', 'workshop', '--group', 'build'], check=True, capture_output=True)
    current = (output / 'current.json').read_bytes()
    owner = json.loads(current)
    build = json.loads((output / 'build-current.json').read_text())
    assert owner['configured'] and build['configured']
    assert owner['config']['model']['default'] == build['config']['model']['default'] == 'fixture-brain'
    assert owner['config']['model']['context_length'] == 32768
    assert owner['config']['model']['request_overrides']['max_tokens'] == 128
    assert owner['config']['auxiliary']['compression']['model'] == 'fixture-brain'
    assert owner['config']['auxiliary']['call_intent']['model'] == 'fixture-brain'
    assert owner['config']['auxiliary']['title_generation']['enabled'] is False
    assert 'single-host-executor-fast' not in owner['config']['providers']
    assert 'local-runtime' not in owner['config']['providers']
    ocr_roles = [role for role in import_data['roles'] if role['id'].startswith('executor.ocr.')]
    assert len(ocr_roles) == 3
    assert all(role['model_id'] not in json.dumps(owner['config']) for role in ocr_roles)
    assert all(role['model_id'] not in json.dumps(owner['config']) for role in client_roles)
    saved = saved_revision(tmp_path / 'authority/model-settings.sqlite3')
    # N16-only roles (client wake models) live in the extension record the N15 authority never reads.
    assert not [role for role in saved['base']['snapshot']['roles'] if role['activation_boundary'] == 'client_restart']
    roles = saved['base']['snapshot']['roles'] + saved['extension']['roles']
    assert [role for role in roles if role['activation_boundary'] == 'client_restart'] == client_roles
    assert [role for role in roles if role['id'].startswith('executor.ocr.')] == ocr_roles
    if voice_roles:
        # The real consumers must recover the prepared first-run settings after reopening the authority.
        source = ROOT / '01-product-half-finished/backend/services/personal-aios-integration/src'
        resolved = subprocess.run(['node', '--input-type=module', '-e', f'''
import assert from 'node:assert/strict';
import {{ModelSettingsAuthority}} from '{source}/model-settings.ts';
import {{dashScopeVoiceConfiguration,authorityTtsSelection}} from '{source}/model-settings-voice-runtime.ts';
const authority=ModelSettingsAuthority.open(process.argv[1],{{environment_id:'single-host',master_key_file:process.argv[2]}});
const prepared={json.dumps({key: production[key] for key in ('voice_frontend', 'tts') if key in production})};
const front=prepared.voice_frontend;
const base={{usable:true,provider:front.provider,endpoint:front.endpoint,region:front.region,instructions:front.instructions}};
const withoutKey=(configuration,selected)=>{{
  assert.ok(configuration.apiKey==='fixture-'+selected+'-credential','resolved credential matches first-run credential');
  const {{apiKey,...publicConfiguration}}=configuration;return publicConfiguration;
}};
try {{
  for(const role of ['voice.frontend','call.qwen']){{
    const selected=role==='call.qwen'?{{...front,...front.call}}:front;
    const expected={{...base,model:selected.model,voice:selected.voice,dialect:selected.dialect,
      transcription_model:selected.transcription_model}};
    if(role==='call.qwen')expected.call={{model:selected.model,voice:selected.voice,dialect:selected.dialect,
      transcription_model:selected.transcription_model}};
    assert.deepEqual(withoutKey(dashScopeVoiceConfiguration(authority,role,{{instructions:front.instructions}}),'realtime'),expected);
  }}
  if(prepared.tts){{
    const tts=prepared.tts,selection=authorityTtsSelection(authority,front.instructions);
    assert.deepEqual(withoutKey(selection.configuration,'tts'),{{...base,model:tts.model,voice:tts.voice,endpoint:tts.endpoint}});
    assert.deepEqual(selection.synthesis,{{model:tts.model,voice:tts.voice,sample_rate:tts.sample_rate,endpoint:tts.endpoint}});
  }}
}} finally {{authority.close();}}
''', str(tmp_path / 'authority'), str(master)], capture_output=True, text=True)
        assert resolved.returncode == 0, resolved.stderr
        assert not resolved.stdout
    assert (output / 'current.json').stat().st_mode & 0o777 == 0o400
    # A rerun cannot restore .env over the settings authority, even with invalid new import bytes.
    snapshot.write_text('this must not be read after the first import')
    repeated = subprocess.run(brain, input=json.dumps({'single-host-brain': ''}), capture_output=True, text=True)
    assert repeated.returncode == 0, repeated.stderr
    assert (output / 'current.json').read_bytes() == current
    assert saved_revision(tmp_path / 'authority/model-settings.sqlite3') == saved
    for value in keys.values():
        assert value not in imported.stdout + imported.stderr + repeated.stdout + repeated.stderr
        for path in output.rglob('*.json'):
            assert value not in path.read_text()


def test_model_keys_are_emitted_only_for_stdin_from_protected_files(tmp_path, monkeypatch):
    environment = {name: value for name, value in os.environ.items() if not name.startswith('PAIOS_')}
    environment.update(PAIOS_BRAIN_MODEL='fixture', PAIOS_BRAIN_BASE_URL='https://model.example.com/v1')
    environment.update(PAIOS_EXECUTOR_FAST_MODEL='fixture-fast', PAIOS_EXECUTOR_THOROUGH_MODEL='fixture-thorough')
    environment.update(PAIOS_REALTIME_MODEL='fixture-realtime', PAIOS_TTS_MODEL='fixture-tts')
    (tmp_path / 'role-executor-fast.key').write_text('fixture-fast')
    (tmp_path / 'role-executor-thorough.key').write_text('fixture-thorough')
    (tmp_path / 'role-realtime.key').write_text('fixture-realtime-credential\n')
    (tmp_path / 'role-tts.key').write_text('fixture-tts-credential\n')
    key = 'fixture-provider-credential'
    (tmp_path / 'role-brain.key').write_text(key + '\n')
    result = subprocess.run(['python3', str(ROOT / 'deploy/cloud/single_host_models.py'), '--keys', str(tmp_path)],
                            env=environment, check=True, capture_output=True, text=True)
    assert json.loads(result.stdout) == {'single-host-brain': key, 'single-host-executor-fast': 'fixture-fast',
                                         'single-host-executor-thorough': 'fixture-thorough',
                                         'single-host-realtime': 'fixture-realtime-credential',
                                         'single-host-tts': 'fixture-tts-credential'}
    assert not result.stderr


def test_optional_role_placeholder_accepts_its_first_key_and_preserves_nonempty_keys(tmp_path):
    environment = {name: value for name, value in os.environ.items() if not name.startswith('PAIOS_')}
    environment.update(PAIOS_BRAIN_API_KEY='fixture-key', PAIOS_PHONE_PROVIDER='off')
    secrets = tmp_path / 'secrets'
    command = ['python3', str(ROOT / 'deploy/cloud/prepare-secrets.py'), '--bootstrap',
               '--secrets-dir', str(secrets), '--public-host', 'localhost', '--public-ipv4', '127.0.0.1']
    subprocess.run(command, env=environment, check=True, capture_output=True)
    master = (secrets / 'model-settings-master.key').read_bytes()
    brain = (secrets / 'role-brain.key').read_bytes()
    executor = secrets / 'role-executor-fast.key'
    assert executor.read_bytes() == b''
    environment.update(PAIOS_BRAIN_API_KEY='replacement-key', PAIOS_EXECUTOR_FAST_MODEL='fixture-fast',
                       PAIOS_EXECUTOR_FAST_API_KEY='first-key')
    subprocess.run(command, env=environment, check=True, capture_output=True)
    assert executor.read_text() == 'first-key\n'
    environment['PAIOS_EXECUTOR_FAST_API_KEY'] = 'second-key'
    subprocess.run(command, env=environment, check=True, capture_output=True)
    assert executor.read_text() == 'first-key\n'
    assert (secrets / 'role-brain.key').read_bytes() == brain
    assert (secrets / 'model-settings-master.key').read_bytes() == master
    (secrets / 'role-brain.key').unlink()
    environment['PAIOS_BRAIN_API_KEY'] = ''
    subprocess.run(command, env=environment, check=True, capture_output=True)
    assert (secrets / 'role-brain.key').read_bytes() == b''
    assert (secrets / 'model-settings-master.key').read_bytes() == master
