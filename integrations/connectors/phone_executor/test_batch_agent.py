"""Offline acceptance through upstream actions, registry and CheckoutStop; only pages/devices are fake."""
import asyncio
import contextlib
from html import unescape
import json
import os
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

from mobilerun.agent.action_context import ActionContext
from mobilerun.agent.droid.events import FastAgentExecuteEvent
from mobilerun.agent.fast_agent import FastAgent
from mobilerun.agent.fast_agent.events import (FastAgentInputEvent, FastAgentResponseEvent,
    FastAgentToolCallEvent, FastAgentOutputEvent, FastAgentEndEvent)
from mobilerun.agent.fast_agent.xml_parser import ToolCall, format_tool_calls, parse_tool_calls
from mobilerun.agent.utils.signatures import build_tool_registry
from mobilerun.config_manager import ConfigLoader
from mobilerun.config_manager.config_manager import AgentConfig, MobileConfig
from mobilerun.tools.ui.state import UIState
from pydantic import BaseModel

from batch_agent import BatchFastAgent, BatchMobileAgent
from payment_capture_fixture import frame
from runtime_config import ExecutorConfigLoader
import server

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from capability.packages.phone.server import receipts
from capability.packages.phone.server.routes import RouteSession


class ProcessDied(BaseException):
    pass


