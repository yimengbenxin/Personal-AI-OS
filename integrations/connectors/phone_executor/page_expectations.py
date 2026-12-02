"""Read-only page checks; action dispatch and authorization remain with the existing registry/driver."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import hashlib
import io
import time
from typing import TYPE_CHECKING

from PIL import Image
from pydantic import BaseModel, ConfigDict
import step_trace

if TYPE_CHECKING:
    from mobilerun.tools.ui.provider import AndroidStateProvider
    from mobilerun.tools.ui.state import UIState


@dataclass(frozen=True)
class PageExpectation:
    """Observed package and exact element text, never a model-declared effect class."""
    package: str
    present: tuple[str, ...] = ()
    gone: tuple[str, ...] = ()
    reject: tuple[str, ...] = ()
    stable: bool = True
    changed: bool = False
    exact: tuple[str, ...] | None = None
    indexed: dict[int, str] = field(default_factory=dict)
    # Native UIState element bounds; model/screenshot coordinates may be scaled.
    bounds: dict[int, str] = field(default_factory=dict)


class StepExpectation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    before: PageExpectation
    after: PageExpectation

    @classmethod
    def batch(cls, calls):
        if not 1 <= len(calls) <= 20 or any(call.error or call.name in {"wait", "open_app"} for call in calls):
            raise ValueError("batch requires 1–20 valid actions without wait/open_app; use page conditions or a single step")
        expectations = [cls.model_validate_json(call.parameters["expect"]) for call in calls]
        if any(not e.before.exact or not e.after.exact for e in expectations):
            raise ValueError("batch requires known before/after exact text sets; otherwise use one action")
        for call, expected in zip(calls, expectations):
            target = call.parameters.get("index")
            if target not in (None, -1) and target not in expected.before.indexed:
                raise ValueError("indexed action requires its current target text in before.indexed")
            if {"x", "y", "x1", "y1", "x2", "y2", "coordinate", "coordinate2"}.intersection(call.parameters) and (
                    not expected.before.indexed or expected.before.indexed.keys() - expected.before.bounds.keys()):
                raise ValueError("coordinate action requires target text and native bounds in before.indexed/bounds")
            call.parameters["expect"] = expected.model_dump(mode="json")
        return expectations


def _visible_text(elements):
    result = set()
    for element in elements:
        result.update(element[key] for key in ("text", "contentDescription") if element.get(key))
        result.update(_visible_text(element.get("children") or []))
    return result


def _pixels(image):
    with Image.open(io.BytesIO(image)) as capture:
        return capture.size, hashlib.sha256(capture.convert("RGBA").tobytes()).digest()


async def wait_for_page(provider: AndroidStateProvider, expected: PageExpectation, *,
                        previous_image: bytes | None = None,
                        previous_state: UIState | None = None) -> tuple[UIState, bytes, str | None]:
    """Return the last real tree/image and a stop reason, or None when all conditions hold.

    The caller supplies an AndroidStateProvider observer on the underlying device,
    not CheckoutStop's recovering read wrapper. Android's get_final_state reads
    once without Portal recovery; the generic StateProvider method does not.
    Eight seconds bounds polling, not underlying I/O. Stable means unchanged tree
    and pixels for 300 ms. Page checks do not grant input authorization.
    """
    if expected.changed and previous_image is None:
        raise ValueError("PAGE_CHANGE_REQUIRES_PREVIOUS_IMAGE")
    baseline = _pixels(previous_image) if expected.changed else None
    old_text = _visible_text(previous_state.elements) if previous_state is not None else set()
    old_package = previous_state.phone_state.get("packageName") if previous_state is not None else None
    deadline = time.monotonic() + 8.0
    previous, unchanged_since = None, None
    while True:
        state = await provider.get_final_state()
        image = await provider.driver.screenshot()
        texts = _visible_text(state.elements)
        package = state.phone_state.get("packageName")
        if not package:
            return state, image, "page_unverifiable"
        if package != expected.package and package != old_package:
            return state, image, "unexpected_package"
        if texts.intersection(expected.reject) or expected.exact is not None and texts - set(expected.exact) - old_text:
            return state, image, "unexpected_element"
        for index, text in expected.indexed.items():
            element = state.get_element(index)
            if element is None:
                return state, image, "missing_element"
            if text not in _visible_text([element]):
                return state, image, "unexpected_target"
        for index, bounds in expected.bounds.items():
            element = state.get_element(index)
            if element is None:
                return state, image, "missing_element"
            if element.get("bounds") != bounds:
                return state, image, "unexpected_target"
        now, pixels = time.monotonic(), _pixels(image)
        fingerprint = (state.elements, state.phone_state, pixels)
        if fingerprint != previous:
            previous, unchanged_since = fingerprint, now
        met = (package == expected.package and set(expected.present) <= texts
               and not texts.intersection(expected.gone)
               and (expected.exact is None or texts == set(expected.exact))
               and (not expected.changed or pixels != baseline))
        if met and (not expected.stable or now - unchanged_since >= 0.3):
            return state, image, None
        if now >= deadline:
            return state, image, "expectation_timeout"
        started = time.monotonic()
        await asyncio.sleep(min(0.1, deadline - now))
        if trace := step_trace.current.get():
            trace.wait(time.monotonic() - started)
