"""Loopback HTTP and bounded, fail-fast admission at the local builder bridge."""
import importlib.util
import http.client
from pathlib import Path
import socket
import sys
import threading

import pytest

ROOT = Path(__file__).parents[2] / 'integrations/hermes/personal_aios'
# The builder runs as a script beside its sibling modules; load it the same way.
sys.path.insert(0, str(ROOT))


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + '.py'))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    builder, client = module('workshop_builder'), module('workshop')
    monkeypatch.setattr(builder, 'build_tool', lambda body: {'built': body})
    monkeypatch.setattr(builder, 'build_capability', lambda body: {'capability': body})
    monkeypatch.setattr(builder, 'test_tool', lambda body: {'tested': body})
    monkeypatch.setattr(builder, 'hub_request', lambda body: {'hub': body})
    monkeypatch.setattr(builder, 'invoke_capability', lambda body: {'invoked': body})
    server = builder.builder_server(('127.0.0.1', 0), 'fixture-bearer', read_timeout=.3)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    token = tmp_path / 'bearer'
    token.write_text('fixture-bearer')
    config = {'builder_url': f'http://127.0.0.1:{server.server_port}',
              'builder_token_file': str(token)}
    try:
        yield builder, client, config, server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_loopback_http_required(bridge):
    _, client, config, server = bridge
    assert client.builder_request('/build', {'fixture': 1}, config) == {'built': {'fixture': 1}}
    assert client.builder_request('/capability-build', {'fixture': 1}, config) == {'capability': {'fixture': 1}}
    assert client.builder_request('/hub', {'action': 'search', 'value': 'fixture'}, config) == {
        'hub': {'action': 'search', 'value': 'fixture'}}
    for invalid in (f'https://127.0.0.1:{server.server_port}', f'http://localhost:{server.server_port}',
                    'http://192.0.2.10:18664', 'http://127.0.0.1', f'http://127.0.0.1:{server.server_port}/extra'):
        with pytest.raises(ValueError, match='http://127.0.0.1:<port>'):
            client.builder_request('/build', {}, {**config, 'builder_url': invalid})


def test_external_build_carries_admitted_context_over_loopback(bridge, monkeypatch, tmp_path):
    monkeypatch.syspath_prepend(str(ROOT.parent))
    from personal_aios import workshop, model_task_admission
    builder, _, config, _ = bridge
    for field in ('url', 'token_file'):
        monkeypatch.setenv('PAIOS_BUILDER_' + field.upper(), config['builder_' + field])
    # Production enables admission with a model projection and binds the native run.
    projection = tmp_path / 'projection.json'
    projection.write_text('{}')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(projection))
    from gateway.session_context import bind_api_run_conversation, reset_api_run_conversation
    admitted = []
    monkeypatch.setattr(model_task_admission, 'preflight', lambda role: admitted.append(role))
    files = {'plugin.json': '{}'}
    def build(body):
        from gateway.session_context import current_api_run_conversation
        assert current_api_run_conversation() == ('run-a', 'session-a')
        assert body == {'input': 'Build sample', 'name': 'sample', 'files': files}
        return {'name': 'sample', 'files': files}
    monkeypatch.setattr(builder, 'build_capability', build)
    token = bind_api_run_conversation('run-a', 'session-a')
    try:
        result = workshop.builder_request('/capability-build', {'input': 'Build sample', 'name': 'sample', 'files': files})
    finally:
        reset_api_run_conversation(token)
    assert result == {'name': 'sample', 'files': files}
    assert admitted == ['build']


def test_build_and_test_refuse_busy_without_queuing(bridge, monkeypatch):
    builder, client, config, _ = bridge
    entered, finish = threading.Event(), threading.Event()
    results = []
    def build(body):
        entered.set()
        assert finish.wait(5)
        return {'complete': True}
    monkeypatch.setattr(builder, 'build_tool', build)
    thread = threading.Thread(target=lambda: results.append(client.builder_request('/build', {}, config)))
    thread.start()
    try:
        assert entered.wait(2)
        for path in ('/build', '/capability-build', '/test', '/hub'):
            with pytest.raises(RuntimeError, match='the builder is busy'):
                client.builder_request(path, {}, config)
    finally:
        finish.set()
        thread.join(timeout=3)
    assert results == [{'complete': True}]
    assert client.builder_request('/test', {}, config) == {'tested': {}}


