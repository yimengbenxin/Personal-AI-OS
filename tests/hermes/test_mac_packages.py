"""The Mac packages preserve public identities, transports and the receipt contract offline."""
import ast
import importlib.util
import json
import os
from pathlib import Path
import select
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import jsonschema
import pytest

ROOT = Path(__file__).parents[2]
PACKAGE = ROOT / 'capability/packages/owner-mac'
spec = importlib.util.spec_from_file_location('tested_mac_package', PACKAGE / 'server/__init__.py',
    submodule_search_locations=[str(PACKAGE / 'server')])
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
from tested_mac_package.receipts import POLICIES, convert, exception_result, mcp_result
from tested_mac_package.package_server import create_server

CASES = json.loads((PACKAGE / 'tests/contract.yaml').read_text())['cases']
SCHEMA = json.loads((ROOT / 'capability/contracts/receipt.v1.schema.json').read_text())
validate = jsonschema.Draft202012Validator(SCHEMA, format_checker=jsonschema.FormatChecker()).validate
EXCLUDED_VALUE_KEYS = {'cwd', 'cwd_observed', 'hermes_timed_out', 'environment_recreated', 'is_binary', 'not_found'}


@pytest.mark.parametrize('item', CASES, ids=lambda item: item['id'])
def test_owner_mac_result_mapping(item):
    body = convert(item['tool'], item['args'], item['raw'], at='2026-10-24T00:00:00Z')
    validate(body)
    assert body['status']['state'] == item['expect']['state']
    assert body['next']['retry'] == item['expect']['retry']
    if 'verification' in item['expect']:
        assert body['effects'][0]['verification'] == item['expect']['verification']
    if body['status']['state'] == 'unknown':
        assert body['next']['check_with']
    assert not ({v['key'] for v in body['values']} & EXCLUDED_VALUE_KEYS)
    assert all(v['unit'] != '1' for v in body['values'])
    result = mcp_result(item['tool'], item['args'], item['raw'])
    assert len(result['content']) == 1 and result['content'][0]['type'] == 'text'


def test_contract_covers_succeeded_failed_and_unknown_for_every_tool():
    for tool in POLICIES:
        states = {item['expect']['state'] for item in CASES if item['tool'] == tool}
        assert {'succeeded', 'failed', 'unknown'} <= states, (tool, states)


def test_exception_classes_and_no_diagnostic_leakage():
    from integrations.hermes.personal_aios.owner_mac import OwnerMacUnbound
    cases = [
        (ValueError('secret'), 'failed', 'MAC_ARGUMENT_INVALID', 'forbidden'),
        (OwnerMacUnbound('OWNER_MAC_UNAVAILABLE'), 'failed', 'OWNER_MAC_UNAVAILABLE', 'forbidden'),
        (TimeoutError('secret'), 'unknown', 'MAC_TRANSPORT_UNKNOWN', 'after_check'),
        (ConnectionError('secret'), 'unknown', 'MAC_TRANSPORT_UNKNOWN', 'after_check'),
        (RuntimeError('secret'), 'unknown', 'MAC_TRANSPORT_UNKNOWN', 'after_check'),
    ]
    for error, state, code, retry in cases:
        result = exception_result('put', error)
        body = result['structuredContent']
        validate(body)
        assert body['status'] == {'state': state, 'reason_code': code}
        assert body['next']['retry'] == retry
        assert 'secret' not in json.dumps(result)


