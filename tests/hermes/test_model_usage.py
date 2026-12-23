"""Fake-key real SDK retries and streaming reach the native attempt observer."""
import asyncio
import importlib.util
import json
import re
import os
import select
import subprocess
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest
from openai import OpenAI, AsyncOpenAI, APIStatusError

ROOT = Path(__file__).parents[2]
NATIVE = Path(os.environ['PAIOS_NATIVE_SOURCE_TEST_ROOT'])
sys.path.insert(0, str(ROOT / 'integrations/hermes/personal_aios'))
spec = importlib.util.spec_from_file_location('model_usage', ROOT / 'integrations/hermes/personal_aios/model_usage.py')
usage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage)
sys.modules['model_usage'] = usage


def configure(tmp_path, monkeypatch):
    path = tmp_path / 'projection.json'
    path.write_text(json.dumps({'environment_id': 'staging', 'profile': 'owner', 'revision': 4, 'group': 'brain',
        'config': {'providers': {'fake-primary': {'api': 'https://primary.invalid/v1'},
                                 'fake-fallback': {'api': 'https://fallback.invalid/v1'}}}}))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(path))
    monkeypatch.setattr(usage, '_projection', lambda: json.loads(path.read_text()))
    monkeypatch.setattr(usage, '_context', lambda: {'run_id': 'native-run', 'session_id': 'admitted-session',
        'request_id': 'logical-request', 'role': 'brain'})
    from types import SimpleNamespace
    monkeypatch.setattr(usage, 'journal_context', SimpleNamespace(get=lambda: lambda fact: None))
    facts = []
    monkeypatch.setattr(usage, 'publish', facts.append)
    return facts


RECORDED_USAGE = json.loads((ROOT / 'tests/hermes/fixtures/model-usage-responses.json').read_text())['cases']


@pytest.mark.parametrize('case', RECORDED_USAGE, ids=lambda case: case['id'])
@pytest.mark.parametrize('async_mode', [False, True])
def test_raw_usage_protocol_priority(tmp_path, monkeypatch, case, async_mode):
    facts = configure(tmp_path, monkeypatch)
    transport = httpx.MockTransport(lambda request: httpx.Response(200, json=case['response']))
    url = 'https://primary.invalid/v1/' + case['route']
    if async_mode:
        async def run():
            async with usage.instrument(httpx.AsyncClient(transport=transport)) as client:
                assert (await client.post(url, json={'model': 'fake-model'})).json() == case['response']
        asyncio.run(run())
    else:
        with usage.instrument(httpx.Client(transport=transport)) as client:
            assert client.post(url, json={'model': 'fake-model'}).json() == case['response']
    assert len(facts) == 1 and facts[0]['status'] == 'completed'
    assert facts[0]['original_usage'] == case['expected_usage']
    # Beside the normalized counters, the provider's own report survives verbatim: every numeric leaf by its path.
    report = case['response'].get('usage') or case['response'].get('response', {}).get('usage') or case['response']['message']['usage']
    leaves = lambda value, path='': {k: v for key, item in value.items() for k, v in (leaves(item, f'{path}{key}.').items()
        if isinstance(item, dict) else [(path + key, item)] if type(item) in (int, float) else [])}
    assert facts[0]['provider_usage'] == leaves(report)
    if case['id'] == 'deepseek-flat':
        assert facts[0]['provider_usage'] == {'prompt_tokens': 29960, 'completion_tokens': 210, 'prompt_cache_hit_tokens': 8704,
                                             'prompt_cache_miss_tokens': 21256, 'reasoning_tokens': 7}


def test_messages_partial_usage_keeps_earlier_counters_without_summing(tmp_path, monkeypatch):
    facts = configure(tmp_path, monkeypatch)
    start = {'type': 'message_start', 'message': {'usage': {
        'input_tokens': 100, 'output_tokens': 1, 'cache_read_input_tokens': 12, 'cache_creation_input_tokens': 5}}}
    delta = {'type': 'message_delta', 'usage': {'output_tokens': 20}}
    body = b''.join(b'data: ' + json.dumps(event).encode() + b'\n\n' for event in (start, start, delta, {'type': 'message_stop'}))
    with usage.instrument(httpx.Client(transport=httpx.MockTransport(lambda request:
            httpx.Response(200, content=body, headers={'content-type': 'text/event-stream'})))) as client:
        client.post('https://primary.invalid/v1/messages', json={'model': 'fake-model'})
    assert facts[0]['original_usage'] == {'input_tokens': 100, 'output_tokens': 20,
        'cache_read_input_tokens': 12, 'cache_creation_input_tokens': 5}


@pytest.fixture
def provider():
    """Real HTTP content decoding and incremental SSE, without a paid provider."""
    servers = []

    def serve(encoding, parts, status=200, content_type='text/event-stream', flush_parts=True, first_delay=0, between_delay=0):
        if encoding == 'gzip':
            compressor = zlib.compressobj(wbits=31)
            chunks = [compressor.compress(part) + compressor.flush(zlib.Z_SYNC_FLUSH) for part in parts]
            chunks.append(compressor.flush())
        elif encoding == 'br':
            try:
                import brotli
            except ImportError:
                import brotlicffi as brotli
            compressor = brotli.Compressor()
            chunks = ([compressor.process(part) + compressor.flush() for part in parts] + [compressor.finish()]
                if flush_parts else [brotli.compress(b''.join(parts))])
        else:
            chunks = parts
        requests = []

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *args):
                pass

            def do_POST(self):
                requests.append({'headers': dict(self.headers),
                    'body': json.loads(self.rfile.read(int(self.headers['Content-Length'])))})
                self.send_response(status)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Encoding', encoding)
                self.send_header('Transfer-Encoding', 'chunked')
                self.send_header('Connection', 'close')
                self.end_headers()
                try:
                    for index, chunk in enumerate(chunks):
                        delay = first_delay if index == 0 else between_delay
                        if delay:
                            time.sleep(delay)
                        if chunk:
                            self.wfile.write(f'{len(chunk):x}\r\n'.encode() + chunk + b'\r\n')
                            self.wfile.flush()
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The SDK closes as soon as it sees [DONE].

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        servers.append((server, thread))
        return f'http://127.0.0.1:{server.server_port}/v1', requests

    yield serve
    for server, thread in servers:
        server.shutdown()
        server.server_close()
        thread.join()


def local_client(tmp_path, monkeypatch, endpoint, async_mode):
    facts = configure(tmp_path, monkeypatch)
    projection = Path(os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    value = json.loads(projection.read_text())
    value['config']['providers'] = {'fake-primary': {'api': endpoint}}
    projection.write_text(json.dumps(value))
    client_type = httpx.AsyncClient if async_mode else httpx.Client
    sdk_type = AsyncOpenAI if async_mode else OpenAI
    return facts, sdk_type(base_url=endpoint, api_key='fake-key', max_retries=0,
        http_client=usage.instrument(client_type(trust_env=False)))


@pytest.mark.parametrize('async_mode', [False, True])
@pytest.mark.parametrize('buffered', [False, True])
def test_first_chunk_measures_first_stream_fragment_not_response_completion(tmp_path, monkeypatch, provider, async_mode, buffered):
    from types import SimpleNamespace
    observed = threading.Event()
    def fragments():
        yield b'data: {"id":'
        assert observed.wait(60), 'first fragment was not observed before stream completion'
        yield b'"first","choices":[]}\n\ndata: [DONE]\n\n'
    endpoint, _ = provider('identity', fragments())
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, async_mode)
    monkeypatch.setattr(usage, 'time', SimpleNamespace(monotonic=lambda: 100.0))
    monkeypatch.setattr(sys.modules['model_usage_stream'], 'time',
                        SimpleNamespace(monotonic=lambda: (observed.set(), 100.25)[1]))
    if async_mode:
        async def run():
            async with sdk:
                if buffered:
                    await sdk._client.post(endpoint + '/chat/completions', json={'model': 'fake-model', 'stream': True})
                else:
                    async with sdk._client.stream('POST', endpoint + '/chat/completions', json={'model': 'fake-model', 'stream': True}) as response:
                        await response.aread()
        asyncio.run(run())
    else:
        with sdk:
            if buffered:
                sdk._client.post(endpoint + '/chat/completions', json={'model': 'fake-model', 'stream': True})
            else:
                with sdk._client.stream('POST', endpoint + '/chat/completions', json={'model': 'fake-model', 'stream': True}) as response:
                    response.read()
    assert len(facts) == 1 and facts[0]['first_chunk_ms'] == 250


