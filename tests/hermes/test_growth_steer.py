"""The main prompt uses native steering and preserves both delivery outcomes."""
import json
from pathlib import Path
import weakref

import pytest

from run_agent import AIAgent
from tools.delegate_tool import delegate_task
from tools.delegate_tool_child_run import _build_result_entry, _merge_late_steer, _SchemaOutcome
from tools.delegate_tool_registry import _register_subagent, _unregister_subagent

PRODUCT = Path(__file__).resolve().parents[2] / 'integrations/hermes/personal_aios'


@pytest.mark.parametrize('path', ['persona/yimi.md', 'skills/personal-aios-main/SKILL.md'])
def test_main_guidance_names_available_steer_and_its_receipt_limits(path):
    text = (PRODUCT / path).read_text()
    assert 'paios_task_amend' in text
    assert 'list/status/cancel/rebrief' not in text
    assert 'delegate_task(action="steer"' in text
    assert 'subagent_id' in text and 'queued' in text and 'processed' in text and 'unknown' in text
    if path.startswith('skills/'):
        assert 'amendment_id' in text


@pytest.mark.parametrize('finishes_first', [False, True])
def test_native_main_steer_delivered_at_boundary_or_returned_as_missed(finishes_first):
    main, child, sibling = AIAgent.__new__(AIAgent), AIAgent.__new__(AIAgent), AIAgent.__new__(AIAgent)
    main._paios_delegate_toolsets, main._delegate_depth = ['skills'], 0
    main.valid_tool_names = {'delegate_task'}
    main.session_id = 'growth-main'
    child._delegate_parent_ref = weakref.ref(main)
    child.session_id, child.model, child._delegate_role = 'growth-child', 'fixture', 'leaf'
    child._interrupt_requested = False
    sid, addition = 'growth-steer-fixture', '补充：保留原来的 Sheet1 和 Sheet2。 amendment_id:fixture-42'
    sibling._delegate_parent_ref = weakref.ref(main)
    sibling.session_id, sibling.model, sibling._delegate_role = 'growth-sibling', 'fixture', 'leaf'
    sibling_received = []
    sibling.steer = lambda text: sibling_received.append(text) or True
    _register_subagent({'subagent_id': sid, 'agent': child, 'goal': 'edit sheet', 'status': 'running'})
    _register_subagent({'subagent_id': 'growth-sibling-fixture', 'agent': sibling, 'goal': 'other task', 'status': 'running'})
    try:
        assert 'paios_task_amend' not in main.valid_tool_names
        assert 'delegate_task' in main.valid_tool_names
        listing = json.loads(delegate_task(action='list', parent_agent=main))
        assert {sid, 'growth-sibling-fixture'} <= {entry['subagent_id'] for entry in listing['subagents']}
        receipt = json.loads(delegate_task(action='steer', subagent_id=sid, message=addition, parent_agent=main))
        assert receipt['status'] == 'queued' and sibling_received == []
        result = {'final_response': 'original work complete', 'completed': True, 'messages': [], 'api_calls': 1}
        if finishes_first:
            _merge_late_steer(result, sid, child)
            entry = _build_result_entry(child, result, 0, 1, _SchemaOutcome(None, None, [], 0))
            assert entry['missed_steer'] == addition
            assert addition in entry['summary']
            assert 'error' in json.loads(delegate_task(action='steer', subagent_id=sid, message='too late', parent_agent=main))
        else:
            messages = [{'role': 'tool', 'tool_call_id': 'work', 'content': 'unchanged tool evidence'}]
            child._apply_pending_steer_to_tool_results(messages, 1)
            assert messages[0]['content'] == 'unchanged tool evidence'
            assert messages[-1]['role'] == 'user' and addition in messages[-1]['content']
            _merge_late_steer(result, sid, child)
            assert 'pending_steer' not in result
        assert child._drain_pending_steer() is None
    finally:
        _unregister_subagent(sid, agent=child)
        _unregister_subagent('growth-sibling-fixture', agent=sibling)


def test_native_stop_request_does_not_prove_unresponsive_child_stopped():
    main, child = AIAgent.__new__(AIAgent), AIAgent.__new__(AIAgent)
    child._delegate_parent_ref = weakref.ref(main)
    requested = []
    child.hard_interrupt = lambda message: requested.append(message)
    sid = 'growth-unresponsive-fixture'
    _register_subagent({'subagent_id': sid, 'agent': child, 'goal': 'work', 'status': 'running'})
    try:
        receipt = json.loads(delegate_task(action='stop', subagent_id=sid, parent_agent=main))
        assert receipt['status'] == 'interrupt_requested' and requested
        listing = json.loads(delegate_task(action='list', parent_agent=main))
        assert any(entry['subagent_id'] == sid and entry['status'] == 'running' for entry in listing['subagents'])
    finally:
        _unregister_subagent(sid, agent=child)
