"""Exercise the product through Hermes' general and memory loaders offline."""
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


def production_startup(source, order):
    from contextlib import contextmanager
    import socket
    from io import BytesIO
    from tempfile import TemporaryDirectory
    from types import SimpleNamespace
    from unittest.mock import patch

    with TemporaryDirectory(prefix='paios-plugin-startup-') as folder:
        home = Path(folder)
        os.environ.update(HERMES_HOME=folder, HERMES_ENABLE_PROJECT_PLUGINS='0',
                          PAIOS_PHONE_PROVIDER='off', PAIOS_WORKSHOP_HOST='offline-workshop.invalid')
        (home / 'plugins').mkdir()
        (home / 'plugins/personal_aios').symlink_to(source.resolve(), target_is_directory=True)
        (home / 'unused.key').write_text('synthetic-offline-startup')
        (home / 'config.yaml').write_text(json.dumps({
            'memory': {'provider': 'personal_aios/memory'},
            'plugins': {'enabled': [] if order == 'memory-only' else ['personal_aios'],
                        'allow_deprecated_imports': True,
                        'entries': {'personal_aios': {'allow_tool_override': True}}},
            'mcp_servers': {'owner_mac': {}, 'phone': {}},
            'personal_aios': {'internal_base_url': 'http://127.0.0.1:9',
                              'internal_key_file': str(home / 'unused.key'),
                              'skill_groups': ['errands', 'shared-skills']},
        }))
        import hermes_constants
        os.environ['PAIOS_HERMES_SOURCE'] = str(Path(hermes_constants.__file__).parent)
        from agent.memory_provider import MemoryProvider
        from hermes_cli.plugins import get_plugin_manager
        from plugins.memory import load_memory_provider
        from tools.registry import registry

        schemas = json.loads(Path(os.environ['PAIOS_STARTUP_SCHEMA_FIXTURE']).read_text())

        def contracts(request, **kwargs):
            if request.full_url.endswith('/prefetch'):
                return BytesIO(b'{"context":"memory available"}')
            assert request.full_url == 'http://127.0.0.1:9/internal/hermes/tool-contracts'
            return BytesIO(json.dumps(schemas).encode())

        with patch('urllib.request.urlopen', contracts), \
                patch.object(socket.socket, 'connect', side_effect=AssertionError('Startup must stay offline')) as connect:
            manager = get_plugin_manager()
            if order == 'general-first':
                manager.discover_and_load()
            provider = load_memory_provider('personal_aios/memory')
            assert isinstance(provider, MemoryProvider) and provider.is_available()
            memory_tools = {schema['name'] for schema in provider.get_tool_schemas()}
            assert {'paios_l3_query', 'paios_l3_commit', 'paios_l3_forget'} <= memory_tools
            assert 'paios_open_reply' not in memory_tools
            if order == 'memory-only':
                manager.discover_and_load()
                assert manager.render_system_prompt_sections({}) == []
                assert registry.get_entry('paios_effect_check', scope=manager.scope_key) is None
                assert provider.prefetch('fixture', session_id='fixture') == 'memory available'
                return
            if order == 'memory-first':
                assert manager.render_system_prompt_sections({}) == []
                manager.discover_and_load()

            names = {'read_file', 'search_files', 'paios_background_status', 'cronjob_manage',
                     'paios_watch_check', 'send_message', 'paios_effect_check', 'skills_hub',
                     'kanban_create', 'paios_schedule', 'skill_manage'} | {schema['name'] for schema in schemas}
            for name in names:
                assert registry.get_entry(name, scope=manager.scope_key) is not None, name
            assert registry.get_entry('computer_use', scope=manager.scope_key) is None
            sender = registry.get_entry('send_message', scope=manager.scope_key)
            assert '能力包' in json.loads(sender.handler({}))['error']
            from hermes_cli.middleware import run_tool_execution_middleware
            with patch('hermes_cli.plugins._delivery_manager', return_value=manager):
                result = run_tool_execution_middleware('phone_task', {}, lambda _: '{"unexpected":true}')
            assert 'phone 能力包' in json.loads(result)['error']
            rendered = {section.id: section.content for section in manager.render_system_prompt_sections({})}
            assert sorted(rendered) == ['personal-aios.experience-review', 'personal-aios.owner-input',
                                        'personal-aios.reporting', 'personal-aios.spillover']
            rules = (source / 'skills/personal-aios-main/SKILL.md').read_text()
            heading = '### Hermes 的 spillover 文件'
            expected_spillover = (heading + rules.split(heading, 1)[1].split('\n### ', 1)[0]).strip()
            assert rendered['personal-aios.spillover'].strip() == expected_spillover
            assert expected_spillover.splitlines() == [
                heading,
                'Hermes 的 spillover 文件用 read_file / search_files 读取，不用 execute_code；execute_code 在远程工坊，不能打开 Hermes 的 spillover 路径。',
            ]
            assert manager.find_plugin_skill('personal_aios:wechat') is not None
            from gateway.config import Platform
            from gateway.platform_registry import platform_registry
            assert platform_registry.get(Platform('personal_aios').value) is not None

            from integrations.hermes.personal_aios import owner_mac, owner_mac_cua
            def prepare_ssh(context, device, read_only=False):
                assert context == {'run_id': 'offline'} and device == 'offline-mac' and read_only is True
                return owner_mac.SshTarget(
                    binding={'device_id': 'offline-mac'}, host='owner-mac-offline-mac', user='owner',
                    port=22001, cwd='/Users/owner', key_path='/run/owner-mac/offline-mac/client_key',
                    command=('ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', 'owner@offline.invalid'))
            with patch.object(owner_mac, 'prepare_ssh', prepare_ssh):
                argv = owner_mac_cua.command({'run_id': 'offline'}, 'offline-mac', ['status'])
                assert argv[:6] == ['ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']

            manager.discover_and_load(force=True)
            assert len(manager.render_system_prompt_sections({})) == 4
            assert manager.unload('personal_aios')
            assert manager.render_system_prompt_sections({}) == []
            assert manager.find_plugin_skill('personal_aios:wechat') is None
            assert registry.get_entry('paios_effect_check', scope=manager.scope_key) is None
            assert provider.prefetch('fixture', session_id='fixture') == 'memory available'
            connect.assert_not_called()


from test_provider_context import schemas


@pytest.mark.parametrize('order', ['general-first', 'memory-first', 'memory-only'])
def test_production_loader_completes_all_registrations(tmp_path, schemas, order):
    from plugins import memory
    root = Path(__file__).parents[2]
    source = root / 'integrations/hermes/personal_aios'
    env = {**os.environ, 'PYTHONPATH': os.pathsep.join([str(Path(memory.__file__).parents[2]), str(root)]),
           'PYTHONDONTWRITEBYTECODE': '1'}
    fixture = tmp_path / 'tool-contracts.json'
    fixture.write_text(json.dumps(schemas))
    env['PAIOS_STARTUP_SCHEMA_FIXTURE'] = str(fixture)
    result = subprocess.run([sys.executable, str(Path(__file__).resolve()), str(source), order],
                            cwd=tmp_path, env=env, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr


if __name__ == '__main__':
    production_startup(Path(sys.argv[1]), sys.argv[2])
