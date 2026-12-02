"""Observe each inference HTTP attempt, including native and SDK retries."""
import asyncio
import json
import logging
import math
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

import httpx
from agent.model_usage import usage_context, provider_context, source_context, journal_context

if __package__:
    from .model_usage_stream import completed
else:
    from model_usage_stream import completed


def _projection():
    from hermes_cli.config import load_config
    return json.loads(Path(load_config()['secrets']['personal_aios']['projection']).read_text())


def _context():
    from agent.delegation_context import is_delegated_child_context
    from agent.auxiliary_client import _RELAY_AUX_CALL_CONTEXT
    from gateway.session_context import current_api_run_conversation
    bound = current_api_run_conversation()
    role, request_id = usage_context.get()
    auxiliary = _RELAY_AUX_CALL_CONTEXT.get()
    if auxiliary:
        role, request_id = auxiliary.get("role") or "auxiliary." + auxiliary["task"], auxiliary["request_id"]
    source = source_context.get()
    return {**({'source_context': source} if source else {}), 'run_id': bound[0] if bound else source.get('run_id', '') if source else '', 'session_id': bound[1] if bound else source.get('session_id', source.get('raw_ref', '')) if source else '',
            'request_id': request_id or str(uuid4()), 'role': role or ('delegation' if is_delegated_child_context() else 'cron' if source and source['kind'] == 'run' else 'brain'),
            '_provider': auxiliary['provider_id'] if auxiliary else provider_context.get()}


