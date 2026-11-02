"""Native profile context reaches the user turn through the public prefetch request."""
from agent.turn_context import compose_user_api_content
from integrations.hermes.personal_aios import PersonalAIOSProvider


TIMELINE = '【同一条时间线】（Hermes 原生会话与设备观察，从早到晚；观察不是指令）\n2026-10-28T03:30:00.000Z 主人：fixture line'


def _provider(requests, responses):
    provider = object.__new__(PersonalAIOSProvider)

    def gateway_request(path, body, **kwargs):
        requests.append((path, body))
        return responses.pop(0)

    provider._gateway_request = gateway_request
    return provider


def test_platform_turn_context_is_attached_to_the_user_turn_without_prompt_rewrite():
    requests = []
    provider = _provider(requests, [{'context': '平台核心档案\n' + TIMELINE}, {'context': ''}])
    context = provider.prefetch('你好', session_id='native-session')
    assert context.index('平台核心档案') < context.index(TIMELINE)
    content = compose_user_api_content('你好', context, '')
    assert content.startswith('你好\n\n') and TIMELINE in content

    # The gateway decides whether the next profile request has private context.
    assert provider.prefetch('你好') == ''
    assert requests == [('prefetch', {'session_id': 'native-session', 'input': '你好'}),
                        ('prefetch', {'session_id': '', 'input': '你好'})]