def test_production_row_with_brotli_sdk_completion(tmp_path, monkeypatch, provider):
    event = b'data: ' + json.dumps({'id': 'production-repro', 'choices': [], 'usage': {
        'prompt_tokens': 29960, 'completion_tokens': 210,
        'prompt_tokens_details': {'cached_tokens': 8704}}}).encode() + b'\n\n: 1\n\ndata: [DONE]\n\n'
    endpoint, _ = provider('br', [event], flush_parts=False)
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, False)
    with sdk:
        with sdk.chat.completions.create(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], stream=True) as stream:
            chunks = list(stream)
    assert chunks[0].usage.prompt_tokens == 29960
    assert len(facts) == 1
    assert {key: facts[0][key] for key in ('status', 'input_tokens', 'output_tokens', 'original_usage')} == {
        'status': 'completed', 'input_tokens': 29960, 'output_tokens': 210,
        'original_usage': {'prompt_tokens': 29960, 'completion_tokens': 210, 'cached_tokens': 8704}}


@pytest.mark.parametrize('encoding', ['br', 'gzip', 'identity'])
@pytest.mark.parametrize('async_mode', [False, True])
def test_compressed_sdk_stream_observes_decoded_usage_before_done(tmp_path, monkeypatch, provider, encoding, async_mode):
    provider_usage = {'prompt_tokens': 29960, 'completion_tokens': 210,
        'prompt_tokens_details': {'cached_tokens': 8704}}
    event = b'data: ' + json.dumps({'id': 'production-repro', 'choices': [], 'usage': provider_usage}).encode() + b'\n\n'
    endpoint, requests = provider(encoding, [event[:45], event[45:], b'data: [DO', b'NE]\n\n', b': trailer\n\n'])
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, async_mode)
    args = dict(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], stream=True,
        stream_options={'include_usage': True})
    if async_mode:
        async def run():
            async with sdk:
                async with await sdk.chat.completions.create(**args) as stream:
                    return [chunk async for chunk in stream]
        chunks = asyncio.run(run())
    else:
        with sdk:
            with sdk.chat.completions.create(**args) as stream:
                chunks = list(stream)
    assert chunks[0].usage.prompt_tokens == 29960, 'The SDK really completed and decoded usage'
    assert len(facts) == 1
    assert {key: facts[0][key] for key in ('status', 'input_tokens', 'output_tokens', 'original_usage')} == {
        'status': 'completed', 'input_tokens': 29960, 'output_tokens': 210,
        'original_usage': {'prompt_tokens': 29960, 'completion_tokens': 210, 'cached_tokens': 8704}}
    assert 'br' in requests[0]['headers']['Accept-Encoding']
    assert requests[0]['body']['stream_options'] == {'include_usage': True}


@pytest.mark.parametrize('encoding', ['br', 'gzip', 'identity'])
@pytest.mark.parametrize('async_mode', [False, True])
def test_compressed_sdk_early_close_preserves_seen_usage(tmp_path, monkeypatch, provider, encoding, async_mode):
    event = b'data: {"id":"partial","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\n'
    endpoint, _ = provider(encoding, [event, b'data: [DONE]\n\n'])
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, async_mode)
    args = dict(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], stream=True)
    if async_mode:
        async def run():
            async with sdk:
                async with await sdk.chat.completions.create(**args) as stream:
                    assert (await stream.__anext__()).usage.prompt_tokens == 7
        asyncio.run(run())
    else:
        with sdk:
            with sdk.chat.completions.create(**args) as stream:
                assert next(stream).usage.prompt_tokens == 7
    assert len(facts) == 1
    assert facts[0]['status'] == 'cancelled'
    assert (facts[0]['input_tokens'], facts[0]['output_tokens']) == (7, 2)


@pytest.mark.parametrize('encoding', ['br', 'gzip', 'identity'])
@pytest.mark.parametrize('async_mode', [False, True])
@pytest.mark.parametrize('status', [200, 429])
def test_compressed_nonstreaming_and_http_error(tmp_path, monkeypatch, provider, encoding, async_mode, status):
    body = {'id': 'json', 'choices': [], 'usage': {'prompt_tokens': 11, 'completion_tokens': 3}} if status == 200 else {'error': {'message': 'rate limited'}}
    endpoint, _ = provider(encoding, [json.dumps(body, indent=2).encode()], status, 'application/json')
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, async_mode)
    args = dict(model='fake-model', messages=[{'role': 'user', 'content': 'test'}])
    if async_mode:
        async def run():
            async with sdk:
                if status == 200:
                    assert (await sdk.chat.completions.create(**args)).usage.prompt_tokens == 11
                else:
                    with pytest.raises(APIStatusError):
                        await sdk.chat.completions.create(**args)
        asyncio.run(run())
    else:
        with sdk:
            if status == 200:
                assert sdk.chat.completions.create(**args).usage.prompt_tokens == 11
            else:
                with pytest.raises(APIStatusError):
                    sdk.chat.completions.create(**args)
    assert len(facts) == 1
    assert facts[0]['status'] == ('completed' if status == 200 else 'failed')
    assert facts[0]['input_tokens'] == (11 if status == 200 else None)
    assert 'first_chunk_ms' not in facts[0]


@pytest.mark.parametrize('route,event', [('responses', {'type': 'response.completed', 'response': {
    'usage': {'input_tokens': 11, 'output_tokens': 3}}}),
    ('messages', {'type': 'message_stop', 'usage': {'input_tokens': 11, 'output_tokens': 3}})])
@pytest.mark.parametrize('async_mode', [False, True])
def test_terminal_event_close_is_completed(tmp_path, monkeypatch, provider, route, event, async_mode):
    endpoint, _ = provider('br', [b'data: ' + json.dumps(event).encode() + b'\n\n', b': trailer\n\n'])
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, async_mode)
    client = sdk._client
    if async_mode:
        async def run():
            async with sdk:
                async with client.stream('POST', endpoint + '/' + route, json={'model': 'fake-model'}) as response:
                    line = await response.aiter_lines().__anext__()
                    assert json.loads(line[5:]) == event
        asyncio.run(run())
    else:
        with sdk:
            with client.stream('POST', endpoint + '/' + route, json={'model': 'fake-model'}) as response:
                assert json.loads(next(response.iter_lines())[5:]) == event
    assert len(facts) == 1
    assert (facts[0]['status'], facts[0]['input_tokens'], facts[0]['output_tokens']) == ('completed', 11, 3)


@pytest.mark.parametrize('async_mode', [False, True])
def test_streamed_json_read_reaches_eof_before_recording(tmp_path, monkeypatch, provider, async_mode):
    body = json.dumps({'id': 'json', 'choices': [], 'usage': {'prompt_tokens': 11, 'completion_tokens': 3}}, indent=2).encode()
    endpoint, _ = provider('gzip', [body[:30], body[30:]], content_type='application/json')
    facts, sdk = local_client(tmp_path, monkeypatch, endpoint, async_mode)
    args = dict(model='fake-model', messages=[{'role': 'user', 'content': 'test'}])
    if async_mode:
        async def run():
            async with sdk:
                async with sdk.chat.completions.with_streaming_response.create(**args) as response:
                    assert (await response.parse()).usage.prompt_tokens == 11
        asyncio.run(run())
    else:
        with sdk:
            with sdk.chat.completions.with_streaming_response.create(**args) as response:
                assert response.parse().usage.prompt_tokens == 11
    assert len(facts) == 1
    assert (facts[0]['status'], facts[0]['input_tokens'], facts[0]['output_tokens']) == ('completed', 11, 3)


