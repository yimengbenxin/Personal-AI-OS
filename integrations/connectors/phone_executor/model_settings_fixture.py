"""Offline handle-only authority snapshot used by executor regression tests."""
from copy import deepcopy
from contextlib import asynccontextmanager


def snapshot(tier="fast", suffix="0"):
    route = {"provider": {"id": "fixture", "wire_protocol": "chat_completions",
                          "base_url": f"https://provider-{suffix}.invalid/v1",
                          "session_affinity": "x-provider-session"},
             "model_id": f"arbitrary-{suffix}", "credential_handle": f"handle-{suffix}",
             "credential_version": 1,
             "parameters": {"temperature": 0.2, "max_output_tokens": 512, "context_limit": 123456,
                            "top_p": 0.8, "thinking": {"enabled": tier == "thorough"}, "extra_body": {"thinking_budget": 1024}}}
    if tier == "thorough":
        # N16 keeps one provider record per endpoint; the thorough tier names its session header on the route.
        route["parameters"]["session_affinity"] = route["provider"].pop("session_affinity")
    return {"environment_id": "fixture", "profile": "executor", "revision": int(suffix) + 1,
            "ocr": {part: {"provider": {"wire_protocol": "local_onnx"}, "model_id": name}
                    for part, name in {"det": "PP-OCRv6_det_small.onnx", "cls": "ch_ppocr_mobile_v2.0_cls_mobile.onnx",
                                       "rec": "PP-OCRv6_rec_small.onnx"}.items()},
            "roles": {role: deepcopy(route) for role in ("fast_agent", "app_opener", "structured_output", "manager", "executor")}}


async def resolve(tier):
    return snapshot(tier)


@asynccontextmanager
async def no_wire_transports(_settings, _create, _cleanup):
    """Keep unrelated phone workflow tests offline when they do not exercise model transport."""
    yield lambda _route: {}, []
