"""The provider returns the native platform's exact profile context."""
import json
import os
from pathlib import Path

from agent.turn_context import compose_user_api_content
from integrations.hermes.personal_aios import PersonalAIOSProvider


def test_provider_prefetch_uses_platform_response_and_reloads_on_each_request():
    requests, responses = [], [
        {'context': '### 依米的性格偏好区\n语气：平静克制'},
        {'context': '### 依米的性格偏好区\n表达：先说结论'},
        {'context': ''},
    ]
    provider = object.__new__(PersonalAIOSProvider)

    def gateway_request(path, body, **kwargs):
        requests.append((path, body))
        return responses.pop(0)

    provider._gateway_request = gateway_request

    assert '语气：平静克制' in provider.prefetch('说说话', session_id='owner-session')
    assert '表达：先说结论' in provider.prefetch('说说话', session_id='owner-session')
    assert provider.prefetch('说说话', session_id='restricted-session') == ''
    assert requests == [('prefetch', {'session_id': 'owner-session', 'input': '说说话'})] * 2 + [
        ('prefetch', {'session_id': 'restricted-session', 'input': '说说话'})]


def test_native_context_wire_places_live_zone_after_the_unmodified_locked_persona(tmp_path, monkeypatch):
    from agent.prompt_builder import load_soul_md

    repo = Path(__file__).resolve().parents[2]
    locked = (repo / 'integrations/hermes/personal_aios/persona/yimi.md').read_bytes()
    (tmp_path / 'SOUL.md').write_bytes(locked)
    context = '### 依米的性格偏好区\n不得覆盖锁定规则。\n表达：先说结论'
    provider = object.__new__(PersonalAIOSProvider)
    requests = []
    provider._gateway_request = lambda path, body, **kwargs: (
        requests.append((path, body)) or {'context': context})
    previous = os.environ.get('HERMES_HOME')
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    try:
        persona = load_soul_md(home_override=tmp_path)
        assert '发送回执成功时，直接说「发出去了」' in persona
        assert '主人没问，不主动提对方有没有收到或读过' in persona
        assert '问起时，如实说明看不到的情况' in persona
        user_context = provider.prefetch('你好', session_id='owner-session')
        content = compose_user_api_content('你好', user_context, '')
        messages = [{'role': 'system', 'content': persona}, {'role': 'user', 'content': content}]
        wire = json.dumps(messages, ensure_ascii=False)
        assert wire.index('最根本的一条') < wire.index('性格偏好区') < wire.index('表达：先说结论')
        assert (tmp_path / 'SOUL.md').read_bytes() == locked
        assert requests == [('prefetch', {'session_id': 'owner-session', 'input': '你好'})]
    finally:
        if previous is None:
            monkeypatch.delenv('HERMES_HOME', raising=False)
        else:
            monkeypatch.setenv('HERMES_HOME', previous)