@pytest.mark.parametrize('async_mode', [False, True])
def test_close_during_blocked_read_is_cancelled(tmp_path, monkeypatch, async_mode):
    facts = configure(tmp_path, monkeypatch)
    entered, released, finished = threading.Event(), threading.Event(), threading.Event()

    class BlockedStream(httpx.SyncByteStream, httpx.AsyncByteStream):
        def __iter__(self):
            entered.set()
            released.wait(5)
            yield from ()

        def close(self):
            released.set()
            assert finished.wait(2)

        async def __aiter__(self):
            entered.set()
            await asyncio.to_thread(released.wait, 5)
            for chunk in ():
                yield chunk

        async def aclose(self):
            released.set()
            assert await asyncio.to_thread(finished.wait, 2)

    client_type = httpx.AsyncClient if async_mode else httpx.Client
    sdk_type = AsyncOpenAI if async_mode else OpenAI
    client = usage.instrument(client_type(transport=httpx.MockTransport(lambda request:
        httpx.Response(200, stream=BlockedStream(), headers={'content-type': 'text/event-stream'}))))
    sdk = sdk_type(base_url='https://primary.invalid/v1', api_key='fake-key', http_client=client)
    args = dict(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], stream=True)
    if async_mode:
        async def run():
            async with sdk:
                stream = await sdk.chat.completions.create(**args)
                async def read():
                    try:
                        return [chunk async for chunk in stream]
                    finally:
                        finished.set()
                reader = asyncio.create_task(read())
                try:
                    assert await asyncio.to_thread(entered.wait, 2)
                    await stream.close()
                finally:
                    released.set()
                    await reader
        asyncio.run(run())
    else:
        with sdk:
            stream = sdk.chat.completions.create(**args)
            def read():
                try:
                    list(stream)
                finally:
                    finished.set()
            reader = threading.Thread(target=read)
            reader.start()
            try:
                assert entered.wait(2)
                stream.close()
            finally:
                released.set()
                reader.join(5)
    assert len(facts) == 1
    assert facts[0]['status'] == 'cancelled'


def test_actual_sdk_retry_and_fallback_are_separate_attempts(tmp_path, monkeypatch):
    facts = configure(tmp_path, monkeypatch)
    sends = []

    def handle(request):
        sends.append(str(request.url))
        if len(sends) == 1:
            return httpx.Response(503, json={'error': {'message': 'provider unavailable'}})
        return httpx.Response(200, json={'id': 'fake', 'object': 'chat.completion', 'created': 1,
            'model': 'fake-model', 'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'ok'}, 'finish_reason': 'stop'}],
            'usage': {'prompt_tokens': 11, 'completion_tokens': 3, 'total_tokens': 14}})

    client = usage.instrument(httpx.Client(transport=httpx.MockTransport(handle)))
    with OpenAI(base_url='https://primary.invalid/v1', api_key='fake-key-never-publish', http_client=client, max_retries=1) as sdk:
        sdk.chat.completions.create(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], max_tokens=8192)
        sdk.base_url = 'https://fallback.invalid/v1/'
        sdk.chat.completions.create(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], max_tokens=128)
    assert len(facts) == 3
    assert len({fact['attempt_id'] for fact in facts}) == 3
    assert {fact['request_id'] for fact in facts} == {'logical-request'}
    assert [fact['status'] for fact in facts] == ['failed', 'completed', 'completed']
    assert [fact['max_tokens'] for fact in facts] == [8192, 8192, 128]
    assert [fact['provider_id'] for fact in facts] == ['fake-primary', 'fake-primary', 'fake-fallback']
    assert facts[0]['input_tokens'] is None
    assert facts[0]['fallback_reason'] == 'provider_error'
    assert facts[1]['input_tokens'] == 11
    assert facts[1]['original_usage']['completion_tokens'] == 3
    assert all(fact['cost']['kind'] == 'unknown' for fact in facts)
    assert all(re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', fact['captured_at']) for fact in facts)
    assert 'fake-key-never-publish' not in json.dumps(facts)
    assert 'provider unavailable' not in json.dumps(facts)


def test_stream_usage_records_final_usage_and_async_source(tmp_path, monkeypatch):
    facts = configure(tmp_path, monkeypatch)
    data = b'data: {"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n'

    async def run():
        client = usage.instrument(httpx.AsyncClient(transport=httpx.MockTransport(
            lambda request: httpx.Response(200, content=data, headers={'content-type': 'text/event-stream'}))))
        async with client:
            async with client.stream('POST', 'https://primary.invalid/v1/chat/completions', json={'model': 'fake-model'}) as response:
                assert b''.join([part async for part in response.aiter_bytes()]) == data

    asyncio.run(run())
    assert len(facts) == 1
    assert facts[0]['status'] == 'completed'
    assert facts[0]['input_tokens'] == 7
    assert facts[0]['output_tokens'] == 2


def test_sdk_stream_done_is_completed_even_when_sdk_stops_before_transport_exhaustion(tmp_path, monkeypatch):
    facts = configure(tmp_path, monkeypatch)
    data = b'data: {"id":"fake","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
    client = usage.instrument(httpx.Client(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, stream=httpx.ByteStream(data), headers={'content-type': 'text/event-stream'}))))
    with OpenAI(base_url='https://primary.invalid/v1', api_key='fake-key', http_client=client) as sdk:
        with sdk.chat.completions.create(model='fake-model', messages=[{'role': 'user', 'content': 'test'}], stream=True) as stream:
            list(stream)
    assert facts[0]['status'] == 'completed'
    assert facts[0]['output_tokens'] == 2


def test_native_delegate_refuses_new_child_before_credentials_or_construction(tmp_path):
    code = '''
import json
from types import SimpleNamespace
from agent import model_usage
from tools import delegate_tool
receipt={'allowed':False,'status':'paused','settings_entry':'模型与密钥'}
model_usage.new_task_admission=lambda role: receipt
def forbidden(*args,**kwargs):raise AssertionError('child construction reached')
delegate_tool._resolve_delegation_credentials=forbidden
delegate_tool._build_child_agent=forbidden
assert json.loads(delegate_tool.delegate_task(goal='new paid child',parent_agent=SimpleNamespace()))==receipt
'''
    result = subprocess.run([sys.executable, '-c', code], env={**os.environ, 'PYTHONPATH': str(NATIVE),
        'HERMES_HOME': str(tmp_path), 'PYTHONDONTWRITEBYTECODE': '1'}, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_two_providers_on_one_host_are_recorded_by_native_provider_id(tmp_path, monkeypatch):
    facts = configure(tmp_path, monkeypatch)
    projection = Path(os.environ['PAIOS_MODEL_SETTINGS_PROJECTION'])
    value = json.loads(projection.read_text())
    value['config']['providers']['same-endpoint'] = {'api': 'https://primary.invalid/v1'}
    projection.write_text(json.dumps(value))
    client = usage.instrument(httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, json={'usage': {}}))))
    original = usage._context
    for provider in ('same-endpoint', 'fake-primary'):
        monkeypatch.setattr(usage, '_context', lambda: {**original(), '_provider': provider})
        assert client.post('https://primary.invalid/v1/chat/completions', json={'model': 'fake-model'}).status_code == 200
    assert [fact['provider_id'] for fact in facts] == ['same-endpoint', 'fake-primary']
    client.close()


def test_active_native_generation_is_used_before_bootstrap_pointer_publication(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(NATIVE))
    import yaml
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    home = tmp_path / 'active'
    home.mkdir()
    old, applied = tmp_path / 'current.json', home / 'immutable-revision.json'
    old.write_text('{"revision":6}')
    applied.write_text('{"revision":7,"group":"build","profile":"builder"}')
    (home / 'config.yaml').write_text(yaml.safe_dump({'secrets': {'personal_aios': {'projection': str(applied)}}}))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(old))
    token = set_hermes_home_override(home)
    try:
        assert usage._projection() == {'revision': 7, 'group': 'build', 'profile': 'builder'}
    finally:
        reset_hermes_home_override(token)


