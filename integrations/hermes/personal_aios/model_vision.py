"""Translate vision calls to the platform model-settings service."""
import asyncio
import base64
import contextvars
import functools
import json
import os
from pathlib import Path

import httpx

if __package__:
    from . import model_usage as usage
else:
    import model_usage as usage

_route_info = contextvars.ContextVar('platform_vision_route_info', default=None)


def install():
    from agent import auxiliary_client
    if getattr(auxiliary_client.call_llm, '_platform_vision_route', False):
        return
    call, async_call = auxiliary_client.call_llm, auxiliary_client.async_call_llm

    @functools.wraps(call)
    def wrapped(*args, **kwargs):
        token = _route_info.set(kwargs.get('route_info'))
        try:
            return call(*args, **kwargs)
        finally:
            _route_info.reset(token)

    @functools.wraps(async_call)
    async def async_wrapped(*args, **kwargs):
        token = _route_info.set(kwargs.get('route_info'))
        try:
            return await async_call(*args, **kwargs)
        finally:
            _route_info.reset(token)

    wrapped._platform_vision_route = True
    auxiliary_client.call_llm, auxiliary_client.async_call_llm = wrapped, async_wrapped


def instrument(client, projection):
    send = client.send

    def request_for(request):
        if (request.method != 'POST' or not request.url.path.endswith('/chat/completions')
                or not projection['config'].get('auxiliary', {}).get('vision', {}).get('platform_vision')):
            return None
        context = usage._context()
        if context['role'] != 'auxiliary.vision':
            return None
        context.pop('_provider', None)
        token = Path(os.environ['PAIOS_MODEL_SETTINGS_TOKEN_FILE']).read_text().strip()
        timeout = request.extensions.get('timeout', {}).get('read')
        body = {'binding': {key: projection[key] for key in ('environment_id', 'profile', 'revision', 'group')},
                'context': context, 'input': json.loads(request.content)}
        if timeout is not None:
            body['timeout_ms'] = max(1, int(timeout * 1000))
        return httpx.Request('POST', os.environ['PAIOS_MODEL_SETTINGS_SERVICE_URL'].rstrip('/') + '/internal/model-settings/vision',
            json=body, headers={'Authorization': 'Bearer ' + token}, extensions=request.extensions)

    def attempts(response):
        encoded = response.headers.get('x-paios-vision-attempts')
        if not encoded:
            return None
        metadata = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
        journal = usage.journal_context.get()
        for fact in metadata['failed']:
            if journal and not fact.get('source_context'):
                journal(fact)
        actual = metadata['selected']
        route = _route_info.get()
        if actual and route is not None:
            route.update(provider=actual['provider_id'], model=actual['model_id'])
        return metadata

    def sync_send(request, **kwargs):
        gateway = request_for(request)
        if not gateway:
            return send(request, **kwargs)
        owner = httpx.Client(trust_env=False)
        try:
            response = owner.send(gateway, stream=kwargs.get('stream', False))
            metadata = attempts(response)
            actual = metadata and metadata['selected']
            response.request = request
            if actual:
                observed = usage.completed(response, usage._Attempt(request, projection, actual), owner)
                if not response.is_stream_consumed:
                    owner = None
                return observed
            response.read()
            if metadata and response.status_code == 503:
                response.status_code = 424
            return response
        finally:
            if owner:
                owner.close()

    async def async_send(request, **kwargs):
        gateway = request_for(request)
        if not gateway:
            return await send(request, **kwargs)
        owner = httpx.AsyncClient(trust_env=False)
        try:
            response = await owner.send(gateway, stream=kwargs.get('stream', False))
            metadata = await asyncio.to_thread(attempts, response)
            actual = metadata and metadata['selected']
            response.request = request
            if actual:
                attempt = await asyncio.to_thread(usage._Attempt, request, projection, actual)
                observed = await usage.acompleted(response, attempt, owner)
                if not response.is_stream_consumed:
                    owner = None
                return observed
            await response.aread()
            if metadata and response.status_code == 503:
                response.status_code = 424
            return response
        finally:
            if owner:
                await owner.aclose()

    client.send = async_send if isinstance(client, httpx.AsyncClient) else sync_send
    return client
