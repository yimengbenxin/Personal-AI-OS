"""Scripted Hermes dispatch -> shared platform MCP -> existing runtime.

The hook supplies the gateway's trusted-context interface for this test.
"""
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
from urllib.parse import urlsplit


def main():
    signal.alarm(40)
    url, run, session, native_input = sys.argv[1:]
    source = Path(os.environ['HERMES_SOURCE'])
    sys.path.insert(0, str(source))
    with tempfile.TemporaryDirectory(prefix='ts-native-probe-') as folder:
        os.environ.update(HERMES_HOME=folder, HERMES_DISABLE_LAZY_INSTALLS='1',
                          HERMES_ENABLE_PROJECT_PLUGINS='0', NO_PROXY='127.0.0.1,localhost',
                          no_proxy='127.0.0.1,localhost')
        import yaml
        key_file = Path(folder) / 'internal.key'
        key_file.write_text(os.environ['TS_PROBE_INTERNAL_KEY'])
        address = urlsplit(url)
        gateway = {'internal_base_url': f'{address.scheme}://{address.netloc}',
                   'internal_key_file': str(key_file), 'profile': 'default'}
        config = {'plugins': {'enabled': ['yimi-gateway'], 'entries': {
                      'yimi-gateway': {'settings': gateway}}},
                  'tools': {'tool_search': {'enabled': 'off'}},
                  'mcp_servers': {'platform_ts': {'url': url, 'trust': 'full', 'timeout': 10,
                      'headers': {'Authorization': 'Bearer ' + os.environ['TS_PROBE_INTERNAL_KEY']}}}}
        (Path(folder) / 'config.yaml').write_text(yaml.safe_dump(config))
        root = Path(__file__).resolve().parents[2]
        (Path(folder) / 'plugins').mkdir()
        (Path(folder) / 'plugins/yimi_gateway').symlink_to(root / 'integrations/hermes/yimi_gateway', target_is_directory=True)
        from model_tools import get_tool_definitions, handle_function_call
        from tools.mcp_tool_discovery import discover_mcp_tools
        from tools.mcp_tool_lifecycle import shutdown_mcp_servers
        from hermes_cli.plugins import get_plugin_manager
        from hermes_cli.lifecycle import invoke_hook
        from gateway.session_context import set_session_vars, clear_session_vars
        manager = get_plugin_manager()
        manager.discover_and_load()
        native = set_session_vars(platform='api_server', session_key=run, session_id=session)
        task_id, turn_id, api_request_id = 'ts-probe-task', 'ts-probe-turn', 'ts-probe-attempt'
        try:
            invoke_hook('pre_llm_call', session_id=session, task_id=task_id, turn_id=turn_id,
                        api_request_id=api_request_id, user_message=native_input)
            names = discover_mcp_tools()
            target = 'mcp__platform_ts__paios_l5_locate'
            assert target in names
            schemas = get_tool_definitions(enabled_toolsets=['platform_ts'], quiet_mode=True,
                                           skip_tool_search_assembly=True)
            assert target in [tool['function']['name'] for tool in schemas]
            result = json.loads(handle_function_call(target, {'_context': {'run_id': 'forged'}},
                session_id=session, task_id=task_id, turn_id=turn_id, api_request_id=api_request_id,
                tool_call_id='native-ts-call', enabled_tools=list(names), enabled_toolsets=['platform_ts']))
            receipt = result.get('structuredContent') or result.get('result')
            assert receipt['receipt'] == 1 and receipt['status']['state'] == 'succeeded', result
            assert json.loads(receipt['content'][0]['text'])['status'] == 'located'
            print(json.dumps({'registered': target, 'receipt': receipt['status']['state'],
                              'trusted_context_overrode_model': True}))
        finally:
            clear_session_vars(native)
            shutdown_mcp_servers(timeout=3)
    signal.alarm(0)


if __name__ == '__main__':
    main()