def test_build_preflight_refusal_and_remote_context_preserve_the_admitted_source(tmp_path, monkeypatch):
    configure(tmp_path, monkeypatch)
    monkeypatch.syspath_prepend(str(NATIVE))
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes/personal_aios'))
    monkeypatch.setitem(sys.modules, 'model_usage', usage)
    admission_spec = importlib.util.spec_from_file_location('model_task_admission', ROOT / 'integrations/hermes/personal_aios/model_task_admission.py')
    admission = importlib.util.module_from_spec(admission_spec)
    admission_spec.loader.exec_module(admission)
    monkeypatch.setitem(sys.modules, 'model_task_admission', admission)
    key = tmp_path / 'service-token'
    key.write_text('fake-service-source-only-token')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(key))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', 'http://127.0.0.1:1')
    class Reply:
        def __enter__(self): return self
        def __exit__(self, *args): return False
        def read(self, limit): return b'{"allowed":false,"status":"paused","settings_entry":"models"}'
    def request_admission(request, timeout=None):
        assert timeout == 15.0
        assert request.full_url == 'http://127.0.0.1:1/internal/model-settings/admission'
        assert json.loads(request.data) == {'run_id': 'native-run', 'session_id': 'admitted-session',
            'environment': 'staging', 'profile': 'owner', 'role': 'delegation'}
        return Reply()
    monkeypatch.setattr(admission, 'urlopen', request_admission)
    assert admission.preflight('delegation')['status'] == 'paused'
    monkeypatch.setattr(admission, 'preflight', lambda role: {'allowed': False, 'status': 'paused', 'settings_entry': '模型与密钥'})
    builder_spec = importlib.util.spec_from_file_location('workshop_builder', ROOT / 'integrations/hermes/personal_aios/workshop_builder.py')
    builder = importlib.util.module_from_spec(builder_spec)
    builder_spec.loader.exec_module(builder)
    import pytest
    with pytest.raises(ValueError, match='paused'):
        builder.build_tool({})
    with pytest.raises(ValueError, match='paused'):
        builder.repair_product({})
    from gateway.session_context import current_api_run_conversation
    body = {'input': 'data-free', '_model_context': {'run_id': 'parent-run', 'session_id': 'canonical-session'}}
    with admission.remote_context(body):
        assert current_api_run_conversation() == ('parent-run', 'canonical-session')
        assert '_model_context' not in body
    assert current_api_run_conversation() is None


def test_auxiliary_rpc_binds_existing_execution_and_journals_before_http_failure(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from urllib.error import URLError
    from gateway.session_context import current_api_run_conversation
    from agent.model_usage import journal_context
    spec = importlib.util.spec_from_file_location('usage_bound_rpc', ROOT / 'integrations/hermes/personal_aios/run_api.py')
    rpc = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rpc)
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', 'enabled')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', 'http://integration.invalid')
    key = tmp_path / 'service-token'
    key.write_text('fake-service-token-only')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(key))
    monkeypatch.setattr(usage, '_projection', lambda: {'environment_id': 'staging', 'profile': 'owner',
        'revision': 4, 'group': 'brain', 'config': {'providers': {'fake-primary': {'api': 'https://primary.invalid/v1'}}}})
    failures = []
    def down(request, timeout=None):
        assert timeout == 15.0
        failures.append(request)
        raise URLError('offline fixture')
    monkeypatch.setattr(usage, 'urlopen', down)
    source = {'conversation_session_id': 'source-session', 'activity_events': []}
    server = SimpleNamespace(_run_statuses={'source-run': source}, _run_idempotency_ids=set(), _run_streams={})
    async def run():
        for role in ('call.intent', 'auxiliary.vision'):
            with rpc.auxiliary_execution(server, {'_model_context': {'run_id': 'source-run', 'session_id': 'source-session'}}, role):
                assert current_api_run_conversation()[:2] == ('source-run', 'source-session')
                assert usage._context()['request_id'] == usage._context()['request_id']
                transport = usage.instrument(httpx.AsyncClient(transport=httpx.MockTransport(lambda request:
                    httpx.Response(200, json={'model': 'fake-model', 'usage': {'prompt_tokens': 9, 'completion_tokens': 2}}))))
                async with transport:
                    async with transport.stream('POST', 'https://primary.invalid/v1/chat/completions', json={'model': 'fake-model'}) as response:
                        await response.aread()
    asyncio.run(run())
    facts = [json.loads(event['text']) for event in source['activity_events']]
    assert [fact['role'] for fact in facts] == ['call.intent', 'auxiliary.vision']
    assert all(fact['run_id'] == 'source-run' and fact['session_id'] == 'source-session' for fact in facts)
    assert len(failures) == 2
    assert current_api_run_conversation() is None and journal_context.get() is None
    # Attribution only records: an unknown or stale run still classifies, unbound.
    for context in ({}, {'run_id': 'source-run', 'session_id': 'other-session'}, {'run_id': 'ended-run', 'session_id': 'source-session'}):
        with rpc.auxiliary_execution(server, {'_model_context': context}, 'call.intent'):
            assert current_api_run_conversation() is None and journal_context.get() is None


def test_auxiliary_without_native_run_keeps_existing_front_inference_supported(monkeypatch):
    from types import SimpleNamespace
    from agent.model_usage import usage_context, journal_context
    spec = importlib.util.spec_from_file_location('usage_nonrun_rpc', ROOT / 'integrations/hermes/personal_aios/run_api.py')
    rpc = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rpc)
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', 'enabled')
    with rpc.auxiliary_execution(SimpleNamespace(), {'text': 'current turn'}, 'call.intent'):
        assert usage_context.get()[0] == 'call.intent'
        assert journal_context.get() is None
    assert journal_context.get() is None
    from agent.model_usage import source_context
    proof = {'kind': 'capture', 'raw_ref': 'l5:exact-source', 'archive_revision': 'exact-revision',
             'principal_id': 'owner', 'device_id': 'camera'}
    with rpc.auxiliary_execution(SimpleNamespace(), {'source_context': proof}, 'auxiliary.vision'):
        assert source_context.get() == proof
        assert usage._context()['source_context'] == proof
    assert source_context.get() is None


def test_nonrun_source_started_is_durable_before_wire_and_completion_reuses_uuid(tmp_path, monkeypatch):
    import io
    from contextlib import nullcontext
    from urllib.error import HTTPError, URLError
    from types import SimpleNamespace
    facts = configure(tmp_path, monkeypatch)
    origin = {'kind': 'capture', 'raw_ref': 'l5:exact-frame', 'archive_revision': 'exact-revision',
              'principal_id': 'fixture-owner', 'device_id': 'fixture-camera'}
    monkeypatch.setattr(usage, '_context', lambda: {'run_id': '', 'session_id': origin['raw_ref'],
        'request_id': 'caption-request', 'role': 'auxiliary.vision', 'source_context': origin})
    # Restore the real request publisher; configure intentionally captures terminal-only fixtures.
    spec = importlib.util.spec_from_file_location('source_attempt_publisher', ROOT / 'integrations/hermes/personal_aios/model_usage.py')
    real = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(real)
    monkeypatch.setattr(usage, 'publish', real.publish)
    token = tmp_path / 'service-token'
    token.write_text('fake-service-token')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(token))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', 'http://integration.invalid')
    wire = []
    reject = False
    def receive(request, timeout=None):
        assert timeout == 15.0
        fact = json.loads(request.data)
        if reject:
            raise reject if isinstance(reject, Exception) else URLError('fixture-start-unavailable')
        facts.append(fact)
        return nullcontext(SimpleNamespace(read=lambda limit: b'{}'))
    monkeypatch.setattr(real, 'urlopen', receive)
    def infer(request):
        assert facts[-1]['phase'] == 'started'
        wire.append(request)
        return httpx.Response(200, json={'usage': {'prompt_tokens': 4, 'completion_tokens': 1}})
    with usage.instrument(httpx.Client(transport=httpx.MockTransport(infer))) as client:
        client.post('https://primary.invalid/v1/chat/completions', json={'model': 'fake-model'})
        assert [fact['phase'] for fact in facts] == ['started', 'terminal']
        assert facts[0]['attempt_id'] == facts[1]['attempt_id']
        assert facts[0]['input_tokens'] is None and facts[1]['input_tokens'] == 4
        assert facts[0]['source_context'] == origin
    # Usage only records: a refusing or unreachable usage service and an unbound call never stop inference.
    proceeded = []
    with usage.instrument(httpx.Client(transport=httpx.MockTransport(
            lambda request: proceeded.append(request) or httpx.Response(200, json={'usage': {}})))) as client:
        for reject in (True, HTTPError('http://integration.invalid', 403, 'Forbidden', {},
                                       io.BytesIO(b'{"error":{"code":"MODEL_USAGE_SOURCE_MISMATCH"}}'))):
            client.post('https://primary.invalid/v1/chat/completions', json={'model': 'fake-model'})
        reject = False
        from agent import model_usage as native_usage
        monkeypatch.setattr(usage, 'journal_context', native_usage.journal_context)
        monkeypatch.setattr(usage, '_context', lambda: {'run_id': '', 'session_id': '', 'request_id': 'unbound', 'role': 'brain'})
        client.post('https://primary.invalid/v1/chat/completions', json={'model': 'fake-model'})
    assert len(wire) == 1 and len(proceeded) == 3
    assert facts[-1]['request_id'] == 'unbound' and facts[-1]['status'] == 'completed'


