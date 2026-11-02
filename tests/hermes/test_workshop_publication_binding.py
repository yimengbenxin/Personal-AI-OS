"""Legacy skill publication follows the platform's exact profile binding."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    from hermes_constants import get_hermes_home, set_hermes_home_override, reset_hermes_home_override
    from hermes_cli import config
    from integrations.hermes.personal_aios import workshop, call_context
    build = tmp_path / 'native-root' / 'profiles' / 'yimi-build'
    publication = tmp_path / 'authorized-destination'
    build.mkdir(parents=True)
    publication.mkdir()
    binding = {'workshop': {'build_home': str(build), 'publication_home': str(publication)}}
    monkeypatch.setattr(call_context, 'tool_context', lambda provider: binding)
    monkeypatch.setattr(config, 'load_config', lambda: {'personal_aios': {'builder_url': 'https://builder.invalid'}})
    files = {'SKILL.md': '---\nname: bound-fixture\ndescription: Read a synthetic fixture.\nadapter_modules: []\n---\n\nRun the offline fixture script.\n',
             'scripts/run.py': 'print("fixture")\n'}
    calls = []

    def remote(path, body, service):
        assert get_hermes_home().resolve() == build.resolve(), 'remote calls must run in the isolated build profile'
        calls.append((path, body))
        if path == '/build':
            return {'name': 'bound-fixture', 'files': files, 'run_id': 'builder-result', 'output': 'Synthetic build'}
        assert path == '/test'
        assert body == files
        return {'success': True, 'stdout': 'fixture\n'}

    monkeypatch.setattr(workshop, 'builder_request', remote)
    handlers = {}
    workshop.register(SimpleNamespace(register_tool=lambda name, toolset, schema, handler:
                      handlers.update({name: handler})), SimpleNamespace())
    token = set_hermes_home_override(build)
    try:
        yield SimpleNamespace(hub=lambda action, value, **args: json.loads(handlers['skills_hub'](
            {'action': action, 'value': value, **args})), build=build, publication=publication,
            binding=binding, calls=calls, files=files, workshop=workshop, current=get_hermes_home)
    finally:
        reset_hermes_home_override(token)


def test_named_build_stages_tests_and_publishes_using_the_exact_platform_path(bridge):
    staged = bridge.hub('build', 'Build a synthetic reusable skill', name='bound-fixture')
    assert staged['status'] == 'ready'
    assert staged['run_id'] == 'builder-result'
    assert bridge.current().resolve() == bridge.build.resolve()
    assert bridge.hub('test', staged['pending_id'])['success']
    assert bridge.current().resolve() == bridge.build.resolve()
    assert bridge.hub('promote', staged['pending_id'])['success']
    installed = bridge.publication / 'skills/workshop/bound-fixture'
    assert (installed / 'scripts/run.py').read_text() == bridge.files['scripts/run.py']
    assert not (bridge.build.parent / 'skills').exists()
    assert not (bridge.build / 'skills/workshop/bound-fixture').exists()
    assert [path for path, _ in bridge.calls] == ['/build', '/test']
    assert bridge.current().resolve() == bridge.build.resolve()


@pytest.mark.parametrize('missing', [False, True])
def test_publication_refuses_missing_or_mismatched_profile_binding_before_writes(bridge, missing):
    if missing:
        bridge.binding.clear()
    else:
        bridge.binding['workshop']['build_home'] = str(bridge.build.parent / 'another-profile')
    with pytest.raises(ValueError, match='WORKSHOP_PROFILE_BINDING_REQUIRED'):
        bridge.hub('build', 'Build fixture', name='bound-fixture')
    assert bridge.calls == []
    assert list(bridge.publication.iterdir()) == []
    assert bridge.current().resolve() == bridge.build.resolve()


def test_remote_builder_failure_keeps_the_current_profile_and_published_skill_unchanged(bridge, monkeypatch):
    failure = RuntimeError('synthetic_builder_failure')

    def remote(*args):
        assert bridge.current().resolve() == bridge.build.resolve()
        raise failure

    monkeypatch.setattr(bridge.workshop, 'builder_request', remote)
    with pytest.raises(RuntimeError) as caught:
        bridge.hub('build', 'Build fixture', name='bound-fixture')
    assert caught.value is failure
    assert list(bridge.publication.iterdir()) == []
    assert bridge.current().resolve() == bridge.build.resolve()
