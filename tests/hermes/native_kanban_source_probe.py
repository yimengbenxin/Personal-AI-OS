"""Synthetic Kanban producer through the real public middleware and source receipt HTTP."""
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

import yaml


def main():
    request = json.load(sys.stdin)
    home = Path(sys.argv[1])
    home.mkdir()
    os.environ.update(HERMES_HOME=str(home), HERMES_KANBAN_HOME=str(home), HERMES_PROFILE='default')
    key = home / 'synthetic.key'
    key.write_text(request['synthetic_key'])
    config = {'tools': {'tool_search': {'enabled': 'off'}}, 'toolsets': ['kanban'],
        'plugins': {'entries': {'personal_aios': {'allow_tool_override': True}}},
        'personal_aios': {'internal_base_url': request['base'], 'internal_key_file': str(key)}}
    (home / 'config.yaml').write_text(yaml.safe_dump(config))
    from hermes_cli import plugins
    from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    from integrations.hermes.personal_aios import PersonalAIOSProvider, kanban
    from integrations.hermes import yimi_gateway

    token = set_hermes_home_override(home)
    manager = PluginManager(scope_key=str(home))
    manager._discovered = True
    try:
        with patch.object(plugins, '_delivery_manager', lambda: manager), \
                patch.object(plugins, '_plugin_manager', manager), \
                patch.object(plugins, '_plugin_managers_by_home', {home.resolve(): manager}):
            from model_tools import handle_function_call
            context = PluginContext(PluginManifest(name='yimi-gateway', source='user'), manager)
            context.get_config = lambda name: config['personal_aios'].get(name)
            yimi_gateway.register(context)
            kanban.register(PluginContext(PluginManifest(name='personal_aios', source='user'), manager), PersonalAIOSProvider())
            call = request['call']
            result = handle_function_call('kanban_create', request['args'],
                **{name: call[name] for name in ('task_id','session_id','turn_id','tool_call_id','api_request_id')})
            print(json.dumps(json.loads(result)))
    finally:
        manager.unload()
        reset_hermes_home_override(token)


if __name__ == '__main__':
    main()
