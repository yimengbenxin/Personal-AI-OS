"""Opt-in Mobilerun action loop; no new tools, input driver or authorization authority."""
import asyncio
from copy import copy
import json

from llama_index.core.base.llms.types import ChatMessage, ImageBlock, TextBlock
from llama_index.core.workflow import Context, step
from mobilerun import MobileAgent
from mobilerun.agent.common.events import RecordUIStateEvent, ScreenshotEvent
from mobilerun.agent.droid.events import FastAgentExecuteEvent, FastAgentResultEvent
from mobilerun.agent.fast_agent import FastAgent
from mobilerun.agent.fast_agent.events import (FastAgentInputEvent, FastAgentResponseEvent,
    FastAgentToolCallEvent, FastAgentOutputEvent, FastAgentEndEvent)
from mobilerun.agent.fast_agent.xml_parser import ToolResult, format_tool_results
from mobilerun.agent.utils.errors import describe_error
from mobilerun.tools.ui.provider import resize_model_screenshot_with_grid, should_resize_model_screenshot
from page_expectations import StepExpectation, wait_for_page
from payment_guard import _AppLoginRequired
from phone_apps import installed_versions

class BatchFastAgent(FastAgent):
    def __init__(self, *args, record, route=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.record, self.batch_number, self.route = record, 0, route
        self.observer = copy(self.state_provider)
        self.observer.driver = self.action_ctx.driver.inner  # Observations only; actions keep CheckoutStop.
        self.shared_state.custom_variables["executor_batch_steps"] = True

    @step
    async def handle_llm_input(self, ctx: Context, ev: FastAgentInputEvent) -> FastAgentResponseEvent | FastAgentEndEvent:
        self.versions = await asyncio.to_thread(installed_versions, self.action_ctx.driver.runtime._shell)
        if self.route:
            self.system_prompt = await self._build_system_prompt()
            if suggestion := self.route.suggest(self.versions):
                self.system_prompt.blocks.append(TextBlock(text="\n" + suggestion))
        result = await super().handle_llm_input(ctx, ev)
        self.planned_page = self.action_ctx.ui
        return result

    async def _page(self, expected, **previous):
        self.observer.driver = self.action_ctx.driver.inner
        state, image, reason = await wait_for_page(self.observer, expected, **previous)
        if not reason:
            versions = await asyncio.to_thread(installed_versions, self.action_ctx.driver.runtime._shell)
            version = self.versions.get(expected.package)
            if not version or versions.get(expected.package) != version:
                reason = "app_version_changed" if version else "app_version_unverifiable"
        return state, image, reason

    def _observe(self, ctx, state, image):
        self.action_ctx.ui = state
        ctx.write_event_to_stream(RecordUIStateEvent(ui_state=state.elements))
        ctx.write_event_to_stream(ScreenshotEvent(screenshot=image))
        blocks = [TextBlock(text="Batch last actual observation (not an expected page):\n" + state.formatted_text)]
        if self.vision:
            if should_resize_model_screenshot(self.observer):
                image = resize_model_screenshot_with_grid(self.observer, image)
            blocks.append(ImageBlock(image=image))
        self.shared_state.message_history.append(ChatMessage(role="user", blocks=blocks))

    @step
    async def execute_code(self, ctx: Context, ev: FastAgentToolCallEvent) -> FastAgentOutputEvent | FastAgentEndEvent:
        calls = await ctx.store.get("pending_tool_calls", [])
        single = len(calls) <= 1 and not any("expect" in call.parameters for call in calls)
        if single and self.route is None:
            return await super().execute_code(ctx, ev)
        done, index, phase, reason, detail = 0, 1, "before", "invalid_batch", ""
        results, state, image = [], None, None
        def publish():
            summary = json.dumps(dict(batch=self.batch_number, completed=done, total=len(calls),
                stopped_at=index if reason != "completed" else None, phase=phase, reason=reason, detail=detail), ensure_ascii=False)
            self.record({"key": f"动作批次 {self.batch_number}", "text": summary, "provenance": "observed"})
            return summary
        try:
            if self.route:
                self.route.validate(calls)
            expectations = None if single else StepExpectation.batch(calls)
        except (KeyError, ValueError) as exc:
            await ctx.store.set("pending_tool_calls", [])
            self.batch_number += 1
            detail = str(exc)
            event = FastAgentOutputEvent(output=format_tool_results([
                ToolResult(name=calls[0].name, output=publish() + "\nNo action executed.", is_error=True)]))
            ctx.write_event_to_stream(event)
            return event
        if single:
            return await super().execute_code(ctx, ev)
        await ctx.store.set("pending_tool_calls", [])  # No suffix is retained for another event/run.
        self.batch_number += 1
        try:
            for index, (call, expected) in enumerate(zip(calls, expectations), 1):
                phase, reason = "before", "in_progress"
                publish()
                if self.shared_state.pending_user_messages:
                    reason = "new_message"
                    break
                state, image = None, None
                state, image, reason = await self._page(expected.before)
                self.action_ctx.ui = state
                if reason:
                    break
                if index == 1 and state.elements != self.planned_page.elements:
                    reason = "planning_page_changed"
                    break
                if self.shared_state.pending_user_messages:
                    reason = "new_message"
                    break
                phase, reason = "input", "in_progress"
                publish()  # Durable intent; a crash here means unknown, never an instruction to retry.
                self.tool_call_counter += 1
                result = await self.registry.execute(call.name,
                    {key: value for key, value in call.parameters.items() if key != "expect"},
                    self.action_ctx, workflow_ctx=ctx)
                results.append(ToolResult(name=call.name, output=result.summary, is_error=not result.success))
                if not result.success:
                    reason, detail = "action_failed", result.summary
                    if self.action_ctx.driver.reached.is_set():
                        reason = "checkpoint"  # A compound action may already have focused a field.
                    publish()  # The original checkpoint owner may cancel at the next await.
                    state, image = None, None
                    if not self.action_ctx.driver.reached.is_set():
                        self.observer.driver = self.action_ctx.driver.inner
                        state = await self.observer.get_final_state()
                        image = await self.observer.driver.screenshot()
                    break
                phase = "after"
                previous = dict(previous_image=image, previous_state=state)
                state, image = None, None
                state, image, reason = await self._page(expected.after, **previous)
                if reason:
                    break
                done += 1
                reason = "completed" if index == len(calls) else "in_progress"
                publish()
                if self.shared_state.finished:
                    reason = "task_finished"
                    break
        except asyncio.CancelledError:
            reason = "checkpoint" if self.action_ctx.driver.reached.is_set() else "cancelled"
            publish()
            if self.route:
                self.route.record(calls, self.versions, done, reason)
            raise
        except _AppLoginRequired as exc:
            self.action_ctx.driver.login_required = exc
            self.action_ctx.driver.reached.set()
            reason, detail = "checkpoint", str(exc)
        except Exception as exc:
            reason, detail = type(exc).__name__, describe_error(exc)
        summary = publish()
        if self.route:
            self.route.record(calls, self.versions, done, reason)
        if reason not in ("completed", "task_finished"):
            stopped = ToolResult(name=calls[index - 1].name, output=summary, is_error=True)
            results[index - 1:] = [stopped]
        if state is not None and image is not None:
            self._observe(ctx, state, image)
        if self.action_ctx.driver.reached.is_set():
            event = FastAgentEndEvent(success=False, reason=summary, tool_call_count=self.tool_call_counter)
            ctx.write_event_to_stream(event)
            return event
        if self.shared_state.finished:
            success, answer = self.shared_state.success, self.shared_state.answer
            self.shared_state.finished, self.shared_state.success, self.shared_state.answer = False, None, ""
            if reason in ("completed", "task_finished") and not self.shared_state.pending_user_messages:
                event = FastAgentEndEvent(success=bool(success), reason=answer,
                                          tool_call_count=self.tool_call_counter)
                ctx.write_event_to_stream(event)
                return event
        event = FastAgentOutputEvent(output=format_tool_results(results) + "\n" + summary +
            "\nUnused steps discarded. Inspect the last actual page before planning again; input failures may have effects.")
        ctx.write_event_to_stream(event)
        return event


class BatchMobileAgent(MobileAgent):
    def __init__(self, *args, batch_record, batch_route=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.batch_record, self.batch_route = batch_record, batch_route

    @step
    async def execute_task(self, ctx: Context, ev: FastAgentExecuteEvent) -> FastAgentResultEvent:
        try:
            agent = BatchFastAgent(llm=self.fast_agent_llm, agent_config=self.config.agent,
                registry=self.registry, action_ctx=self.action_ctx, state_provider=self.state_provider,
                save_trajectory=self.config.logging.save_trajectory, debug=self.config.logging.debug,
                shared_state=self.shared_state, output_model=self.output_model, prompt_resolver=self.prompt_resolver,
                timeout=self.timeout, tracing_config=self.config.tracing, record=self.batch_record, route=self.batch_route)
            handler = agent.run(input=ev.instruction)
            async for nested in handler.stream_events():
                self.handle_stream_event(nested, ctx)
                if isinstance(nested, FastAgentOutputEvent) and self.config.logging.save_trajectory != "none":
                    self.trajectory_writer.write(self.trajectory, stage=f"fast_agent_step_{self.shared_state.step_number}")
            result = await handler
            return FastAgentResultEvent(success=result.get("success", False), reason=result["reason"], instruction=ev.instruction)
        except asyncio.CancelledError:
            await self.action_ctx.driver.runtime._join_cleanup(handler.cancel_run())
            raise
        except Exception as exc:
            return FastAgentResultEvent(success=False, reason=f"Error: {describe_error(exc)}", instruction=ev.instruction)