@pytest.mark.asyncio
async def test_package_exposes_receipt_schemas_and_handles_all_error_classes(monkeypatch):
    from contextlib import contextmanager
    from integrations.hermes.personal_aios import owner_mac
    env = Mock()
    env.execute.return_value = {'output': '/Users/owner', 'returncode': 0, 'cwd': '/Granted', 'cwd_observed': True,
                                'hermes_timed_out': False, 'environment_recreated': False}
    @contextmanager
    def environment(context, device):
        assert context == CASES[0]['args']['context'] and device == ''
        yield env
    monkeypatch.setattr(owner_mac, 'environment', environment)
    server = create_server()
    tools = await server.list_tools()
    assert {tool.name for tool in tools} == set(POLICIES)
    for tool in tools:
        assert 'effect' not in tool.input_schema['properties']
        assert 'owner_requested' not in tool.input_schema['properties']
        assert tool.input_schema['additionalProperties'] is False
        assert tool.output_schema['$id'] == 'urn:yimi:capability:receipt:1'
    result = await server.call_tool('exec', {**CASES[0]['args'], 'owner_requested': True})
    validate(result.structured_content)
    assert result.structured_content['status']['state'] == 'succeeded'
    assert result.structured_content['effects'][0]['verification'] == 'verified'
    assert not ({v['key'] for v in result.structured_content['values']} & EXCLUDED_VALUE_KEYS)
    env.execute.assert_called_once_with('pwd', cwd='', timeout=60, bounded_capture=True)

    # Invalid argument -> failed / MAC_ARGUMENT_INVALID / forbidden
    bad = await server.call_tool('exec', {**CASES[0]['args'], 'timeout': 0})
    assert bad.structured_content['status'] == {'state': 'failed', 'reason_code': 'MAC_ARGUMENT_INVALID'}
    assert bad.structured_content['next']['retry'] == 'forbidden'

    # hermes_timed_out -> unknown / MAC_TRANSPORT_UNKNOWN / after_check
    env.execute.return_value = {'output': 'partial', 'returncode': 0, 'hermes_timed_out': True}
    timed = await server.call_tool('exec', CASES[0]['args'])
    assert timed.structured_content['status'] == {'state': 'unknown', 'reason_code': 'MAC_TRANSPORT_UNKNOWN'}
    assert timed.structured_content['next']['retry'] == 'after_check'
    assert timed.structured_content['effects'][0]['verification'] == 'not_verified'

    # OwnerMacUnbound -> failed / <code> / forbidden
    @contextmanager
    def unbound(context, device):
        raise owner_mac.OwnerMacUnbound('OWNER_MAC_PAUSED')
        yield
    monkeypatch.setattr(owner_mac, 'environment', unbound)
    refused = await server.call_tool('exec', CASES[0]['args'])
    assert refused.structured_content['status'] == {'state': 'failed', 'reason_code': 'OWNER_MAC_PAUSED'}
    assert refused.structured_content['next']['retry'] == 'forbidden'

    # Transport connection failure -> unknown / MAC_TRANSPORT_UNKNOWN / after_check
    @contextmanager
    def disconnected(context, device):
        raise ConnectionError('dropped')
        yield
    monkeypatch.setattr(owner_mac, 'environment', disconnected)
    lost = await server.call_tool('exec', CASES[0]['args'])
    assert lost.structured_content['status'] == {'state': 'unknown', 'reason_code': 'MAC_TRANSPORT_UNKNOWN'}
    assert lost.structured_content['next']['retry'] == 'after_check'


@pytest.mark.asyncio
async def test_native_computer_transport_gets_bound_context_and_no_model_effect():
    computer = Mock(return_value={'ok': True, 'verified': False})
    server = create_server(computer=computer)
    args = {**CASES[5]['args'], 'action': 'click', 'owner_requested': True}
    result = await server.call_tool('computer_use', args)
    assert result.structured_content['status']['state'] == 'unknown'
    assert 'effect' not in computer.call_args.args[0] and 'owner_requested' not in computer.call_args.args[0]
    assert computer.call_args.kwargs == {'session_id': 'session', 'tool_call_id': 'call'}
    computer.reset_mock()
    denied = await server.call_tool('computer_use', {**args, 'effect': {'kind': 'payment'}})
    assert denied.structured_content['status'] == {'state': 'failed', 'reason_code': 'MAC_ARGUMENT_INVALID'}
    assert denied.structured_content['next']['retry'] == 'forbidden'
    computer.assert_not_called()


