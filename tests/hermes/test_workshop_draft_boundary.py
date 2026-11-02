"""Public dispatcher regressions for the standalone builder's exact native-skill draft."""
import json
import os
from pathlib import Path
import subprocess
import sys

import yaml

ROOT = Path(os.environ.get('P1_PRODUCT_ROOT', Path(__file__).resolve().parents[2]))


def invoke_draft(tmp_path, operations):
    native = Path(os.environ['PAIOS_NATIVE_SOURCE_TEST_ROOT'])
    home = tmp_path / 'builder'
    home.mkdir()
    (home / 'config.yaml').write_text(yaml.safe_dump({
        'terminal': {'backend': 'yimi-workshop', 'owner_out': False},
        'plugins': {'enabled': []},
        'skills': {'external_dirs': [], 'inline_shell': False, 'create_dir': ''}}))
    payload, result = tmp_path / 'call.json', tmp_path / 'result.json'
    payload.write_text(json.dumps({'operations': operations}))
    script = r'''
import json, sys
from functools import partial
from pathlib import Path
from jsonschema import Draft202012Validator
root, payload, output = map(Path, sys.argv[1:])
sys.path.insert(0, str(root / 'integrations/hermes'))
from hermes_constants import get_hermes_home
from personal_aios.skill_registry import dispatch
from tools import skill_manager_tool as smt
from tools.registry import registry
from model_tools import handle_function_call
# Identical schema, binding and register call to the standalone builder source.
draft = (get_hermes_home() / 'skills/workshop/fixture-tool').resolve()
handler = partial(dispatch, draft=draft)
registry.register(name='skill_manage', toolset='skills', schema=smt.SKILL_MANAGE_SCHEMA,
                  handler=handler, override=True)
entry = registry.get_entry('skill_manage')
assert entry.handler is handler and entry.schema == smt.SKILL_MANAGE_SCHEMA
assert not {'limits', 'draft', 'build'} & entry.schema['parameters']['properties'].keys()
args = json.loads(payload.read_text())
Draft202012Validator(entry.schema['parameters']).validate(args)
value = handle_function_call('skill_manage', args, session_id='draft-session',
    task_id='draft-task', turn_id='draft-turn', tool_call_id='draft-call', api_request_id='draft-request')
output.write_text(value)
'''
    process = subprocess.run([sys.executable, '-B', '-c', script, str(ROOT), str(payload), str(result)],
        cwd=native, env={**os.environ, 'PYTHONPATH': str(native), 'HERMES_HOME': str(home),
                         'PYTHONDONTWRITEBYTECODE': '1', 'HERMES_DISABLE_LAZY_INSTALLS': '1'},
        capture_output=True, text=True, timeout=30)
    assert process.returncode == 0, process.stdout + process.stderr
    return home, json.loads(result.read_text())


def skill_document(name):
    return ('---\nname: ' + name + '\ndescription: Verify isolated fixture behavior.\n'
            'adapter_modules: []\n---\nSynthetic fixture.\n')


def test_draft_batch_rejects_later_outside_target_before_creating_either_skill(tmp_path):
    operations = [
        {'action': 'create', 'name': 'fixture-tool', 'category': 'workshop',
         'content': skill_document('fixture-tool')},
        {'action': 'create', 'name': 'outside-tool', 'category': 'workshop',
         'content': skill_document('outside-tool')}]
    home, result = invoke_draft(tmp_path, operations)
    assert result['success'] is False and 'owns only its requested draft' in result['error'], result
    assert not (home / 'skills/workshop/fixture-tool').exists()
    assert not (home / 'skills/workshop/outside-tool').exists()
    assert not any(path.is_file() for path in (home / 'skills').rglob('*'))


def test_draft_call_retains_native_twenty_operation_cap_without_writing_files(tmp_path):
    operations = [{'action': 'create', 'name': 'fixture-tool', 'category': 'workshop',
                   'content': skill_document('fixture-tool')}]
    operations += [{'action': 'write_file', 'name': 'fixture-tool',
                    'file_path': f'references/item-{number}.txt', 'file_content': 'synthetic'}
                   for number in range(20)]
    assert len(operations) == 21
    home, result = invoke_draft(tmp_path, operations)
    assert result['success'] is False and 'capped at 20 ops per call' in result['error'], result
    assert not (home / 'skills/workshop/fixture-tool').exists()
    assert not any(path.is_file() for path in (home / 'skills').rglob('*'))
