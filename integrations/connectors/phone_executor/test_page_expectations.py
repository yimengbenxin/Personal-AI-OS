"""Read-only page conditions using upstream UIState and the existing capture fixture."""
import io
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from PIL import Image
from mobilerun.tools.ui.provider import AndroidStateProvider
from mobilerun.tools.ui.state import UIState

from payment_capture_fixture import frame as capture_frame
import page_expectations as pages
import step_trace


class PageExpectations(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.clock, self.sleeps = 0.0, []

        async def poll(seconds):
            self.sleeps.append(seconds)
            self.clock += seconds

        for replacement in (
                patch.object(pages, "time", SimpleNamespace(monotonic=lambda: self.clock)),
                patch.object(pages, "asyncio", SimpleNamespace(sleep=poll))):
            replacement.start()
            self.addCleanup(replacement.stop)

    def frame(self, *texts, package="example.app", image=b"fake-page"):
        elements = [{"index": i, "text": text} for i, text in enumerate(texts)]
        png = io.BytesIO()
        with Image.open(io.BytesIO(capture_frame((2, 2)))) as pixels:
            pixels.putpixel((0, 0), (sum(image) % 256, 0, 0))
            pixels.save(png, format="PNG")
        return (UIState(elements, "\n".join(texts), "", {"packageName": package}, 2, 2), png.getvalue())

    def provider(self, *frames):
        pending = iter(frames)
        current = frames[0]

        async def read():
            nonlocal current
            current = next(pending, current)
            return current[0]

        return SimpleNamespace(get_final_state=AsyncMock(side_effect=read),
            driver=SimpleNamespace(screenshot=AsyncMock(side_effect=lambda: current[1])))

    async def test_already_met_condition_has_no_unconditional_sleep(self):
        frame = self.frame("目标元素")
        provider = self.provider(frame)
        state, image, reason = await pages.wait_for_page(provider,
            pages.PageExpectation("example.app", present=("目标元素",), stable=False))
        self.assertIs(state, frame[0])
        self.assertEqual((image, reason), (frame[1], None))
        self.assertEqual(self.sleeps, [])
        provider.get_final_state.assert_awaited_once()

    async def test_waits_for_target_and_stable_tree_and_image(self):
        first = self.frame("加载中", image=b"loading")
        moving = self.frame("目标元素", image=b"animation")
        final = self.frame("目标元素", image=b"settled")
        trace = step_trace.StepTrace()
        token = step_trace.current.set(trace)
        self.addCleanup(step_trace.current.reset, token)
        state, image, reason = await pages.wait_for_page(self.provider(first, moving, final),
            pages.PageExpectation("example.app", present=("目标元素",)))
        self.assertIs(state, final[0])
        self.assertEqual((image, reason), (final[1], None))
        self.assertGreaterEqual(self.clock, 0.5)
        self.assertAlmostEqual(trace.snapshot()["timing"]["conditional_wait_seconds"],
                               sum(self.sleeps), places=3)

    async def test_different_foreground_returns_the_actual_page_immediately(self):
        unexpected = self.frame("目标元素", package="other.app", image=b"other-app")
        provider = self.provider(unexpected, self.frame("目标元素"))
        state, image, reason = await pages.wait_for_page(provider,
            pages.PageExpectation("example.app", present=("目标元素",)))
        self.assertIs(state, unexpected[0])
        self.assertEqual((image, reason), (unexpected[1], "unexpected_package"))
        self.assertEqual(self.sleeps, [])
        provider.get_final_state.assert_awaited_once()

    async def test_explicit_unexpected_element_stops_without_reading_past_it(self):
        first = self.frame("目标元素")
        popup = self.frame("目标元素", "请求登录", image=b"login-dialog")
        provider = self.provider(first, popup, first)
        state, image, reason = await pages.wait_for_page(provider,
            pages.PageExpectation("example.app", present=("目标元素",), reject=("请求登录",)))
        self.assertIs(state, popup[0])
        self.assertEqual((image, reason), (popup[1], "unexpected_element"))
        self.assertEqual(provider.get_final_state.await_count, 2)

    async def test_element_disappearance_is_observed_not_assumed_after_delay(self):
        loading = self.frame("列表", "加载中")
        ready = self.frame("列表", image=b"list")
        state, image, reason = await pages.wait_for_page(self.provider(loading, ready),
            pages.PageExpectation("example.app", present=("列表",), gone=("加载中",), stable=False))
        self.assertIs(state, ready[0])
        self.assertEqual((image, reason), (ready[1], None))
        self.assertEqual(self.sleeps, [0.1])

    async def test_timeout_preserves_the_last_real_observation(self):
        first, last = self.frame("加载中"), self.frame("离线提示", image=b"offline")
        state, image, reason = await pages.wait_for_page(self.provider(first, last),
            pages.PageExpectation("example.app", present=("订单详情",)))
        self.assertIs(state, last[0])
        self.assertEqual((image, reason), (last[1], "expectation_timeout"))
        self.assertGreaterEqual(self.clock, 8.0)

    async def test_image_change_does_not_replace_semantic_expectations(self):
        loading = self.frame("加载中", image=b"changed")
        ready = self.frame("订单详情", image=b"ready")
        state, image, reason = await pages.wait_for_page(self.provider(loading, ready),
            pages.PageExpectation("example.app", present=("订单详情",), stable=False, changed=True),
            previous_image=self.frame("上一页", image=b"previous")[1])
        self.assertIs(state, ready[0])
        self.assertEqual((image, reason), (ready[1], None))
        self.assertEqual(self.sleeps, [0.1])

    async def test_png_metadata_change_is_not_visual_change(self):
        first = capture_frame((2, 2), raw=b"first encoding")
        second = capture_frame((2, 2), raw=b"second encoding")
        page = self.frame("订单详情")[0]
        state, image, reason = await pages.wait_for_page(self.provider((page, second)),
            pages.PageExpectation("example.app", present=("订单详情",), stable=False, changed=True),
            previous_image=first)
        self.assertIs(state, page)
        self.assertEqual((image, reason), (second, "expectation_timeout"))

    async def test_known_old_page_may_transition_but_unplanned_text_stops_immediately(self):
        old, target = self.frame("列表"), self.frame("详情")
        popup = self.frame("列表", "unplanned popup")
        for middle, expected in ((target, None), (popup, "unexpected_element")):
            with self.subTest(reason=expected):
                provider = self.provider(old, middle, target)
                state, image, reason = await pages.wait_for_page(provider,
                    pages.PageExpectation("example.app", exact=("详情",), stable=False),
                    previous_state=old[0], previous_image=old[1])
                self.assertIs(state, middle[0])
                self.assertEqual((image, reason), (middle[1], expected))
                self.assertEqual(provider.get_final_state.await_count, 2)

    async def test_image_only_observation_is_returned_without_inventing_a_page_match(self):
        page, image = self.frame()
        page.phone_state = {"observationMode": "screenshot_only", "accessibilityTree": False}
        provider = self.provider((page, image))
        state, captured, reason = await pages.wait_for_page(provider,
            pages.PageExpectation("example.app", exact=("目标",), stable=False))
        self.assertIs(state, page)
        self.assertEqual((captured, reason), (image, "page_unverifiable"))
        provider.get_final_state.assert_awaited_once()
        self.assertEqual(self.sleeps, [])

    async def test_android_read_failure_never_recovers_or_writes_to_the_device(self):
        device = SimpleNamespace(shell=AsyncMock())
        driver = SimpleNamespace(get_ui_tree=AsyncMock(side_effect=ConnectionError("observation unavailable")),
                                 screenshot=AsyncMock(), device=device)
        provider = AndroidStateProvider(driver, tree_filter=Mock(), tree_formatter=Mock())
        with patch.object(provider, "get_state", wraps=provider.get_state) as recovering_read, \
             patch.object(provider, "_recover_portal", wraps=provider._recover_portal) as recovery, \
             patch("mobilerun.tools.ui.provider.asyncio.sleep", new=AsyncMock()):
            with self.assertRaisesRegex(ConnectionError, "observation unavailable"):
                await pages.wait_for_page(provider, pages.PageExpectation("example.app", present=("目标",)))
        driver.get_ui_tree.assert_awaited_once()
        driver.screenshot.assert_not_awaited()
        recovering_read.assert_not_called()
        recovery.assert_not_called()
        device.shell.assert_not_awaited()
        self.assertEqual(self.sleeps, [])

    async def test_same_text_with_moved_target_returns_the_actual_page_and_stops(self):
        moved, image = self.frame("继续")
        moved.elements[0]["bounds"] = "30,40,80,100"
        provider = self.provider((moved, image), self.frame("继续"))
        state, captured, reason = await pages.wait_for_page(provider,
            pages.PageExpectation("example.app", exact=("继续",), indexed={0: "继续"},
                                  bounds={0: "10,20,60,80"}, stable=False))
        self.assertIs(state, moved)
        self.assertEqual((captured, reason), (image, "unexpected_target"))
        provider.get_final_state.assert_awaited_once()
        self.assertEqual(self.sleeps, [])


if __name__ == "__main__":
    unittest.main()