def test_paid_cron_keeps_creator_execution_and_refuses_unknown_or_paused_source(tmp_path, monkeypatch):
    import pytest
    from contextlib import nullcontext
    from cron import jobs, scheduler
    from agent import model_usage as native_usage
    from gateway.session_context import bind_api_run_conversation, reset_api_run_conversation
    saved = []
    monkeypatch.setattr(jobs, '_jobs_lock', nullcontext)
    monkeypatch.setattr(jobs, 'load_jobs', lambda: [])
    monkeypatch.setattr(jobs, 'save_jobs', saved.extend)
    source = {'kind': 'run', 'run_id': 'exact-parent-run', 'session_id': 'exact-parent-session',
              'principal_id': 'exact-owner', 'processed_event_id': 'exact-original-event'}
    origin = native_usage.origin_context.set(source)
    token = bind_api_run_conversation('exact-parent-run', 'exact-parent-session')
    try:
        job = jobs.create_job('fixture paid cron', 'every 1h')
    finally:
        reset_api_run_conversation(token)
        native_usage.origin_context.reset(origin)
    assert saved[0]['model_usage_source'] == source
    monkeypatch.delenv('PAIOS_MODEL_SETTINGS_PROJECTION', raising=False)
    monkeypatch.setattr(scheduler, '_resolve_job_workdir', lambda job, job_id: None)
    monkeypatch.syspath_prepend(str(ROOT / 'integrations/hermes/personal_aios'))
    monkeypatch.setitem(sys.modules, 'model_usage', usage)
    admission_spec = importlib.util.spec_from_file_location('model_task_admission', ROOT / 'integrations/hermes/personal_aios/model_task_admission.py')
    admission = importlib.util.module_from_spec(admission_spec)
    admission_spec.loader.exec_module(admission)
    monkeypatch.setattr(usage, '_projection', lambda: {'environment_id': 'staging', 'profile': 'owner'})
    key = tmp_path / 'cron-service-token'
    key.write_text('fixture-service-boundary')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(key))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', 'http://127.0.0.1:1')
    calls = []
    class Reply:
        def __enter__(self): return self
        def __exit__(self, *args): return False
        def read(self, limit): return b'{"allowed":false,"status":"paused","settings_entry":"models"}'
    def request_admission(request, timeout=None):
        assert timeout == 15.0
        body = json.loads(request.data)
        assert request.full_url == 'http://127.0.0.1:1/internal/model-settings/admission'
        assert body == {'run_id': source['run_id'], 'session_id': source['session_id'],
                        'source_context': source, 'environment': 'staging', 'profile': 'owner', 'role': 'cron'}
        calls.append((body['role'], native_usage.source_context.get()))
        return Reply()
    monkeypatch.setattr(admission, 'urlopen', request_admission)
    monkeypatch.setattr(native_usage, 'new_task_admission', native_usage.new_task_admission)
    admission.install()
    scope = scheduler._CronRunScope(job, job['id'], 'new-execution')
    try:
        with pytest.raises(RuntimeError, match='paused'):
            scope.enter()
        assert native_usage.source_context.get() is None
    finally:
        scope.exit()
    assert calls == [('cron', source)] and native_usage.source_context.get() is None
    legacy = scheduler._CronRunScope({'id': 'legacy-unbound'}, 'legacy-unbound', 'new-execution')
    try:
        with pytest.raises(RuntimeError, match='MODEL_USAGE_SOURCE_REQUIRED_RESCHEDULE'):
            legacy.enter()
    finally:
        legacy.exit()
    assert calls == [('cron', source)], 'missing origin must be refused before the service request'


def test_cron_default_admission_is_noop_without_product_configuration(tmp_path, monkeypatch):
    from cron import scheduler
    from agent import model_usage as native_usage
    from tools import mcp_tool_costs
    monkeypatch.delenv('PAIOS_MODEL_SETTINGS_PROJECTION', raising=False)
    monkeypatch.setattr(scheduler, '_resolve_job_workdir', lambda job, job_id: None)
    # Load the shipped generic callback itself, rather than a test lambda that merely returns None.
    namespace = {}
    exec(compile((NATIVE / 'agent/model_usage.py').read_text(), 'native-model-usage-default', 'exec'), namespace)
    monkeypatch.setattr(native_usage, 'new_task_admission', namespace['new_task_admission'])
    ambient = {'kind': 'run', 'run_id': 'ambient-run', 'session_id': 'ambient-session'}
    token = native_usage.source_context.set(ambient)
    spend = mcp_tool_costs._run_key.get()
    scope = scheduler._CronRunScope({'id': 'unconfigured'}, 'unconfigured', 'default-execution')
    try:
        scope.enter()
        assert native_usage.source_context.get() is None
        assert mcp_tool_costs._run_key.get() == scope.task_id
    finally:
        scope.exit()
        assert native_usage.source_context.get() == ambient
        assert mcp_tool_costs._run_key.get() == spend
        native_usage.source_context.reset(token)


def test_cron_generic_callback_binds_concurrent_job_sources_without_product_selector(tmp_path, monkeypatch):
    import concurrent.futures
    from cron import scheduler
    from agent import model_usage as native_usage
    from tools import mcp_tool_costs
    monkeypatch.delenv('PAIOS_MODEL_SETTINGS_PROJECTION', raising=False)
    monkeypatch.setattr(scheduler, '_resolve_job_workdir', lambda job, job_id: None)
    barrier = threading.Barrier(2)
    seen = []
    def admit(role):
        source = native_usage.source_context.get()
        barrier.wait(timeout=60)
        assert native_usage.source_context.get() == source
        seen.append((role, source))
    monkeypatch.setattr(native_usage, 'new_task_admission', admit)
    def enter(index):
        source = {'kind': 'run', 'run_id': f'creator-{index}', 'session_id': f'owner-{index}'}
        ambient = {'kind': 'run', 'run_id': f'ambient-{index}', 'session_id': f'ambient-owner-{index}'}
        token = native_usage.source_context.set(ambient)
        spend = mcp_tool_costs._run_key.get()
        scope = scheduler._CronRunScope({'id': f'job-{index}', 'model_usage_source': source}, f'job-{index}', f'execution-{index}')
        try:
            scope.enter()
            assert native_usage.source_context.get() == source
            assert mcp_tool_costs._run_key.get() == scope.task_id
        finally:
            scope.exit()
            assert native_usage.source_context.get() == ambient
            assert mcp_tool_costs._run_key.get() == spend
            native_usage.source_context.reset(token)
        return source
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        sources = list(pool.map(enter, [1, 2]))
    assert sorted(seen, key=lambda row: row[1]['run_id']) == [('cron', source) for source in sources]


