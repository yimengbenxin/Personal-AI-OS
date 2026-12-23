# AI_NATIVE_SPEC
# role: core
# responsibility: Resolve task model settings, local OCR artifacts and scoped inference transports.
# invariants: OCR reuse depends on artifact paths and bearer injection is restricted to the configured origin.
# forbidden: Do not persist transient credentials in model profiles.
# entry_usage: Use prepare_ocr(settings) before device acquisition and await resolve(tier) for task settings.
"""Resolve one executor task from the platform's model settings authority."""
import os
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path

import httpx

ROLES = ("fast_agent", "app_opener", "structured_output", "manager", "executor")
OCR_PARTS = ("det", "cls", "rec")
_task_ocr = ContextVar("phone_task_ocr", default=None)


@lru_cache(maxsize=1)
def _installed_ocr(paths):
    import rapidocr
    return rapidocr.RapidOCR(params={part.capitalize() + ".model_path": path
                                   for part, path in zip(OCR_PARTS, paths)})


def prepare_ocr(settings):
    """Validate installed artifacts before acquiring a device; reuse only identical artifact paths."""
    import rapidocr
    root = (Path(rapidocr.__file__).parent / "models").resolve()
    try:
        paths = []
        for part in OCR_PARTS:
            route = settings["ocr"][part]
            name = route["model_id"]
            if (route.get("disabled") or route["provider"]["wire_protocol"] != "local_onnx"
                    or not isinstance(name, str) or Path(name).name != name or "\\" in name or not name.endswith(".onnx")):
                raise ValueError("unsupported OCR selection")
            path = (root / name).resolve()
            if path.parent != root or not path.is_file():
                raise ValueError("OCR artifact is not installed")
            paths.append(str(path))
        return _installed_ocr(tuple(paths))
    except (KeyError, TypeError, ValueError, OSError) as exc:
        raise RuntimeError("PHONE_OCR_SETTINGS_UNAVAILABLE: " + type(exc).__name__) from None


@contextmanager
def ocr_scope(engine):
    token = _task_ocr.set(engine)
    try:
        yield
    finally:
        _task_ocr.reset(token)


def ocr_engine():
    current = _task_ocr.get()
    if current is None:
        raise RuntimeError("PHONE_OCR_SETTINGS_REQUIRED")
    return current


async def _service(path, payload):
    try:
        url = os.environ["PAIOS_MODEL_SETTINGS_SERVICE_URL"].rstrip("/")
        token = Path(os.environ["PAIOS_MODEL_SETTINGS_TOKEN_FILE"]).read_text().strip()
        if not token:
            raise ValueError("empty service token")
        async with httpx.AsyncClient(timeout=15, trust_env=False) as client:
            response = await client.post(url + "/internal/model-settings/" + path,
                                         headers={"Authorization": "Bearer " + token}, json=payload)
            response.raise_for_status()
            return response.json()
    except (KeyError, OSError, ValueError, TypeError, httpx.HTTPError) as exc:
        status = f" HTTP {exc.response.status_code}" if isinstance(exc, httpx.HTTPStatusError) else ""
        raise RuntimeError(f"PHONE_MODEL_SETTINGS_UNAVAILABLE: {type(exc).__name__}{status}; task did not start") from None


async def resolve(tier):
    settings = await _service("executor", {"tier": tier})
    try:
        if settings["profile"] != "executor" or not settings["environment_id"] or not settings["revision"]:
            raise ValueError("invalid executor snapshot")
        for role in ROLES:
            route = settings["roles"][role]
            provider = route["provider"]
            if (provider["wire_protocol"] != "chat_completions" or not provider["id"]
                    or not provider["base_url"] or not route["model_id"] or "api_key" in route
                    or not route["credential_handle"] or not route["credential_version"]
                    or not isinstance(route["parameters"], dict)):
                raise ValueError("invalid executor route")
        return settings
    except (KeyError, ValueError, TypeError) as exc:
        raise RuntimeError(f"PHONE_MODEL_SETTINGS_UNAVAILABLE: {type(exc).__name__}; task did not start") from None


