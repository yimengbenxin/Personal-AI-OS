"""Load Qwen procedures through Mobilerun's real provider and exercise its read-only navigation primitive."""
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from mobilerun.app_cards.providers.local_provider import LocalAppCardProvider
from mobilerun.agent.tool_registry import ToolRegistry

import server


class QwenAppCard(unittest.IsolatedAsyncioTestCase):
    async def test_android_card_loads_with_working_order_route_and_minimum_order_procedure(self):
        provider = LocalAppCardProvider(str(Path(__file__).with_name('app_cards')))
        card = await provider.load_app_card('com.aliyun.tongyi', platform='android')
        self.assertIn('https://tb.ele.me/app/eleme/miniapp-plugin-orderlist/et-index/pages/index/index', card)
        self.assertIn('open_qwen_order_history', card)
        for label in ('起送价', '预计配送费', '进店选购', '选这个', '去凑单', '先问用户'):
            self.assertIn(label, card)

    async def test_order_navigation_uses_qwen_view_entry_and_returns_control_to_agent(self):
        registry = ToolRegistry()
        registry.register_from_dict(server.QWEN_TOOLS)
        shell = Mock(return_value='Status: ok')
        with patch.object(server, '_shell', shell):
            result = await registry.execute('open_qwen_order_history', {}, SimpleNamespace())
        self.assertTrue(result.success)
        shell.assert_called_once_with('am start -W -a android.intent.action.VIEW '
            '-n com.aliyun.tongyi/com.ucpro.MainActivity -d '
            'https://tb.ele.me/app/eleme/miniapp-plugin-orderlist/et-index/pages/index/index', True)

    async def test_navigation_failure_is_reported_without_repeating_launch(self):
        registry = ToolRegistry()
        registry.register_from_dict(server.QWEN_TOOLS)
        with patch.object(server, '_shell', side_effect=RuntimeError('Activity unavailable')) as shell:
            result = await registry.execute('open_qwen_order_history', {}, SimpleNamespace())
        self.assertFalse(result.success)
        self.assertIn('Activity unavailable', result.summary)
        shell.assert_called_once()

    async def test_life_helper_entry_and_plaza_exit_follow_the_observed_qwen_screens(self):
        from mobilerun.tools.filters.concise_filter import ConciseFilter
        from mobilerun.tools.formatters.indexed_formatter import IndexedFormatter
        from mobilerun.tools.ui.provider import AndroidStateProvider
        from mobilerun_core_local.driver.android import AndroidDriver
        card = await LocalAppCardProvider(str(Path(__file__).with_name('app_cards'))).load_app_card('com.aliyun.tongyi', platform='android')
        # 11-08 production: job-e3c6571ddf5e saw only 工作助理/抢优惠/AI生视频 and searched the AI智能体 plaza until timeout;
        # job-a98781bb4c53 swiped the chip row twice and tapped 生活帮手 at (543, 762).
        for label in ('工作助理', '横滑', '生活中的问题都可以问我', '发消息或按住说话...', '全部智能体', 'AI智能体'):
            self.assertIn(label, card)
        chips = ''.join(f'<node text="{text}" class="android.widget.TextView" clickable="true" enabled="true" '
                        f'bounds="[{30 + 220 * i},740][{176 + 220 * i},784]"/>' for i, text in enumerate(('AI生图', '打电话', '生活帮手', '拍题答疑')))
        swiped = ('<hierarchy width="1000" height="900"><node package="com.aliyun.tongyi" bounds="[0,0][1000,900]">'
                  f'<node text="发消息或按住说话..." bounds="[60,800][800,860]"/>{chips}</node></hierarchy>')
        with patch.object(server, 'SERIAL', 'phone'), \
             patch.object(server, 'CONFIG', str(Path(__file__).with_name('mobilerun-config.example.yaml'))), \
             patch.object(server, '_observation', return_value=swiped), \
             patch.object(AndroidDriver, 'connect', new=AsyncMock()):
            state = await AndroidStateProvider(await server._driver(repair=False), ConciseFilter(), IndexedFormatter()).get_state()
        chip = next(e for e in map(state.get_element, range(1, 20)) if e and e.get('text') == '生活帮手')
        self.assertEqual(state.get_element_coords(chip['index']), (543, 762))
