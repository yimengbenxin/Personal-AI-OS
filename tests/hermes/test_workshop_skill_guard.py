"""Ordinary owner learning stays immediate; workshop skills use the same native editor."""
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).parents[2]


@pytest.mark.parametrize('scenario', ['ordinary', 'background', 'workshop'])
def test_owner_skill_learning_and_workshop_boundary(tmp_path, scenario):
    native = Path(os.environ['PAIOS_NATIVE_SOURCE_TEST_ROOT'])
    script = r'''
import json, subprocess, sys
from pathlib import Path
import yaml
root, home, scenario = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
sys.path.insert(0, str(root/'integrations/hermes'))
from hermes_constants import set_hermes_home_override, reset_hermes_home_override
from model_tools import handle_function_call
from tools.skills_tool import skill_view
from tools.write_approval import list_pending, SKILLS
from tools.skill_provenance import BACKGROUND_REVIEW, set_current_write_origin, reset_current_write_origin
for profile in (home, home/'workshop'):
 profile.mkdir(parents=True, exist_ok=True)
 (profile/'config.yaml').write_text(yaml.safe_dump({'skills': {
  'external_dirs': [], 'inline_shell': False, 'create_dir': '', 'guard_agent_created': False},
  'plugins': {'enabled': [], 'entries': {'personal_aios': {'allow_tool_override': True}}}}))
def doc(name):
 return '---\nname: '+name+'\ndescription: Use a learned method and verify its result.\nadapter_modules: []\n---\nFirst draft.\n'
def manage(action, name, **kwargs):
 return json.loads(handle_function_call('skill_manage', {'action': action, 'name': name, **kwargs}))
def created(name, **kwargs):
 result = manage('create', name, content=doc(name), **kwargs)
 assert result['success'] and not result.get('staged'), result
 return result
token = set_hermes_home_override(home)
try:
 from personal_aios.skill_registry import register
 from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
 manager = PluginManager()
 register(PluginContext(PluginManifest(name='personal_aios', key='personal_aios'), manager))
 if scenario == 'ordinary':
  created('owner-howto')
  path = home/'skills/owner-howto/SKILL.md'
  assert path.exists()
  result = manage('patch', 'owner-howto', old_string='First draft.', new_string='Improved method.')
  assert result['success'] and not result.get('staged'), result
  assert 'Improved method.' in path.read_text()
 elif scenario == 'background':
  created('owner-howto')
  origin = set_current_write_origin(BACKGROUND_REVIEW)
  try:
   created('review-tip')
   path = home/'skills/review-tip/SKILL.md'
   result = manage('patch', 'review-tip', old_string='First draft.', new_string='Reviewed method.')
   assert not result['success'] and result.get('_read_before_write_required'), result
   assert 'First draft.' in skill_view('review-tip')
   result = manage('patch', 'review-tip', old_string='First draft.', new_string='Reviewed method.')
   assert result['success'] and not result.get('staged'), result
   assert 'Reviewed method.' in path.read_text()
   # Native curation ownership protection is preserved too.
   result = manage('patch', 'owner-howto', old_string='First draft.', new_string='Not permitted.')
   assert not result['success'] and 'not curator-managed' in result['error'], result
  finally: reset_current_write_origin(origin)
 else:
  created('new-tool', category='workshop')
  path = home/'skills/workshop/new-tool/SKILL.md'
  assert 'First draft.' in path.read_text()
  assert manage('patch', 'new-tool', old_string='First draft.', new_string='Verified method.')['success']
  assert 'Verified method.' in path.read_text()
  assert manage('delete', 'new-tool')['success'] and not path.exists()
 assert list_pending(SKILLS) == []
 print(scenario + ' passed')
finally: reset_hermes_home_override(token)
'''
    result = subprocess.run([sys.executable, '-B', '-c', script, str(ROOT), str(tmp_path / 'home'), scenario],
        cwd=native, env={**os.environ, 'PYTHONPATH': str(native), 'PYTHONDONTWRITEBYTECODE': '1',
                         'HERMES_HOME': str(tmp_path / 'home'), 'HERMES_DISABLE_LAZY_INSTALLS': '1'},
        capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr
    assert scenario + ' passed' in result.stdout