class _InferenceTransport(httpx.BaseTransport, httpx.AsyncBaseTransport):
    """One task's transient credential; only wire requests receive its bearer."""
    def __init__(self, credential, base_url, proxy):
        self._credential, self._origin = credential, httpx.URL(base_url)
        self._sync = httpx.HTTPTransport(local_address="0.0.0.0", proxy=proxy)
        self._async = httpx.AsyncHTTPTransport(local_address="0.0.0.0", proxy=proxy)

    def _authorize(self, request):
        if (request.url.scheme, request.url.host, request.url.port) != (self._origin.scheme, self._origin.host, self._origin.port):
            raise RuntimeError("PHONE_MODEL_TRANSPORT_ORIGIN_MISMATCH")
        request.headers["Authorization"] = "Bearer " + self._credential[0]

    def handle_request(self, request):
        self._authorize(request)
        try:
            response = self._sync.handle_request(request)
            if not response.is_success:
                response.close()
                return httpx.Response(response.status_code, request=request, text=f"model HTTP {response.status_code}")
            return response
        finally:
            request.headers.pop("Authorization", None)

    async def handle_async_request(self, request):
        self._authorize(request)
        try:
            response = await self._async.handle_async_request(request)
            if not response.is_success:
                await response.aclose()
                return httpx.Response(response.status_code, request=request, text=f"model HTTP {response.status_code}")
            return response
        finally:
            request.headers.pop("Authorization", None)

    def close(self):
        self._sync.close()

    async def aclose(self):
        await self._async.aclose()


@asynccontextmanager
async def transports(settings, create, cleanup):
    credentials, pairs, refused = {}, {}, []
    stack = AsyncExitStack()
    try:
        for route in settings["roles"].values():
            handle = route["credential_handle"]
            if handle not in credentials:
                result = await _service("credential", {**{field: settings[field] for field in ("environment_id", "profile", "revision")}, "handle": handle})
                if not isinstance(result, dict) or not isinstance(result.get("key"), str) or not result["key"]:
                    raise RuntimeError("PHONE_MODEL_CREDENTIAL_UNAVAILABLE")
                credentials[handle] = [result.pop("key")]
        def clients(route):
            provider, handle = route["provider"], route["credential_handle"]
            identity = provider.get("egress_proxy"), provider["base_url"], handle
            if identity not in pairs:
                wire = _InferenceTransport(credentials[handle], provider["base_url"], identity[0])
                pairs[identity] = create(refused, wire, stack)
            return pairs[identity]
        yield clients, refused
    finally:
        try:
            await cleanup(stack.aclose())
        finally:
            for credential in credentials.values():
                credential.clear()


def profiles(settings, tier, clients, session):
    from mobilerun.config_manager.config_manager import LLMProfile
    result = {}
    for role in ROLES:
        route = settings["roles"][role]
        provider, params = route["provider"], dict(route["parameters"])
        extra_body = dict(params.pop("extra_body", {}))
        if "thinking" in params:
            thinking = params.pop("thinking")
            extra_body["thinking"] = {"type": "enabled" if thinking["enabled"] else "disabled"}
            if "budget" in thinking:
                extra_body["thinking"]["budget_tokens"] = thinking["budget"]
        profile_params = {"temperature": params.pop("temperature")} if "temperature" in params else {}
        if "max_output_tokens" in params:
            params["max_tokens"] = params.pop("max_output_tokens")
        if "context_limit" in params:
            params["context_window"] = params.pop("context_limit")
        kwargs = dict(api_key="authority-transport", is_chat_model=True,
                      is_function_calling_model=tier == "fast", **clients(route))
        # The route's own session header (the thorough tier's) wins over one declared on a shared provider record.
        if header := params.pop("session_affinity", None) or provider.get("session_affinity"):
            kwargs["default_headers"] = {header: session}
        # Sampling options are request parameters; context_window and max_tokens are SDK fields.
        for field in ("context_window", "max_tokens"):
            if field in params:
                kwargs[field] = params.pop(field)
        kwargs["additional_kwargs"] = {**params, **({"extra_body": extra_body} if extra_body else {})}
        result[role] = LLMProfile(provider="OpenAILike", model=route["model_id"],
                                  base_url=provider["base_url"], kwargs=kwargs, **profile_params)
    return result
