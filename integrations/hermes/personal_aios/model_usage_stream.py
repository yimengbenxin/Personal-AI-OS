"""Observe decoded HTTP response streams and complete usage attempts."""
import asyncio
import time
import httpx

class _ObservedResponse(httpx.SyncByteStream, httpx.AsyncByteStream):
    def __init__(self, response, attempt, status, owner=None):
        self.attempt, self.status, self.owner = attempt, status, owner
        self.bytes, self.async_bytes = response.iter_bytes, response.aiter_bytes
        self.stream, self.exhausted = response.stream, False
        self.sse = 'text/event-stream' in response.headers.get('content-type', '')
        response.iter_bytes, response.aiter_bytes = self.iter_bytes, self.aiter_bytes
        response.stream = self

    def __iter__(self):
        yield from self.stream
        self.exhausted = True

    async def __aiter__(self):
        async for chunk in self.stream:
            yield chunk
        self.exhausted = True

    def feed(self, chunk):
        if self.sse:
            if chunk and 'first_chunk_ms' not in self.attempt.fact:
                self.attempt.fact['first_chunk_ms'] = int((time.monotonic() - self.attempt.started) * 1000)
            self.attempt.feed(chunk)
        else:
            self.attempt.pending += chunk

    def iter_bytes(self, chunk_size=None):
        try:
            for chunk in self.bytes(chunk_size):
                self.feed(chunk)
                yield chunk
        except httpx.HTTPError as error:
            self.attempt.finish('cancelled') if self.status == 'cancelled' else self.attempt.fail(error)
            raise
        self.attempt.finish(self.status)

    def close(self):
        if not self.exhausted and not self.attempt.complete and self.status != 'failed':
            self.status = 'cancelled'
        self.stream.close()
        if self.owner:
            self.owner.close()
        if not self.exhausted or self.attempt.complete or self.status == 'cancelled':
            self.attempt.finish(self.status)

    async def aiter_bytes(self, chunk_size=None):
        try:
            async for chunk in self.async_bytes(chunk_size):
                self.feed(chunk)
                yield chunk
        except httpx.HTTPError as error:
            await (asyncio.to_thread(self.attempt.finish, 'cancelled') if self.status == 'cancelled'
                   else asyncio.to_thread(self.attempt.fail, error))
            raise
        await asyncio.to_thread(self.attempt.finish, self.status)

    async def aclose(self):
        if not self.exhausted and not self.attempt.complete and self.status != 'failed':
            self.status = 'cancelled'
        await self.stream.aclose()
        if self.owner:
            await self.owner.aclose()
        if not self.exhausted or self.attempt.complete or self.status == 'cancelled':
            await asyncio.to_thread(self.attempt.finish, self.status)


def _prepare_completion(response, attempt):
    status = 'failed' if response.status_code >= 400 else 'completed'
    reason = {401: 'authentication_error', 403: 'authentication_error', 404: 'model_not_found', 429: 'rate_limit'}.get(response.status_code)
    if reason or response.status_code >= 500:
        attempt.fact['fallback_reason'] = reason or 'provider_error'
    if response.is_stream_consumed:
        (attempt.feed if 'text/event-stream' in response.headers.get('content-type', '') else attempt.parse)(response.content)
    return status

def completed(response, attempt, owner=None):
    status = _prepare_completion(response, attempt)
    if response.is_stream_consumed:
        attempt.finish(status)
    else:
        _ObservedResponse(response, attempt, status, owner)
    return response

async def acompleted(response, attempt, owner=None):
    status = _prepare_completion(response, attempt)
    if response.is_stream_consumed:
        await asyncio.to_thread(attempt.finish, status)
    else:
        _ObservedResponse(response, attempt, status, owner)
    return response