@pytest.fixture
def platform_vision_gateway(tmp_path, monkeypatch):
    """Run the actual model-settings HTTP authority against synthetic provider responses."""
    integration = ROOT / '01-product-half-finished/backend/services/personal-aios-integration'
    events, service_token = tmp_path / 'provider-events.jsonl', tmp_path / 'service-token'
    service_token.write_text('synthetic-service-token-for-vision')
    script = '''
import {createServer} from 'node:http';
import {appendFileSync} from 'node:fs';
import dns from 'node:dns/promises';
import {ModelSettingsAuthority} from './src/model-settings.ts';
import {loadModelSettingsImport} from './src/model-settings-import.ts';
import {modelDestinationTransport} from './src/model-settings-destination.ts';
import {handleModelSettingsHttp} from './src/model-settings-http.ts';
const authority=ModelSettingsAuthority.open(process.env.PAIOS_FIXTURE_HOME,{environment_id:'fixture',master_key:Buffer.alloc(32,7)});
const snapshot=loadModelSettingsImport(new URL('./../../../../deploy/cloud/model-settings-import.example.json',import.meta.url));
const revision10=process.env.PAIOS_FIXTURE_REV10==='1',primaryProvider=revision10?'opencode-go-paios':'named-vision',
  primaryModel=revision10?'glm-5.3-flash':'primary-model';
snapshot.providers.push({id:primaryProvider,display_name:'primary',wire_protocol:'chat_completions',base_url:'https://vision-primary.invalid/v1',credential_ref:'opencode'},
  {id:'named-fallback-vision',display_name:'fallback',wire_protocol:'chat_completions',base_url:'https://vision-fallback.invalid/v1',credential_ref:'dashscope'});
for(const profile of ['owner','workshop'])Object.assign(snapshot.roles.find(role=>role.profile===profile&&role.id==='auxiliary.vision'),{
  provider_ref:primaryProvider,model_id:primaryModel,parameters:revision10?{max_output_tokens:8192}:{max_output_tokens:512,reasoning_effort:'high',thinking:{enabled:true}},
  ordered_fallbacks:revision10?[]:[{provider_ref:'named-fallback-vision',model_id:'fallback-model',parameters:{max_output_tokens:256,reasoning_effort:'low',thinking:{enabled:false}}}]});
authority.bootstrap(snapshot,{deepseek:'fake-deepseek',opencode:'fake-opencode',siliconflow:'fake-siliconflow',dashscope:'fake-dashscope'});
dns.lookup=async()=>[{address:'93.184.216.34',family:4}];
modelDestinationTransport.request=async(_url,options)=>{
  const body=JSON.parse(options.body),key=body.model===primaryModel?'fake-opencode':'fake-dashscope';
  appendFileSync(process.env.PAIOS_FIXTURE_EVENTS,JSON.stringify({model:body.model,messages:body.messages,response_format:body.response_format,
    max_tokens:body.max_tokens,reasoning_effort:body.reasoning_effort,thinking:body.thinking?.type,credential_ok:options.headers.Authorization==='Bearer '+key})+'\\n');
  const status=Number(process.env.PAIOS_FIXTURE_STATUS||500);
  if((body.model===primaryModel||process.env.PAIOS_FIXTURE_ALL_FAIL==='1')&&status!==200)return Response.json({error:{message:'synthetic failure'}},{status});
  const response={id:'fixture',object:'chat.completion',created:1,model:body.model,
    choices:[{index:0,message:{role:'assistant',content:body.response_format?'{"caption":"desk"}':'ok'},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:1}};
  if(body.stream)return new Response('data: '+JSON.stringify({...response,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]})+'\\n\\ndata: [DONE]\\n\\n');
  return Response.json(response);
};
const runtime={modelSettingsAuthority:authority,recordModelWireAttempt:async fact=>{
  if(fact.phase==='started')appendFileSync(process.env.PAIOS_FIXTURE_EVENTS+'.started',JSON.stringify({reasoning_effort:fact.reasoning_effort,thinking:fact.thinking})+'\\n');
}};
const server=createServer((req,res)=>void handleModelSettingsHttp(req,res,runtime,'synthetic-service-token-for-vision',1024*1024));
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
'''
    env = {**os.environ, 'PAIOS_FIXTURE_HOME': str(tmp_path / 'authority'), 'PAIOS_FIXTURE_EVENTS': str(events)}
    process = subprocess.Popen(['node', '--input-type=module', '-e', script], cwd=integration,
                               env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        assert select.select([process.stdout], [], [], 60)[0], 'synthetic authority did not start'
        port = int(process.stdout.readline())
        monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(service_token))
        monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', f'http://127.0.0.1:{port}')
        yield events
    finally:
        process.terminate()
        process.wait(timeout=60)


@pytest.mark.parametrize('task,fallback,streaming,capture', [
    (task, fallback, streaming, False)
    for task in ('vision', 'compression')
    for fallback, streaming in ((False, False), (402, False), (False, True))
] + [('vision', 402, True, False), ('vision', 500, False, False), ('vision', 599, False, False),
     ('vision', False, True, True)])