def test_capability_invoke_is_accepted_during_an_active_build(bridge, monkeypatch):
    builder, client, config, _ = bridge
    entered, finish = threading.Event(), threading.Event()
    results = []
    def build(body):
        entered.set()
        assert finish.wait(5)
        return {'complete': True}
    monkeypatch.setattr(builder, 'build_capability', build)
    thread = threading.Thread(target=lambda: results.append(client.builder_request('/capability-build', {}, config)))
    thread.start()
    try:
        assert entered.wait(2)
        assert client.builder_request('/capability-invoke', {'files': {'a': 'b'}, 'call': {'method': 'tools/call'}}, config) == {
            'invoked': {'files': {'a': 'b'}, 'call': {'method': 'tools/call'}}}
        with pytest.raises(RuntimeError, match='the builder is busy'):
            client.builder_request('/capability-build', {}, config)
    finally:
        finish.set()
        thread.join(timeout=3)
    assert results == [{'complete': True}]


@pytest.mark.parametrize('partial', [b'POST /build HTTP/1.1\r\n',
    b'POST /build HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer fixture-bearer\r\nContent-Length: 20\r\n\r\n{'])
def test_incomplete_headers_and_body_expire_without_blocking_accept(bridge, partial):
    _, client, config, server = bridge
    with socket.create_connection(('127.0.0.1', server.server_port), timeout=2) as connection:
        connection.sendall(partial)
        response = connection.recv(4096)
        assert not response or b'408' in response
    assert client.builder_request('/test', {}, config) == {'tested': {}}


def test_redirect_cannot_forward_bearer(bridge, monkeypatch):
    _, client, config, server = bridge
    def redirect(handler):
        handler.send_response(302)
        handler.send_header('Location', 'http://127.0.0.1:1/other')
        handler.end_headers()
    monkeypatch.setattr(server.RequestHandlerClass, 'do_POST', redirect)
    with pytest.raises(ValueError, match='redirects'):
        client.builder_request('/build', {}, config)


def test_native_hub_refusal_survives_http_bridge(bridge, monkeypatch):
    builder, client, config, _ = bridge
    def refused(body):
        raise builder.BuilderRefusal('Hub did not install a scanned package: native scan refused it')
    monkeypatch.setattr(builder, 'hub_request', refused)
    with pytest.raises(RuntimeError, match='native scan refused it'):
        client.builder_request('/hub', {'action': 'install', 'value': 'fixture'}, config)


def test_reasoned_and_approved_packages_are_not_stopped_by_a_second_transport_budget(bridge):
    _, client, config, _ = bridge
    package = {'fixture': '\\u0000' * 220000}
    assert client.builder_request('/build', package, config) == {'built': package}
    assert client.builder_request('/test', package, config) == {'tested': package}


@pytest.mark.parametrize('path', ['/build', '/test'])
def test_legacy_body_limit_rejects_headers_before_waiting_for_payload(bridge, monkeypatch, path):
    builder, _, _, server = bridge
    called = []
    monkeypatch.setattr(builder, 'build_tool', lambda body: called.append(body))
    monkeypatch.setattr(builder, 'test_tool', lambda body: called.append(body))
    connection = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=2)
    try:
        connection.putrequest('POST', path)
        connection.putheader('Authorization', 'Bearer fixture-bearer')
        connection.putheader('Content-Length', str(16 * 1024 * 1024 + 1))
        connection.endheaders()
        assert connection.getresponse().status == 413
    finally:
        connection.close()
    assert called == []


@pytest.mark.parametrize('path', ['/build', '/test'])
def test_caller_rejects_encoded_legacy_overflow_before_transport(bridge, monkeypatch, path):
    _, client, config, _ = bridge
    from unittest.mock import Mock
    opener = Mock()
    monkeypatch.setattr(client, 'build_opener', opener)
    with pytest.raises(ValueError, match='encoded body'):
        client.builder_request(path, {'files': {'fixture': '\x00' * (16 * 1024 * 1024 // 6 + 1)}}, config)
    opener.assert_not_called()


def test_legacy_truncated_body_is_not_dispatched(bridge, monkeypatch):
    from io import BytesIO
    builder, _, _, server = bridge
    called, statuses = [], []
    monkeypatch.setattr(builder, 'build_tool', lambda body: called.append(body))
    handler = object.__new__(server.RequestHandlerClass)
    handler.path = '/build'
    handler.headers = {'Authorization': 'Bearer fixture-bearer', 'Content-Length': '3'}
    handler.rfile = BytesIO(b'{}')
    handler.send_error = lambda status: statuses.append(status)
    handler.respond = lambda status, output: statuses.append(status)
    handler.do_POST()
    assert statuses == [400]
    assert called == []