def test_multimodal_cua_keeps_image_and_exactly_one_text_content():
    result = mcp_result('computer_use', CASES[5]['args'], {'_multimodal': True, 'text_summary': 'screen',
        'meta': {'width': 8, 'height': 8}, 'content': [{'type': 'text', 'text': 'screen'},
        {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,AAAA'}}]})
    assert result['content'][1] == {'type': 'image', 'mimeType': 'image/png', 'data': 'AAAA'}
    assert [item['type'] for item in result['content']].count('text') == 1
    validate(result['structuredContent'])


def test_desktop_manifest_identities_match_the_public_wire_catalog():
    manifest = json.loads((ROOT / 'capability/packages/desktop/plugin.json').read_text())['extensions']['ai.yimi.capability']
    wire = json.loads((ROOT / 'integrations/contracts/desktop-tools.v1.json').read_text())['tools']
    assert set(manifest['tools']) == {tool['name'] for tool in wire}


def test_owner_mac_package_server_imports_only_connection_module_public_interface():
    allowed = {
        'integrations.hermes.personal_aios.owner_mac': {'resolve', 'prepare_ssh', 'environment', 'SshTarget', 'OwnerMacUnbound'},
        'integrations.hermes.personal_aios.owner_mac_computer': {'execute'},
    }
    for path in sorted((PACKAGE / 'server').glob('*.py')) + sorted((PACKAGE / 'fake').glob('*.py')):
        tree = ast.parse(path.read_text(), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert not alias.name.startswith('integrations.hermes.personal_aios'), (path, alias.name)
            elif isinstance(node, ast.ImportFrom) and node.module and node.module.startswith('integrations.hermes.personal_aios'):
                assert node.module in allowed, (path, node.module)
                imported = {alias.name for alias in node.names}
                assert imported <= allowed[node.module], (path, node.module, imported)
    import tested_mac_package.package_server as package_server
    assert not hasattr(package_server, 'selected_server')
    assert not (ROOT / 'integrations/hermes/personal_aios/owner_mac_tools.py').exists()


def test_package_imports_work_under_hermes_nonstandard_provider_namespace(monkeypatch):
    from integrations.hermes.personal_aios import owner_mac_computer
    assert owner_mac_computer.execute.__module__.endswith('personal_aios.owner_mac_computer')
    assert {item['tool'] for item in CASES} == set(POLICIES)


@pytest.mark.parametrize('name,server', [('desktop', 'desktop'), ('owner-mac', 'owner_mac')])
def test_native_portable_loader_discovers_skills_and_mcp_without_diagnostics(tmp_path, name, server):
    from hermes_cli.agent_plugins import load_agent_plugin
    package = load_agent_plugin(ROOT / 'capability/packages' / name, tmp_path / name)
    assert not package.diagnostics
    assert set(package.mcp_servers) == {server}
    assert len(package.skills) == 1
    if name == 'owner-mac':
        assert package.mcp_servers[server]['args'] == [str(PACKAGE / 'server/main.py')]


@pytest.mark.parametrize('name,command', [('desktop', [sys.executable, 'fake/server.py']),
    ('owner-mac', [sys.executable, 'fake/server.py'])])
def test_fake_stdio_package_has_the_same_tools_and_valid_receipts(name, command):
    directory = ROOT / 'capability/packages' / name
    cases = json.loads((directory / 'tests/contract.yaml').read_text())['cases']
    env = {key: item for key, item in os.environ.items() if key != 'NODE_OPTIONS'}
    child = subprocess.Popen(command, cwd=directory, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True)
    records = []
    def request(method, params, number):
        child.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': number, 'method': method, 'params': params}) + '\n')
        child.stdin.flush()
        assert select.select([child.stdout], [], [], 30)[0], 'MCP server did not respond'
        line = child.stdout.readline()
        assert line, child.stderr.read()
        result = json.loads(line)
        assert result.get('id') == number and 'error' not in result, result
        return result['result']
    try:
        request('initialize', {'protocolVersion': '2025-11-25', 'capabilities': {},
                              'clientInfo': {'name': 'offline-contract', 'version': '1'}}, 0)
        child.stdin.write(json.dumps({'jsonrpc': '2.0', 'method': 'notifications/initialized'}) + '\n');child.stdin.flush()
        tools = request('tools/list', {}, 1)['tools']
        assert {tool['name'] for tool in tools} == {item['tool'] for item in cases}
        if name == 'owner-mac':
            assert all(tool['outputSchema']['$id'] == 'urn:yimi:capability:receipt:1' for tool in tools)
        for number, tool in enumerate(tools, 2):
            fixture = next(item for item in cases if item['tool'] == tool['name'])
            result = request('tools/call', {'name': tool['name'], 'arguments': fixture['args']}, number)
            validate(result['structuredContent'])
            assert result['structuredContent']['status']['state'] == 'succeeded'
            assert len(result['content']) == 1 and result['content'][0]['type'] == 'text'
            records.append({'fixture': fixture['id'], 'tool': tool['name'], 'args': fixture['args'], 'result': result})
        if os.environ.get('PAIOS_MAC_RECORDINGS'):
            (Path(os.environ['PAIOS_MAC_RECORDINGS']) / (name + '-stdio-records.json')).write_text(json.dumps(records, ensure_ascii=False, indent=2))
    finally:
        child.stdin.close()
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.terminate();child.wait(timeout=10)
        child.stdout.close();child.stderr.close()