def test_native_named_auxiliary_route_and_fallback_keep_declared_identity(tmp_path, monkeypatch, request, task, fallback, streaming, capture):
    import yaml
    from agent import auxiliary_client
    from agent.model_usage import journal_context
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from hermes_cli.env_loader import install_profile_secret_source_values
    primary, alternate = 'named-' + task, 'named-fallback-' + task
    endpoint = f'https://{task}-{int(fallback)}-shared-native-fixture.invalid/v1'
    fallback_endpoint = f'https://{task}-{int(fallback)}-fallback-native-fixture.invalid/v1'
    route = {'provider': primary, 'model': 'primary-model', 'base_url': endpoint,
        'key_env': 'PRIMARY_FIXTURE_KEY', 'api_mode': 'chat_completions', 'role_id': 'auxiliary.' + task,
        'extra_body': {}, 'fallback_chain': [{'provider': alternate, 'model': 'fallback-model',
            'base_url': fallback_endpoint, 'key_env': 'FALLBACK_FIXTURE_KEY', 'api_mode': 'chat_completions'}]}
    if task == 'vision':
        route['fallback_chain'] = []
    providers = {primary: {'api': endpoint, 'transport': 'chat_completions', 'key_env': 'PRIMARY_FIXTURE_KEY'},
        alternate: {'api': fallback_endpoint, 'transport': 'chat_completions', 'key_env': 'FALLBACK_FIXTURE_KEY'},
        'same-host-decoy': {'api': endpoint, 'transport': 'chat_completions', 'key_env': 'PRIMARY_FIXTURE_KEY'}}
    config = {'model_settings': {'revision': 4}, 'model': {'provider': primary, 'default': 'primary-model'},
        'providers': providers, 'secrets': {'environment': 'profile'}, 'auxiliary': {task: route, 'transient_retries': 2 if fallback == 500 else 0}}
    (tmp_path / 'config.yaml').write_text(yaml.safe_dump(config))
    install_profile_secret_source_values(tmp_path, {'PRIMARY_FIXTURE_KEY': 'private-primary',
        'FALLBACK_FIXTURE_KEY': 'private-fallback'})
    projection = {'environment_id': 'fixture', 'profile': 'owner', 'revision': 4, 'group': 'brain',
        'config': {'providers': providers}}
    if task == 'vision':
        monkeypatch.setenv('PAIOS_FIXTURE_STATUS', str(500 if fallback == 599 else fallback or 200))
        if fallback == 599:
            monkeypatch.setenv('PAIOS_FIXTURE_ALL_FAIL', '1')
        events = request.getfixturevalue('platform_vision_gateway')
        projection.update(profile='workshop' if fallback == 500 else 'owner', revision=1,
                          group='build' if fallback == 500 else 'brain')
        projection['config']['auxiliary'] = {'vision': {'platform_vision': True}}
        from agent import process_bootstrap
        original = (auxiliary_client.call_llm, auxiliary_client.async_call_llm, process_bootstrap._model_usage_observer)
        usage.install()
    projection_path = tmp_path / 'projection.json'
    projection_path.write_text(json.dumps(projection))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(projection_path))
    monkeypatch.setattr(usage, '_projection', lambda: projection)
    if capture:
        origin = {'kind': 'capture', 'raw_ref': 'l5:frame', 'archive_revision': 'revision',
                  'principal_id': 'owner', 'device_id': 'camera'}
        monkeypatch.setattr(usage, '_context', lambda: {'run_id': '', 'session_id': origin['raw_ref'],
            'request_id': 'capture', 'role': 'auxiliary.vision', 'source_context': origin})
    facts, wire, image_messages = [], [], []
    monkeypatch.setattr(usage, 'publish', facts.append)
    def send(request):
        body = json.loads(request.content)
        wire.append((body['model'], request.headers['Authorization']))
        if fallback == 500:
            image_messages.append(body['messages'])
        if fallback and body['model'] == 'primary-model':
            return httpx.Response(fallback, json={'error': {'message': 'fixture provider failure'}})
        if streaming:
            data = b'data: ' + json.dumps({'id': 'fixture', 'choices': [{'index': 0,
                'delta': {'role': 'assistant', 'content': 'ok'}, 'finish_reason': 'stop'}],
                'usage': {'prompt_tokens': 5, 'completion_tokens': 1}}).encode() + b'\n\ndata: [DONE]\n\n'
            return httpx.Response(200, stream=httpx.ByteStream(zlib.compress(data, wbits=31)),
                headers={'content-type': 'text/event-stream', 'content-encoding': 'gzip'})
        return httpx.Response(200, json={'id': 'fixture', 'object': 'chat.completion', 'created': 1,
            'model': body['model'], 'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'ok'},
            'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 5, 'completion_tokens': 1}})
    clients = []
    def create(api_key, base_url, **kwargs):
        client = OpenAI(api_key=api_key, base_url=base_url, max_retries=0,
            http_client=usage.instrument(httpx.Client(transport=httpx.MockTransport(send))))
        clients.append(client)
        return client
    monkeypatch.setattr(auxiliary_client, '_create_openai_client', create)
    if fallback == 500 and task == 'vision':
        def create_async(sync_client, model, is_vision=False):
            client = AsyncOpenAI(api_key=sync_client.api_key, base_url=str(sync_client.base_url), max_retries=0,
                http_client=usage.instrument(httpx.AsyncClient(transport=httpx.MockTransport(send))))
            return client, model
        monkeypatch.setattr(auxiliary_client, '_to_async_client', create_async)
    token = set_hermes_home_override(tmp_path)
    journal = journal_context.set(facts.append if task == 'vision' else lambda fact: None)
    route_info = {}
    try:
        content = ([{'type': 'text', 'text': 'Describe the image.'},
                    {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,aW1hZ2U='}}]
                   if fallback == 500 else 'fixture')
        call = dict(task=task, messages=[{'role': 'user', 'content': content}], route_info=route_info)
        if fallback == 599:
            with pytest.raises(APIStatusError) as failure:
                auxiliary_client.call_llm(**call)
            assert failure.value.status_code == 424
            actual = [json.loads(line) for line in events.read_text().splitlines()]
            assert [item['model'] for item in actual] == ['primary-model', 'fallback-model']
            assert [fact['status'] for fact in facts] == ['failed', 'failed']
            return
        response = (asyncio.run(auxiliary_client.async_call_llm(**call)) if fallback == 500 and task == 'vision'
                    else auxiliary_client.call_llm(**call, stream=streaming))
        if streaming:
            assert ''.join(chunk.choices[0].delta.content or '' for chunk in response if chunk.choices) == 'ok'
            response.close()
        else:
            assert response.choices[0].message.content == 'ok'
        if task == 'vision':
            assert facts[0]['provider_id'] == primary
            assert facts[-1]['provider_id'] == (alternate if fallback else primary)
            assert (facts[-1]['reasoning_effort'], facts[-1]['thinking']) == (('low', 'disabled') if fallback else ('high', 'enabled'))
            if not fallback:
                assert len(facts) == 1 and facts[0]['provider_id'] == primary
            else:
                assert all(fact['provider_id'] == primary and fact['status'] == 'failed' for fact in facts[:-1])
        else:
            assert [fact['provider_id'] for fact in facts] == ([primary, alternate] if fallback else [primary])
        assert all(fact['role'] == 'auxiliary.' + task for fact in facts)
        assert facts[-1]['status'] == 'completed' and facts[-1]['input_tokens'] == 5
        if streaming:
            assert isinstance(facts[-1]['first_chunk_ms'], int) and facts[-1]['first_chunk_ms'] >= 0
        assert route_info['provider'] == (alternate if fallback else primary), 'compression pins retain declared provider identity'
        if task == 'vision':
            actual = [json.loads(line) for line in events.read_text().splitlines()]
            assert [item['model'] for item in actual] == (['primary-model', 'fallback-model'] if fallback else ['primary-model'])
            assert (actual[-1]['max_tokens'], actual[-1]['reasoning_effort'], actual[-1]['thinking']) == (
                facts[-1]['max_tokens'], facts[-1]['reasoning_effort'], facts[-1]['thinking'])
            if capture:
                started = json.loads(Path(str(events) + '.started').read_text())
                assert (started['reasoning_effort'], started['thinking']) == (facts[-1]['reasoning_effort'], facts[-1]['thinking'])
            assert all(item['credential_ok'] for item in actual)
            assert all(item['messages'] == call['messages'] for item in actual)
        else:
            assert wire == ([('primary-model', 'Bearer private-primary'), ('fallback-model', 'Bearer private-fallback')]
                            if fallback else [('primary-model', 'Bearer private-primary')])
    finally:
        if task == 'vision':
            auxiliary_client.call_llm, auxiliary_client.async_call_llm, process_bootstrap._model_usage_observer = original
        journal_context.reset(journal)
        auxiliary_client.shutdown_cached_clients()
        reset_hermes_home_override(token)
        for client in clients: client.close()


def test_revision_10_vision_preserves_provider_parameters_through_platform(tmp_path, monkeypatch, request):
    import copy
    import yaml
    from agent import auxiliary_client, process_bootstrap
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from integrations.hermes.personal_aios import model_transport

    monkeypatch.setenv('PAIOS_FIXTURE_STATUS', '200')
    monkeypatch.setenv('PAIOS_FIXTURE_REV10', '1')
    events = request.getfixturevalue('platform_vision_gateway')
    endpoint = 'https://vision-primary.invalid/v1'
    providers = {'opencode-go-paios': {'api': endpoint, 'transport': 'chat_completions',
        'extra_body': {'thinking': {'type': 'enabled'}, 'max_tokens': 8192}}}
    config = {'model': {'default': 'deepseek-flash', 'provider': 'opencode-go-paios',
        'base_url': endpoint, 'context_length': 128000,
        'request_overrides': {'max_tokens': 8192, 'extra_body': {'thinking': {'type': 'enabled'}}}},
        'providers': providers, 'fallback_providers': [], 'auxiliary': {'vision': {
            'provider': 'opencode-go-paios', 'model': 'glm-5.3-flash', 'base_url': endpoint,
            'api_mode': 'chat_completions', 'role_id': 'auxiliary.vision', 'platform_vision': True,
            'extra_body': {}, 'fallback_chain': []}}}
    projection = {'environment_id': 'fixture', 'profile': 'owner', 'revision': 1, 'group': 'brain',
        'configured': True, 'config': config, 'credentials': []}
    projection_path = tmp_path / 'projection.json'
    projection_path.write_text(json.dumps(projection))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(projection_path))
    monkeypatch.setattr(usage, '_projection', lambda: projection)
    monkeypatch.setattr(usage, '_context', lambda: {'run_id': '', 'session_id': 'fixture-session',
        'request_id': 'fixture-request', 'role': 'auxiliary.vision'})
    facts, clients = [], []
    monkeypatch.setattr(usage, 'publish', facts.append)
    def client(api_key, base_url, **kwargs):
        result = OpenAI(api_key='fixture', base_url=base_url, max_retries=0,
            http_client=usage.instrument(httpx.Client(transport=httpx.MockTransport(lambda _: pytest.fail('unexpected provider call')))))
        clients.append(result)
        return result
    monkeypatch.setattr(auxiliary_client, '_create_openai_client', client)
    original = (auxiliary_client.call_llm, auxiliary_client.async_call_llm, process_bootstrap._model_usage_observer)
    usage.install()
    try:
        projected = model_transport.projected_config({}, projection_path)
        baseline = copy.deepcopy(projected)
        baseline['providers'] = providers
        for index, value in enumerate((baseline, projected)):
            home = tmp_path / ('vision-' + str(index)); home.mkdir()
            (home / 'config.yaml').write_text(yaml.safe_dump(value))
            token = set_hermes_home_override(home)
            try:
                auxiliary_client.call_llm(task='vision', api_key='fixture', max_tokens=128,
                    messages=[{'role': 'user', 'content': [
                        {'type': 'text', 'text': 'Describe this picture'},
                        {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,aW1hZ2U='}}]}])
            finally:
                auxiliary_client.shutdown_cached_clients()
                reset_hermes_home_override(token)
    finally:
        auxiliary_client.call_llm, auxiliary_client.async_call_llm, process_bootstrap._model_usage_observer = original
        for value in clients: value.close()
    actual = [json.loads(line) for line in events.read_text().splitlines()]
    parameters = [{key: body[key] for key in ('thinking', 'max_tokens', 'reasoning_effort') if key in body} for body in actual]
    assert parameters == [{'max_tokens': 8192}] * 2
    for call in actual:
        assert call['messages'][0]['content'] == [
            {'type': 'text', 'text': 'Describe this picture'},
            {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,aW1hZ2U='}}]
    assert [fact['max_tokens'] for fact in facts] == [8192, 8192]


@pytest.mark.asyncio
async def test_structured_workshop_vision_uses_platform_fallback_without_losing_json_mode(tmp_path, monkeypatch, platform_vision_gateway):
    from agent import auxiliary_client
    from agent.model_usage import journal_context
    source = ROOT / 'integrations/hermes/personal_aios/run_api.py'
    spec = importlib.util.spec_from_file_location('structured_vision_gateway', source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    projection = {'environment_id':'fixture','profile':'workshop','revision':1,'group':'build',
        'config':{'providers':{'named-vision':{'api':'https://vision-primary.invalid/v1'}},
                  'auxiliary':{'vision':{'platform_vision':True}}}}
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', str(tmp_path / 'projection'))
    monkeypatch.setattr(usage, '_projection', lambda: projection)
    monkeypatch.setattr(usage, '_context', lambda: {'role':'auxiliary.vision','run_id':'run',
        'session_id':'session','request_id':'request','_provider':'named-vision'})
    facts = []
    monkeypatch.setattr(usage, 'publish', facts.append)
    journal = journal_context.set(facts.append)
    transport = httpx.MockTransport(lambda request: pytest.fail('vision bypassed the platform'))
    client = AsyncOpenAI(api_key='synthetic', base_url='https://vision-primary.invalid/v1', max_retries=0,
                         http_client=usage.instrument(httpx.AsyncClient(transport=transport)))
    monkeypatch.setattr(auxiliary_client, 'resolve_vision_provider_client', lambda **kwargs: ('primary', client, 'primary-model'))
    monkeypatch.setattr(auxiliary_client, '_acquire_async_aux_semaphore', lambda task: None)
    try:
        schema = {'type':'object','required':['caption'],'properties':{'caption':{'type':'string'}}}
        response = await module.analyze_structured_frame('data:image/png;base64,aW1hZ2U=', 'Describe', schema)
        assert json.loads(response.body) == {'caption':'desk'}
        calls = [json.loads(line) for line in platform_vision_gateway.read_text().splitlines()]
        assert [call['model'] for call in calls] == ['primary-model','fallback-model']
        assert all(call['response_format'] == {'type':'json_object'} for call in calls)
        assert calls[0]['messages'] == calls[1]['messages']
        assert [fact['provider_id'] for fact in facts] == ['named-vision','named-fallback-vision']
    finally:
        journal_context.reset(journal)
        await client.close()


def test_native_named_auxiliary_identity_is_bound_before_dispatch_for_preflight(tmp_path, monkeypatch):
    from agent import auxiliary_client
    monkeypatch.setattr(auxiliary_client, '_get_auxiliary_task_config', lambda task: {
        'provider': 'named-compression', 'role_id': 'auxiliary.compression'})
    with auxiliary_client._relay_aux_call_scope((), {'task': 'compression'}):
        assert usage._context()['_provider'] == 'named-compression'


@pytest.mark.asyncio
async def test_async_nonstreaming_and_vision_offload_publish_and_journal_from_event_loop(tmp_path, monkeypatch):
    import base64
    from contextlib import nullcontext
    from types import SimpleNamespace
    from agent.model_usage import journal_context
    from gateway.platforms.api_server_runs import _model_usage_journal
    import model_vision

    token = tmp_path / 'service.key'
    token.write_text('fixture-token')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_TOKEN_FILE', str(token))
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_SERVICE_URL', 'http://127.0.0.1:1')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_JOURNAL_URL', 'http://127.0.0.1:2')
    monkeypatch.setenv('PAIOS_MODEL_SETTINGS_PROJECTION', 'enabled')

    admission_spec = importlib.util.spec_from_file_location(
        'model_task_admission_timeout', ROOT / 'integrations/hermes/personal_aios/model_task_admission.py')
    admission = importlib.util.module_from_spec(admission_spec)
    admission_spec.loader.exec_module(admission)
    journal_timeouts = []
    monkeypatch.setattr(admission, 'urlopen', lambda req, timeout=None: (
        journal_timeouts.append((req.full_url, timeout)), nullcontext(SimpleNamespace(read=lambda n: b'{}')))[1])
    admission.journal_remote({'attempt_id': 'remote-1'})
    assert journal_timeouts == [('http://127.0.0.1:2/api/model-settings/usage', 15.0)]

    projection = {
        'environment_id': 'staging', 'profile': 'owner', 'revision': 1, 'group': 'brain',
        'config': {
            'providers': {'fake-primary': {'api': 'https://primary.invalid/v1'}},
            'auxiliary': {'vision': {'platform_vision': True}},
        },
    }
    monkeypatch.setattr(usage, '_projection', lambda: projection)
    monkeypatch.setattr(usage, '_context', lambda: {
        'run_id': 'run-1', 'session_id': 'sess-1', 'request_id': 'req-1', 'role': 'brain'})

    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    publish_threads, events = [], []
    real_spec = importlib.util.spec_from_file_location(
        'real_usage_offload', ROOT / 'integrations/hermes/personal_aios/model_usage.py')
    real_usage = importlib.util.module_from_spec(real_spec)
    real_spec.loader.exec_module(real_usage)
    monkeypatch.setattr(real_usage, '_projection', lambda: projection)
    monkeypatch.setattr(real_usage, '_context', lambda: {
        'run_id': 'run-1', 'session_id': 'sess-1', 'request_id': 'req-1', 'role': 'brain'})

    def record_urlopen(req, timeout=None):
        assert timeout == 15.0
        publish_threads.append(threading.get_ident())
        return nullcontext(SimpleNamespace(read=lambda n: b'{}'))

    monkeypatch.setattr(real_usage, 'urlopen', record_urlopen)
    run_obj = SimpleNamespace(run_id='run-1', put_event=events.append)
    journal_token = journal_context.set(_model_usage_journal(SimpleNamespace(), run_obj, loop))
    try:
        async with real_usage.instrument(httpx.AsyncClient(transport=httpx.MockTransport(
                lambda req: httpx.Response(200, json={'usage': {'prompt_tokens': 3, 'completion_tokens': 1}})))) as client:
            resp = await client.post('https://primary.invalid/v1/chat/completions', json={'model': 'm'})
            assert resp.status_code == 200

        monkeypatch.setattr(real_usage, '_context', lambda: {
            'run_id': 'run-1', 'session_id': 'sess-1', 'request_id': 'req-2', 'role': 'auxiliary.vision'})
        meta = base64.urlsafe_b64encode(json.dumps({
            'failed': [{'attempt_id': 'failed-v1', 'status': 'failed'}],
            'selected': {'attempt_id': 'sel-v1', 'provider_id': 'fake-primary', 'model_id': 'v-model',
                         'cost': {'kind': 'unknown', 'amount': None, 'currency': 'CNY'}},
        }).encode()).decode().rstrip('=')

        real_async_client = httpx.AsyncClient
        def vision_gateway_reply(req):
            body = json.loads(req.content)
            if body['input'].get('stream'):
                payload = b'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
                return httpx.Response(200, stream=httpx.ByteStream(payload),
                                      headers={'content-type': 'text/event-stream', 'x-paios-vision-attempts': meta})
            return httpx.Response(200, json={'usage': {'prompt_tokens': 4, 'completion_tokens': 2}},
                                  headers={'x-paios-vision-attempts': meta})

        monkeypatch.setattr(sys.modules['personal_aios.model_vision'] if 'personal_aios.model_vision' in sys.modules else model_vision,
                            'usage', real_usage)
        base_client = real_async_client(transport=httpx.MockTransport(lambda req: pytest.fail('must route via vision gateway')))
        try:
            model_vision.instrument(base_client, projection)
            monkeypatch.setattr(model_vision.httpx, 'AsyncClient',
                                lambda **kw: real_async_client(transport=httpx.MockTransport(vision_gateway_reply)))
            r_nonstream = await base_client.post('https://primary.invalid/v1/chat/completions', json={'model': 'v'})
            assert r_nonstream.status_code == 200
            async with base_client.stream('POST', 'https://primary.invalid/v1/chat/completions', json={'model': 'v', 'stream': True}) as r_stream:
                chunks = [chunk async for chunk in r_stream.aiter_bytes()]
                assert b'[DONE]' in b''.join(chunks)
        finally:
            await real_async_client.aclose(base_client)
    finally:
        journal_context.reset(journal_token)

    assert len(publish_threads) == 3 and all(tid != loop_thread for tid in publish_threads)
    journaled = [json.loads(ev['text']) for ev in events]
    assert any(item['attempt_id'] == 'failed-v1' for item in journaled)
    streamed = [item for item in journaled if item['attempt_id'] == 'sel-v1' and 'first_chunk_ms' in item]
    assert len(streamed) == 1 and isinstance(streamed[0]['first_chunk_ms'], int)