class BatchActions(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.scene = None
        for replacement in (
            patch.object(server, '_tree', side_effect=self.native),
            patch.object(server, '_screen_nodes', side_effect=lambda *_: list(self.native())),
            patch.object(server, '_at_checkout', return_value=False),
            patch.object(server, '_locked', return_value=False),
            patch.object(server, '_shell', side_effect=self.shell),
        ):
            replacement.start()
            self.addCleanup(replacement.stop)

    async def asyncSetUp(self):
        self.registry, _ = await build_tool_registry()

    def native(self):
        nodes = server._NativeRead((2, 2))
        nodes.append((self.scene['label'] if len(self.scene['inputs']) == 6 else '下一页', 0, 0, 2, 2))
        return nodes

    def shell(self, command, *_args, **_kwargs):
        if command == 'pm list packages --show-versioncode':
            return f"package:fixture.app versionCode:{self.scene['version']}"
        return 'mCurrentFocus=Window{ fixture.app/.Main}'

    def make(self, label='下一页', intent=None, ride_ok=False, popup=False, crash=False, unknown=False,
             record=None, upgrade_at=None, output_model=None, route=None):
        self.scene = scene = dict(label=label, inputs=[], version='1')
        async def tap(x, y):
            if crash and len(scene['inputs']) == 7:
                raise ProcessDied()
            scene['inputs'].append((x, y))
            if len(scene['inputs']) == upgrade_at:
                scene['version'] = '2'
            if unknown and len(scene['inputs']) == 7:
                raise ConnectionError('input acknowledgement lost')
        async def read():
            n = len(scene['inputs'])
            texts = [f'page{n}', label if n == 6 else '下一页']
            if popup and n == 7:
                texts.append('未知弹窗')
            elements = [dict(index=i, text=text, bounds='0,0,2,2') for i, text in enumerate(texts)]
            return UIState(elements, '\n'.join(texts), '', {'packageName': 'fixture.app'}, 2, 2)
        phone = SimpleNamespace(tap=AsyncMock(side_effect=tap), screenshot=AsyncMock(return_value=frame((2, 2))),
                                get_ui_tree=AsyncMock(side_effect=read), input_text=AsyncMock(return_value=True))
        guard = server.CheckoutStop(phone, intent, ride_ok)
        class Provider:
            def __init__(self, driver):
                self.driver = driver
            async def get_state(self):
                return await self.driver.get_ui_tree()
            async def get_final_state(self):
                return await self.driver.get_ui_tree()
        provider = Provider(guard)
        shared = SimpleNamespace(finished=False, success=None, answer='', pending_user_messages=[],
                                 message_history=[], platform='android', custom_variables={})
        async def finish(success, reason='', message=''):
            shared.finished, shared.success, shared.answer = True, success, reason or message
        shared.complete = finish
        action = ActionContext(guard, None, shared, provider)
        registry = self.registry
        facts, events, store = [], [], {}
        def capture(fact):
            facts.append(fact)
            if record:
                record(fact)
        agent = BatchFastAgent(llm=Mock(), agent_config=AgentConfig(), registry=registry,
                              action_ctx=action, state_provider=provider, shared_state=shared, record=capture,
                              output_model=output_model, route=route)
        if route is not None:
            agent.agent_config.fast_agent.system_prompt = str(Path(__file__).with_name('fast_agent_system.jinja2'))
        ctx = SimpleNamespace(store=SimpleNamespace(
            get=AsyncMock(side_effect=lambda key, default: store.get(key, default)),
            set=AsyncMock(side_effect=lambda key, value: store.update({key: value}))),
            write_event_to_stream=events.append)
        return SimpleNamespace(agent=agent, ctx=ctx, store=store, facts=facts, events=events, provider=provider,
                               phone=phone, guard=guard, shared=shared, registry=registry, action=action, scene=scene)

    def calls(self, count):
        calls = []
        for i in range(count):
            before = [f'page{i}', self.scene['label'] if i == 6 else '下一页']
            after = [f'page{i + 1}', self.scene['label'] if i + 1 == 6 else '下一页']
            expect = {'before': {'package': 'fixture.app', 'exact': before, 'stable': False,
                                 'indexed': {'1': before[1]}, 'bounds': {'1': '0,0,2,2'}},
                      'after': {'package': 'fixture.app', 'exact': after, 'stable': False}}
            calls.append(ToolCall('click_at', {'x': 1, 'y': 1, 'expect': expect}))
        return calls

    async def plan(self, fixture, during_model=None):
        async def model(_ctx, _event):
            fixture.action.ui = await fixture.provider.get_state()
            if during_model:
                during_model()
            return FastAgentResponseEvent(thought='fixture known actions')
        with patch.object(FastAgent, 'handle_llm_input', side_effect=model):
            await fixture.agent.handle_llm_input(fixture.ctx, FastAgentInputEvent())

    async def execute(self, fixture, count=20, *, plan=True, calls=None):
        if plan:
            await self.plan(fixture)
        # SDK logging escapes values; model XML contains raw JSON, decoded only at batch ingress.
        wire = unescape(format_tool_calls(self.calls(count) if calls is None else calls))
        fixture.store['pending_tool_calls'] = parse_tool_calls(wire, fixture.agent.param_types)[1]
        return await fixture.agent.execute_code(fixture.ctx, FastAgentToolCallEvent(tool_calls_repr=wire))

    async def learned_route(self, folder, count=10):
        route = RouteSession(folder, 'fixture.app', 'purchase_errand')
        learned = self.make(route=route)
        await self.execute(learned, count)
        route.finish(receipts.project({'success': True, 'task_type': 'purchase_errand', 'payment_outcome': 'paid'},
                                     job_id='job-0123456789ab', revision=1))
        return RouteSession(folder, 'fixture.app', 'purchase_errand')

    async def test_twenty_steps_pass_the_original_input_check_once_each(self):
        f = self.make()
        with patch.object(f.guard, '_checked_input', AsyncMock(wraps=f.guard._checked_input)) as checked:
            await self.execute(f)
        self.assertEqual(len(f.scene['inputs']), 20)
        self.assertEqual(checked.await_count, 20)
        self.assertTrue(all(call.args == ('tap', 1, 1) for call in checked.await_args_list))
        dispatched = [event.tool_args for event in f.events if type(event).__name__ == 'ToolExecutionEvent']
        self.assertEqual(dispatched, [{'x': 1, 'y': 1}] * 20)
        report = json.loads(f.facts[-1]['text'])
        self.assertEqual((report['completed'], report['total'], report['stopped_at'], report['reason']),
                         (20, 20, None, 'completed'))
        self.assertEqual(f.store['pending_tool_calls'], [])

    async def test_seventh_page_mismatch_returns_actual_frame_and_discards_suffix(self):
        f = self.make(popup=True)
        event = await self.execute(f)
        self.assertIn('<error>', event.output)
        report = json.loads(f.facts[-1]['text'])
        self.assertEqual((report['completed'], report['stopped_at'], report['phase'], report['reason']),
                         (6, 7, 'after', 'unexpected_element'))
        self.assertEqual(len(f.scene['inputs']), 7)
        self.assertIn('未知弹窗', f.shared.message_history[-1].content)
        images = [event.screenshot for event in f.events if type(event).__name__ == 'ScreenshotEvent']
        self.assertEqual(images[-1], frame((2, 2)))
        await f.agent.execute_code(f.ctx, FastAgentToolCallEvent(tool_calls_repr='replayed event'))
        self.assertEqual(len(f.scene['inputs']), 7)

    async def test_batch_and_single_step_have_identical_guard_verdicts(self):
        for label, intent, ride, accepted in [('立即付款', 'pi-fixture', False, 6),
                ('立即付款', None, False, 6), ('确认用车', None, False, 6),
                ('确认用车', None, True, 10), ('发送', None, False, 10), ('删除', None, False, 10)]:
            with self.subTest(label=label, intent=intent, ride=ride):
                batch = self.make(label, intent, ride)
                event = await self.execute(batch, 10)
                batch_results = [(event.success, event.summary) for event in batch.events
                                 if type(event).__name__ == 'ToolExecutionEvent']
                self.assertEqual(len(batch.scene['inputs']), accepted)
                if accepted == 6:
                    report = json.loads(batch.facts[-1]['text'])
                    self.assertEqual((report['completed'], report['stopped_at']), (6, 7))
                    self.assertEqual(report['phase'], 'input')
                if intent:
                    self.assertIsInstance(event, FastAgentEndEvent)
                    self.assertFalse(event.success)
                    self.assertFalse(any(isinstance(item, FastAgentOutputEvent) for item in batch.events))
                single = self.make(label, intent, ride)
                verdicts = []
                for _ in range(10):
                    single.action.ui = await single.provider.get_state()
                    result = await single.registry.execute('click_at', {'x': 1, 'y': 1}, single.action)
                    verdicts.append((result.success, result.summary))
                    if not result.success:
                        break
                self.assertEqual(verdicts, batch_results)
                self.assertEqual(single.scene['inputs'], batch.scene['inputs'])
                self.assertEqual(single.guard.reached.is_set(), batch.guard.reached.is_set())

    async def test_compound_input_checkpoint_preserves_the_executed_focus_tap(self):
        with patch.object(server, '_at_checkout', side_effect=lambda: len(self.scene['inputs']) >= 7):
            batch = self.make(intent='pi-fixture')
            await self.plan(batch)
            calls = self.calls(10)
            calls[6].name = 'type'
            calls[6].parameters = {'text': '原任务内容', 'index': 1, 'expect': calls[6].parameters['expect']}
            event = await self.execute(batch, plan=False, calls=calls)
            report = json.loads(batch.facts[-1]['text'])
            self.assertEqual((report['completed'], report['stopped_at'], report['phase'], report['reason']),
                             (6, 7, 'input', 'checkpoint'))
            self.assertIsInstance(event, FastAgentEndEvent)
            self.assertEqual(len(batch.scene['inputs']), 7)
            batch.phone.input_text.assert_not_awaited()
            batch_results = [(item.success, item.summary) for item in batch.events
                             if type(item).__name__ == 'ToolExecutionEvent']
            single, verdicts = self.make(intent='pi-fixture'), []
            for index in range(10):
                single.action.ui = await single.provider.get_state()
                name, args = ('type', {'text': '原任务内容', 'index': 1}) if index == 6 else ('click_at', {'x': 1, 'y': 1})
                result = await single.registry.execute(name, args, single.action)
                verdicts.append((result.success, result.summary))
                if not result.success:
                    break
            self.assertEqual(verdicts, batch_results)
            self.assertEqual(single.scene['inputs'], batch.scene['inputs'])
            single.phone.input_text.assert_not_awaited()

    async def test_invalid_group_cannot_execute_a_valid_prefix(self):
        for fault in ('too_many', 'missing_expectation', 'parse_error', 'invalid_expectation_json',
                      'non_object_expectation', 'unknown_page', 'unbound_coordinates',
                      'fixed_wait', 'nested_plan'):
            with self.subTest(fault=fault):
                f = self.make()
                await self.plan(f)
                calls = self.calls(21 if fault == 'too_many' else 2)
                if fault == 'missing_expectation':
                    calls[-1].parameters.pop('expect')
                if fault == 'parse_error':
                    calls[-1].parameters['x'] = 'not-a-number'
                if fault == 'invalid_expectation_json':
                    calls[-1].parameters['expect'] = '{broken JSON'
                if fault == 'non_object_expectation':
                    calls[-1].parameters['expect'] = []
                if fault == 'unknown_page':
                    calls[-1].parameters['expect']['after'].pop('exact')
                if fault == 'unbound_coordinates':
                    calls[-1].parameters['expect']['before'].pop('bounds')
                if fault in ('fixed_wait', 'nested_plan'):
                    calls[-1].name = 'wait' if fault == 'fixed_wait' else 'open_app'
                    calls[-1].parameters = {'expect': calls[-1].parameters['expect'],
                                           **({'duration': 0.1} if fault == 'fixed_wait' else {'text': 'fixture app'})}
                await self.execute(f, plan=False, calls=calls)
                self.assertEqual(f.scene['inputs'], [])
                self.assertEqual(json.loads(f.facts[-1]['text'])['reason'], 'invalid_batch')

    async def test_unknown_input_is_not_retried_or_reported_as_unexecuted(self):
        f = self.make(unknown=True)
        await self.execute(f)
        report = json.loads(f.facts[-1]['text'])
        self.assertEqual((report['completed'], report['stopped_at'], report['phase'], report['reason']),
                         (6, 7, 'input', 'action_failed'))
        self.assertIn('输入结果未知', report['detail'])
        self.assertEqual(len(f.scene['inputs']), 7)
        self.assertIn('page7', f.shared.message_history[-1].content)

    async def test_app_upgrade_during_planning_or_execution_discards_unexecuted_steps(self):
        for during_model, accepted, completed, step in ((True, 0, 0, 1), (False, 7, 6, 7)):
            with self.subTest(during_model=during_model):
                f = self.make(upgrade_at=None if during_model else 7)
                await self.plan(f, (lambda: f.scene.update(version='2')) if during_model else None)
                await self.execute(f, plan=False)
                report = json.loads(f.facts[-1]['text'])
                self.assertEqual((report['completed'], report['stopped_at'], report['reason']),
                                 (completed, step, 'app_version_changed'))
                self.assertEqual(len(f.scene['inputs']), accepted)
                self.assertIn(f'page{accepted}', f.shared.message_history[-1].content)

    async def test_observation_failure_never_runs_recovery_or_presents_a_stale_frame(self):
        for failed_read in ('get_ui_tree', 'screenshot'):
            for completed in (0, 1):
                with self.subTest(failed_read=failed_read, completed=completed):
                    f = self.make()
                    await self.plan(f)
                    read, reads = f.phone.get_ui_tree.side_effect, 0
                    async def fail_before_next_input():
                        nonlocal reads
                        reads += 1
                        if reads == 2 * completed + 1:
                            failure = ConnectionError('read-only observation unavailable')
                            if failed_read == 'get_ui_tree':
                                raise failure
                            f.phone.screenshot.side_effect = failure
                        return await read()
                    f.phone.get_ui_tree.side_effect = fail_before_next_input
                    with patch.object(server, '_phone_step', AsyncMock(wraps=server._phone_step)) as guarded_steps, \
                         patch.object(server, '_preflight') as preflight:
                        event = await self.execute(f, plan=False)
                    self.assertEqual(guarded_steps.await_count, completed)  # Inputs only; observation never recovers.
                    preflight.assert_not_called()
                    self.assertEqual(len(f.scene['inputs']), completed)
                    self.assertIn('ConnectionError', event.output)
                    report = json.loads(f.facts[-1]['text'])
                    self.assertEqual((report['completed'], report['stopped_at'], report['phase']),
                                     (completed, completed + 1, 'before'))
                    self.assertFalse(any(type(item).__name__ in {'ScreenshotEvent', 'RecordUIStateEvent'} for item in f.events))
                    self.assertEqual(f.shared.message_history, [])
                    self.assertEqual(f.store['pending_tool_calls'], [])
                    await f.agent.execute_code(f.ctx, FastAgentToolCallEvent(tool_calls_repr='discarded suffix'))
                    self.assertEqual(len(f.scene['inputs']), completed)

    async def test_enabled_prompt_allows_batches_without_contradictory_single_action_rules(self):
        class Reply(BaseModel):
            observation: str
        for output_model, ending in ((None, b'on your next step\n\n'),
                (Reply, b'- Do NOT output JSON - present data as plain text\n')):
            with self.subTest(output_schema=output_model is not None):
                f = self.make(output_model=output_model)
                f.agent.agent_config.fast_agent.system_prompt = str(Path(__file__).with_name('fast_agent_system.jinja2'))
                on = (await f.agent._build_system_prompt()).content
                self.assertIn('1–20 known <invoke> steps', on)
                for old_rule in ('one <invoke> per response', 'Prefer one tool call per response',
                                 'Take one action per response'):
                    self.assertNotIn(old_rule, on)
                f.shared.custom_variables.clear()
                default = (await f.agent._build_system_prompt()).content.encode()
                f.shared.custom_variables['executor_batch_steps'] = False
                off = (await f.agent._build_system_prompt()).content.encode()
                self.assertEqual(default, off)
                self.assertIn(b'one <invoke> per response.\nDo not repeat the same tool call', off)
                self.assertIn(b'- Prefer one tool call per response so you can observe the result before acting again\n'
                              b'- Use `complete` to signal task completion (success or failure)\n', off)
                self.assertIn(b'- Take one action per response and inspect its result before the next. Sending and transactions', off)
                self.assertTrue(off.endswith(ending))
                self.assertNotIn(b'Known-action batches', off)

    async def test_complete_cannot_overrule_a_failed_page_expectation(self):
        f = self.make()
        await self.plan(f)
        call = self.calls(1)[0]
        call.name = 'complete'
        call.parameters = {'success': True, 'message': 'model claims success', 'expect': call.parameters['expect']}
        first = await f.provider.get_state()
        popup = UIState([{'text': 'unplanned'}], 'unplanned', '', {'packageName': 'fixture.app'}, 2, 2)
        f.phone.get_ui_tree.side_effect = [first, popup]
        event = await self.execute(f, plan=False, calls=[call])
        self.assertIsInstance(event, FastAgentOutputEvent)
        self.assertFalse(f.shared.finished)
        self.assertEqual(json.loads(f.facts[-1]['text'])['completed'], 0)
        self.assertIn('unexpected_element', event.output)
        self.assertIn('unplanned', f.shared.message_history[-1].content)

    async def test_missing_bound_element_stops_before_any_input(self):
        for index, bindings, bounds, reason in ((77, {'77': '下一页'}, {}, 'missing_element'),
                (1, {'1': '另一个目标'}, {}, 'unexpected_target'), (1, {}, {}, 'invalid_batch'),
                (1, {'1': '下一页'}, {'1': '0,0,1,1'}, 'unexpected_target')):
            with self.subTest(reason=reason):
                f = self.make()
                await self.plan(f)
                calls = self.calls(2)
                expected = calls[0].parameters['expect']
                expected['before']['indexed'] = bindings
                expected['before']['bounds'] = bounds
                calls[0].name = 'click'
                calls[0].parameters = {'index': index, 'expect': expected}
                event = await self.execute(f, plan=False, calls=calls)
                self.assertEqual(f.scene['inputs'], [])
                self.assertEqual(json.loads(f.facts[-1]['text'])['reason'], reason)
                self.assertIn('<error>', event.output)
                if reason != 'invalid_batch':
                    self.assertIn('page0', f.shared.message_history[-1].content)

    async def test_learned_route_is_advice_until_the_model_selects_original_invokes(self):
        with tempfile.TemporaryDirectory() as folder:
            route = await self.learned_route(folder, 3)
            declined = self.make(route=route)
            await self.plan(declined)
            self.assertIn('${s', declined.agent.system_prompt.content)
            self.assertEqual(declined.scene['inputs'], [])
            event = await self.execute(declined, plan=False, calls=[
                ToolCall('complete', {'success': False, 'message': '当前任务不适用这条路线'})])
            self.assertIsInstance(event, FastAgentEndEvent)
            self.assertFalse(event.success)
            self.assertEqual(declined.scene['inputs'], [])
            chosen = self.make(route=RouteSession(folder, 'fixture.app', 'purchase_errand'))
            with patch.object(chosen.guard, '_checked_input', AsyncMock(wraps=chosen.guard._checked_input)) as checked:
                await self.execute(chosen, 3)
            self.assertEqual(len(chosen.scene['inputs']), 3)
            self.assertEqual(checked.await_count, 3)

    async def test_route_mismatch_returns_actual_page_without_recovery_and_scores_once(self):
        for storage_fails in (False, True):
            with self.subTest(storage_fails=storage_fails), tempfile.TemporaryDirectory() as folder:
                route = await self.learned_route(folder, 20)
                saved = Path(folder, 'routes.json').read_bytes()
                f = self.make(route=route, popup=True)
                failure = patch.object(route, '_save', side_effect=PermissionError('fixture route data unavailable'))
                with patch.object(server, '_preflight') as repair, \
                     patch.object(route, 'record', wraps=route.record) as outcome, \
                     failure if storage_fails else contextlib.nullcontext():
                    event = await self.execute(f)
                repair.assert_not_called()
                outcome.assert_called_once()
                report = json.loads(f.facts[-1]['text'])
                self.assertEqual((report['completed'], report['stopped_at'], report['reason']),
                                 (6, 7, 'unexpected_element'))
                self.assertEqual(len(f.scene['inputs']), 7)
                self.assertIn('未知弹窗', f.shared.message_history[-1].content)
                self.assertIn('<error>', event.output)
                self.assertEqual([item.screenshot for item in f.events if type(item).__name__ == 'ScreenshotEvent'][-1],
                                 frame((2, 2)))
                await f.agent.execute_code(f.ctx, FastAgentToolCallEvent(tool_calls_repr='discarded suffix'))
                self.assertEqual(len(f.scene['inputs']), 7)
                if storage_fails:
                    self.assertEqual(Path(folder, 'routes.json').read_bytes(), saved)
                    self.assertFalse(route.suggest({'fixture.app': '1'}))
                self.assertIn('${s', RouteSession(folder, 'fixture.app', 'purchase_errand').suggest({'fixture.app': '1'}))

    async def test_route_checkpoint_excludes_the_blocked_or_partly_focused_step(self):
        for compound in (False, True):
            with self.subTest(compound=compound), tempfile.TemporaryDirectory() as folder:
                learning = RouteSession(folder, 'fixture.app', 'purchase_errand')
                original = self.make(route=learning)
                await self.plan(original)
                calls = self.calls(10)
                if compound:
                    calls[6].name = 'type'
                    calls[6].parameters = {'text': '本次任务备注', 'index': 1, 'expect': calls[6].parameters['expect']}
                with patch.object(server, '_keyboard', return_value=False):
                    await self.execute(original, plan=False, calls=calls)
                verified = receipts.project({'success': True, 'task_type': 'purchase_errand', 'payment_outcome': 'paid'},
                                            job_id='job-0123456789ab', revision=1)
                learning.finish(verified)
                route = RouteSession(folder, 'fixture.app', 'purchase_errand')
                replay = self.make(route=route, intent='pi-fixture')
                await self.plan(replay)
                with patch.object(server, '_at_checkout', side_effect=lambda: len(replay.scene['inputs']) >= 6 + compound):
                    event = await self.execute(replay, plan=False, calls=calls)
                self.assertIsInstance(event, FastAgentEndEvent)
                self.assertEqual(len(replay.scene['inputs']), 6 + compound)
                replay.phone.input_text.assert_not_awaited()
                report = json.loads(replay.facts[-1]['text'])
                self.assertEqual((report['completed'], report['stopped_at'], report['phase'], report['reason']),
                                 (6, 7, 'input', 'checkpoint'))
                route.finish(verified)  # Original separately confirmed payment is now independently verified.
                suggestion = RouteSession(folder, 'fixture.app', 'purchase_errand').suggest({'fixture.app': '1'})
                steps = json.loads(suggestion.rsplit('\n', 1)[-1])
                self.assertEqual(len(steps), 6)
                self.assertTrue(all(step['name'] == 'click_at' for step in steps))

    async def test_route_versions_use_device_facts_before_planning_and_before_input(self):
        with tempfile.TemporaryDirectory() as folder:
            route = await self.learned_route(folder, 3)
            changed = self.make(route=route)
            await self.plan(changed, lambda: changed.scene.update(version='2'))
            self.assertIn('${s', changed.agent.system_prompt.content)
            await self.execute(changed, 3, plan=False)
            self.assertEqual(changed.scene['inputs'], [])
            self.assertEqual(json.loads(changed.facts[-1]['text'])['reason'], 'app_version_changed')
            current = self.make(route=RouteSession(folder, 'fixture.app', 'purchase_errand'))
            current.scene['version'] = '2'
            await self.plan(current)
            self.assertNotIn('${s', current.agent.system_prompt.content)
            self.assertEqual(current.scene['inputs'], [])

    async def test_unbound_route_slots_reject_the_whole_batch_before_any_input(self):
        for single in (False, True):
            with self.subTest(single=single), tempfile.TemporaryDirectory() as folder:
                f = self.make(route=await self.learned_route(folder, 3))
                await self.plan(f)
                calls = self.calls(1 if single else 3)
                calls[-1].name = 'type_text' if single else 'type'
                calls[-1].parameters = {'text': '${s0}', **({} if single else {'index': 1}),
                    **({} if single else {'expect': calls[-1].parameters['expect']})}
                event = await self.execute(f, plan=False, calls=calls)
                self.assertEqual(f.scene['inputs'], [])
                f.phone.input_text.assert_not_awaited()
                self.assertIn('ROUTE_SLOT_UNBOUND', event.output)
                self.assertEqual(json.loads(f.facts[-1]['text'])['reason'], 'invalid_batch')

    async def test_restart_reconciles_partial_job_without_replaying_verified_steps(self):
        for enabled in (False, True):
            with tempfile.TemporaryDirectory() as folder, patch.object(server, 'SPOOL', folder), \
                 patch.object(server, '_jobs', {}), patch.object(server, 'PHONE_PROVIDER', 'agentbay'), \
                 patch.object(server, '_receipt_stamp', None):
                jid, goal = 'job-0123456789ab', 'fixture batch errand'
                route_dir = Path(folder, 'route-data')
                route = await self.learned_route(route_dir, 20) if enabled else None
                stored = {p.name: p.read_bytes() for p in route_dir.glob('*') if p.is_file()}
                f = self.make(crash=True, record=server._record_batch, route=route)
                async def work(**_):
                    job = server._jobs[jid]
                    job.update(state='running', phone_started_at=server._now())
                    if route is not None:
                        job['_route'] = route
                    result = await self.execute(f)
                    return {'success': False, 'answer': result.output}
                with patch.object(server, '_errand_task', side_effect=work):
                    response = await server.phone_task(goal, app='千问', principal_id='owner', job_id=jid,
                        effect={'kind': 'external', 'task_type': 'purchase_errand', 'requested': True})
                    self.assertEqual(response['status'], 'started')
                    with self.assertRaises(ProcessDied):
                        await server._jobs[jid]['task']
                self.assertEqual(len(f.scene['inputs']), 7)
                os.close(server._jobs[jid]['lease_fd'])  # Process exit releases the executor lease.
                server._jobs.clear()  # Process death loses the workflow, but not the existing spool.
                server._recover_interrupted()
                self.assertEqual({p.name: p.read_bytes() for p in route_dir.glob('*') if p.is_file()}, stored)
                saved = json.loads(Path(folder, jid + '.done.json').read_text())
                self.assertEqual(saved['terminal_reason'], 'interrupted')
                report = json.loads(saved['observed_content'][0]['text'])
                self.assertEqual((report['completed'], report['stopped_at'], report['phase']), (7, 8, 'input'))
                with patch.object(server, '_start') as start:
                    replay = await server.phone_task(goal, app='千问', principal_id='owner', job_id=jid,
                        repeat=True, effect={'kind': 'external', 'task_type': 'purchase_errand', 'requested': True})
                    uncertain = await server.phone_task(goal, app='千问', principal_id='owner', repeat=True,
                        effect={'kind': 'external', 'task_type': 'purchase_errand', 'requested': True})
                self.assertEqual(replay['status'], 'duplicate')
                self.assertEqual(uncertain['status'], 'reconciliation_required')
                start.assert_not_called()
                self.assertEqual(len(f.scene['inputs']), 7)
                body = receipts.project(saved, job_id=jid, revision=1)
                self.assertEqual(body['status']['state'], 'unknown')
                self.assertIn(saved['observed_content'][0], body['content'])


class BatchConfig(unittest.IsolatedAsyncioTestCase):
    async def test_repeated_cancellation_waits_for_nested_batch_cleanup(self):
        started, cleaning, release, cleaned = (asyncio.Event() for _ in range(4))
        class Handler:
            async def stream_events(self):
                started.set()
                await asyncio.Event().wait()
                yield FastAgentOutputEvent(output='unreachable')
            async def cancel_run(self):
                cleaning.set()
                await release.wait()
                cleaned.set()
        owner = SimpleNamespace(fast_agent_llm=None, config=MobileConfig(), registry=None,
            action_ctx=SimpleNamespace(driver=SimpleNamespace(runtime=server)), state_provider=None,
            shared_state=None, output_model=None, prompt_resolver=None, timeout=10, batch_record=Mock(), batch_route=None)
        with patch('batch_agent.BatchFastAgent', return_value=SimpleNamespace(run=lambda **_: Handler())):
            task = asyncio.create_task(BatchMobileAgent.execute_task(owner, SimpleNamespace(),
                                       FastAgentExecuteEvent(instruction='fixture batch')))
            await asyncio.wait_for(started.wait(), 5)
            task.cancel()
            await asyncio.wait_for(cleaning.wait(), 5)
            task.cancel()
            await asyncio.sleep(0)  # Deliver the second cancellation while cleanup is still waiting.
            still_waiting = not task.done()
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(still_waiting)
        self.assertTrue(cleaned.is_set())

    def test_switch_is_default_off_and_uses_only_existing_config_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, 'config.yaml')
            for flag, expected in [('', False), ('executor_batch_steps: false\n', False),
                                   ('executor_batch_steps: true\n', True),
                                   ('executor_batch_steps: true\nexecutor_route_replay: false\n', True),
                                   ('executor_batch_steps: true\nexecutor_route_replay: true\n', True)]:
                path.write_text('_version: 7\nagent:\n  reasoning: false\n' + flag)
                config = ExecutorConfigLoader.load(str(path))
                self.assertIs(config.executor_batch_steps, expected)
                self.assertEqual(config.to_dict(), ConfigLoader.load(str(path)).to_dict())
            path.write_text('_version: 7\nexecutor_batch_steps: "false"\n')
            with self.assertRaisesRegex(ValueError, 'YAML boolean'):
                ExecutorConfigLoader.load(str(path))
            path.write_text('_version: 7\nexecutor_route_replay: "false"\n')
            with self.assertRaisesRegex(ValueError, 'YAML boolean'):
                ExecutorConfigLoader.load(str(path))
            path.write_text('_version: 7\nagent:\n  reasoning: false\nexecutor_route_replay: true\n')
            with self.assertRaisesRegex(ValueError, 'requires executor_batch_steps'):
                ExecutorConfigLoader.load(str(path))

    async def test_runtime_switch_preserves_off_bytes_and_selects_guarded_batch_on(self):
        class Handler:
            cancel_run = AsyncMock()
            def __await__(self):
                async def result():
                    return SimpleNamespace(success=True, reason='原单步回执\n保持标点。', steps=3)
                return result().__await__()
        config = MobileConfig()
        guard = SimpleNamespace(reached=asyncio.Event(), login_required=None)
        outputs = []
        with patch.object(server, '_load_model'), patch.object(server, '_mobile_config', return_value=config), \
             patch.object(server, '_bind'), patch.object(server, '_jobs', {}), \
             patch.object(server, '_count_steps', AsyncMock()), \
             patch.object(server.payment_guard, 'begin_agent', AsyncMock(return_value=(guard, set(), set()))), \
             patch.object(server.payment_guard, 'finish_agent', AsyncMock(side_effect=lambda *args: args[5])), \
             patch.object(server, 'MobileAgent', return_value=SimpleNamespace(run=lambda: Handler()), create=True) as original, \
             patch('batch_agent.BatchMobileAgent', return_value=SimpleNamespace(run=lambda: Handler())) as batched:
            for explicit in (False, True):
                if explicit:
                    config.executor_batch_steps = False
                result = await server._run_agent('只读', 20, None, 'fast', False, guard, False, None, {}, (None, []))
                outputs.append(json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode())
            batched.assert_not_called()
            self.assertEqual(original.call_count, 2)
            self.assertEqual(original.call_args_list[0], original.call_args_list[1])
            config.executor_batch_steps = True
            await server._run_agent('只读', 20, None, 'fast', False, guard, False, None, {}, (None, []))
            batched.assert_called_once()
            self.assertIs(batched.call_args.kwargs['driver'], guard)
            self.assertIs(batched.call_args.kwargs['batch_record'], server._record_batch)
            self.assertEqual(original.call_count, 2)
            await server._run_agent('只读', 20, None, 'thorough', True, guard, False, None, {}, (None, []))
            self.assertEqual(original.call_count, 3)
            batched.assert_called_once()
        self.assertEqual(outputs, ['{"success":true,"answer":"原单步回执\\n保持标点。","steps":3}'.encode()] * 2)


    async def test_route_switch_preserves_disabled_calls_and_enables_only_the_original_batch_path(self):
        class Handler:
            def __await__(self):
                async def result():
                    return SimpleNamespace(success=True, reason='既有批次结果\n保持原文。', steps=3)
                return result().__await__()
        config = MobileConfig()
        config.executor_batch_steps = True
        guard = SimpleNamespace(reached=asyncio.Event(), login_required=None)
        job = {'app': '千问', 'task_type': 'purchase_errand'}
        route, outputs, calls = object(), [], []
        token = server._job_id.set('job-route-fixture')
        try:
            with patch.object(server, '_load_model'), patch.object(server, '_mobile_config', return_value=config), \
                 patch.object(server, '_bind'), patch.object(server, '_jobs', {'job-route-fixture': job}), \
                 patch.object(server, '_count_steps', AsyncMock()), \
                 patch.dict(server.os.environ, {'PAIOS_PHONE_STATE_DIR': '/fixture/phone-package-data'}), \
                 patch.object(server, '_route_factory', return_value=route) as factory, \
                 patch.object(server.payment_guard, 'begin_agent', AsyncMock(return_value=(guard, set(), set()))), \
                 patch.object(server.payment_guard, 'finish_agent', AsyncMock(side_effect=lambda *args: args[5])), \
                 patch.object(server, 'MobileAgent', return_value=SimpleNamespace(run=lambda: Handler()), create=True) as original, \
                 patch('batch_agent.BatchMobileAgent', return_value=SimpleNamespace(run=lambda: Handler())) as batched:
                for explicit in (False, True):
                    if explicit:
                        config.executor_route_replay = False
                    result = await server._run_agent('本次差事', 20, None, 'fast', False, guard, False, '千问', {}, (None, []))
                    outputs.append(json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode())
                    calls.append(batched.call_args)
                factory.assert_not_called()
                self.assertEqual(calls[0], calls[1])
                self.assertNotIn('batch_route', calls[0].kwargs)
                config.executor_route_replay = True
                await server._run_agent('本次差事', 20, None, 'fast', False, guard, False, '千问', {}, (None, []))
                factory.assert_called_once_with(job, '/fixture/phone-package-data')
                self.assertIs(batched.call_args.kwargs['batch_route'], route)
                self.assertIs(batched.call_args.kwargs['driver'], guard)
                self.assertIs(batched.call_args.kwargs['batch_record'], server._record_batch)
                original.assert_not_called()
                await server._run_agent('只读图像', 20, None, 'thorough', True, guard, False, '千问', {}, (None, []))
                factory.assert_called_once()
                original.assert_called_once()
        finally:
            server._job_id.reset(token)
        self.assertEqual(outputs, ['{"success":true,"answer":"既有批次结果\\n保持原文。","steps":3}'.encode()] * 2)


if __name__ == '__main__':
    unittest.main()