def publish(attempt):
    # Usage only records: a lost fact is logged and never fails the model call it describes.
    try:
        journal = None if attempt.get('source_context') else journal_context.get()
        if journal:
            journal(attempt)
        token = Path(os.environ['PAIOS_MODEL_SETTINGS_TOKEN_FILE']).read_text().strip()
        request = Request(os.environ['PAIOS_MODEL_SETTINGS_SERVICE_URL'].rstrip('/') + '/internal/model-settings/usage',
            data=json.dumps(attempt).encode(), headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
        with urlopen(request) as response:
            response.read(65536)
    except Exception as error:
        # The service answers {"error":{"code":...}}; keep it so a refusal names the contract check that fired.
        detail = f'{error.code} {error.read(512).decode("utf-8", "replace")}' if isinstance(error, HTTPError) else type(error).__name__
        logging.getLogger(__name__).error('MODEL_USAGE_DELIVERY_FAILED attempt=%s error=%s', attempt['attempt_id'], detail)


def _usage_numbers(usage, protocol):
    # Protocol details precede compatibility aliases. A reported zero wins; an absent counter stays absent.
    if protocol == 'messages':
        fields = {'input_tokens': ('input_tokens',), 'output_tokens': ('output_tokens',),
                  'cache_read_input_tokens': ('cache_read_input_tokens',),
                  'cache_creation_input_tokens': ('cache_creation_input_tokens',),
                  'reasoning_tokens': ('reasoning_tokens',)}
    elif protocol == 'responses':
        fields = {'input_tokens': ('input_tokens',), 'output_tokens': ('output_tokens',),
                  'cached_tokens': ('input_tokens_details.cached_tokens', 'cache_read_input_tokens', 'cached_tokens'),
                  'cache_creation_input_tokens': ('input_tokens_details.cache_write_tokens',
                      'input_tokens_details.cache_creation_tokens', 'cache_creation_input_tokens', 'cache_write_tokens'),
                  'reasoning_tokens': ('output_tokens_details.reasoning_tokens', 'reasoning_tokens')}
    else:
        fields = {'prompt_tokens': ('prompt_tokens', 'input_tokens'), 'completion_tokens': ('completion_tokens', 'output_tokens'),
                  'cached_tokens': ('prompt_tokens_details.cached_tokens', 'cache_read_input_tokens', 'prompt_cache_hit_tokens', 'cached_tokens'),
                  'cache_creation_input_tokens': ('prompt_tokens_details.cache_write_tokens',
                      'prompt_tokens_details.cache_creation_input_tokens', 'cache_creation_input_tokens', 'cache_write_tokens'),
                  'reasoning_tokens': ('completion_tokens_details.reasoning_tokens', 'reasoning_tokens')}
    numbers = {}
    for key, paths in fields.items():
        for path in paths:
            value = usage
            for part in path.split('.'):
                value = value.get(part) if isinstance(value, dict) else None
            if type(value) is int and value >= 0:
                numbers[key] = value
                break
    return numbers


def _provider_numbers(usage, prefix=''):
    # The provider's own usage report, every numeric leaf by its path, so cache hit/miss and cost fields stay auditable.
    numbers = {}
    for key, value in usage.items():
        if isinstance(value, dict):
            numbers.update(_provider_numbers(value, f'{prefix}{key}.'))
        elif isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            numbers[f'{prefix}{key}'] = value
    return numbers


class _Attempt:
    def __init__(self, request, projection, actual=None):
        body = json.loads(request.content)
        context = _context()
        providers = projection['config']['providers']
        selected = context.pop('_provider', None)
        if selected not in providers:
            # Only a route without a native provider id (auxiliary auto routing) is bound by its endpoint.
            selected = next((name for name, value in providers.items()
                             if str(request.url).startswith(value['api'].rstrip('/') + '/')), None)
        if context['role'] == 'brain' and projection['group'] == 'build':
            context['role'] = 'build.workshop'
        self.fact = actual or {**context, 'attempt_id': str(uuid4()), 'environment': projection['environment_id'],
            'profile': projection['profile'], 'revision': projection['revision'], 'provider_id': selected,
            'model_id': body['model'], 'base_url': providers.get(selected, {}).get('api'), 'captured_at': datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
            'input_tokens': None, 'output_tokens': None, 'cost': {'kind': 'unknown', 'amount': None, 'currency': 'CNY'}}
        if actual is None:
            if type(body.get('max_tokens')) is int and body['max_tokens'] > 0:
                self.fact['max_tokens'] = body['max_tokens']
            if isinstance(body.get('reasoning_effort'), str):
                self.fact['reasoning_effort'] = body['reasoning_effort']
            thinking = body.get('thinking')
            if isinstance(thinking, dict) and thinking.get('type') in ('enabled', 'disabled'):
                self.fact['thinking'] = thinking['type']
        self.pending = b''
        self.protocol = request.url.path.rsplit('/', 1)[-1]
        self.usage = {}
        self.provider_usage = {}
        self.done = False
        self.complete = False
        self.request_stream = body.get('stream') is True
        if context.get('source_context') and actual is None:
            publish({**self.fact, 'phase': 'started', 'status': 'started', 'original_usage': {}})
            self.fact['phase'] = 'terminal'

    def parse(self, data):
        try:
            value = json.loads(data)
        except json.JSONDecodeError:
            return
        if not isinstance(value, dict):
            return
        if value.get('type') in ('response.completed', 'message_stop'):
            self.complete = True
        usage = value.get('usage') or value.get('response', {}).get('usage') or value.get('message', {}).get('usage')
        if usage:
            self.usage.update(_usage_numbers(usage, self.protocol))
            self.provider_usage.update(_provider_numbers(usage))

    def feed(self, chunk):
        self.pending += chunk
        while b'\n' in self.pending:
            line, self.pending = self.pending.split(b'\n', 1)
            if line.startswith(b'data:'):
                if line[5:].strip() == b'[DONE]':
                    self.complete = True
                else:
                    self.parse(line[5:].strip())

    def finish(self, status):
        if self.done:
            return
        self.done = True
        self.parse(self.pending)
        self.fact.update(status=status, input_tokens=self.usage.get('prompt_tokens', self.usage.get('input_tokens')),
            output_tokens=self.usage.get('completion_tokens', self.usage.get('output_tokens')), original_usage=self.usage,
            provider_usage=self.provider_usage)
        publish(self.fact)

    def fail(self, error):
        self.fact['fallback_reason'] = 'timeout' if isinstance(error, httpx.TimeoutException) else 'provider_error'
        self.finish('failed')


def instrument(client):
    if not os.environ.get('PAIOS_MODEL_SETTINGS_PROJECTION'):
        return client
    projection = _projection()
    send = client.send

    def sync_send(request, **kwargs):
        if request.method != 'POST' or not request.url.path.endswith(('/chat/completions', '/responses', '/messages')):
            return send(request, **kwargs)
        attempt = _Attempt(request, projection)
        buffer = attempt.request_stream and not kwargs.get('stream', False)
        if buffer:
            kwargs['stream'] = True
        attempt.started = time.monotonic()
        try:
            response = completed(send(request, **kwargs), attempt)
            if buffer:
                response.read()
            return response
        except httpx.HTTPError as error:
            attempt.fail(error)
            raise

    async def async_send(request, **kwargs):
        if request.method != 'POST' or not request.url.path.endswith(('/chat/completions', '/responses', '/messages')):
            return await send(request, **kwargs)
        attempt = await asyncio.to_thread(_Attempt, request, projection)
        buffer = attempt.request_stream and not kwargs.get('stream', False)
        if buffer:
            kwargs['stream'] = True
        attempt.started = time.monotonic()
        try:
            response = completed(await send(request, **kwargs), attempt)
            if buffer:
                await response.aread()
            return response
        except httpx.HTTPError as error:
            await asyncio.to_thread(attempt.fail, error)
            raise
    client.send = async_send if isinstance(client, httpx.AsyncClient) else sync_send
    if __package__:
        from . import model_vision
    else:
        import model_vision
    return model_vision.instrument(client, projection)


def install():
    from agent import process_bootstrap
    if __package__:
        from . import model_vision
    else:
        import model_vision
    model_vision.install()
    process_bootstrap._model_usage_observer = instrument
