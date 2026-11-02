"""Every model route the locked Hermes runs for one config, resolved by Hermes's own resolvers.

Run as a script with HERMES_HOME set to a private directory that holds only the config under test, and each
credential variable set to ``ROUTE_KEY_PREFIX + <its name>``: the resolved credential is then the reference the route
uses, never a key. Format (``custom_providers`` list or ``providers`` dict, explicit or inherited roles) disappears in
the resolution; what remains is the model, endpoint, API mode, credential reference, parameters and fallback.
"""
import json
import sys
from types import SimpleNamespace

ROUTE_KEY_PREFIX = 'paios-route-key:'


def _reference(value):
    return value[len(ROUTE_KEY_PREFIX):] if isinstance(value, str) and value.startswith(ROUTE_KEY_PREFIX) else None


def _agent(runtime, route, config):
    """The agent's request as Hermes builds it from a resolved runtime (its custom-provider merge and context rule)."""
    from agent.agent_init import _merge_custom_provider_extra_body
    from agent.model_metadata import _config_override_context_length
    from hermes_cli.config import get_compatible_custom_providers
    from hermes_cli.runtime_provider import apply_runtime_route
    runtime = apply_runtime_route(runtime, route)
    custom = get_compatible_custom_providers(config)
    agent = SimpleNamespace(provider=runtime.get('provider') or '', model=runtime.get('model') or '',
                            base_url=runtime.get('base_url') or '', max_tokens=runtime.get('max_tokens'),
                            request_overrides=dict(runtime.get('request_overrides') or {}), context_compressor=None)
    _merge_custom_provider_extra_body(agent, custom)
    return {'model': agent.model, 'base_url': agent.base_url.rstrip('/'), 'api_mode': runtime.get('api_mode'),
            'credential': _reference(runtime.get('api_key')), 'parameters': agent.request_overrides,
            'max_tokens': agent.max_tokens, 'context_length': runtime.get('context_length') or
            _config_override_context_length(agent.model, agent.base_url, agent.provider, custom)}


def _resolve(config, provider, model, route, base_url=None, api_key=None):
    from hermes_cli.runtime_provider import resolve_runtime_provider
    runtime = resolve_runtime_provider(requested=provider or None, target_model=model or None,
                                       explicit_base_url=base_url or None, explicit_api_key=api_key or None)
    return _agent({**runtime, 'model': model or runtime.get('model')}, route, config)


def _chain(config, entries):
    """Fallback routes in order; one Hermes cannot resolve stays in place by its configured name, as Hermes skips it."""
    from hermes_cli.fallback_config import resolve_entry_api_key

    def entry_route(entry):
        try:
            return _resolve(config, entry.get('provider'), entry.get('model'), entry, entry.get('base_url'),
                            resolve_entry_api_key(entry))
        except Exception:
            return {'unresolved': {'provider': entry.get('provider'), 'model': entry.get('model')}}
    return [entry_route(entry) for entry in entries or []]


def _pinned_role(config, name, main, chain):
    """Delegation and cron: no provider, endpoint or model of their own means the main route, as Hermes inherits it."""
    from hermes_cli.fallback_config import scoped_fallback_chain
    role = config.get(name) or {}
    if role.get('enabled') is False:
        return {'disabled': True}
    provider = role.get('model_provider' if name == 'cron' else 'provider') or role.get('provider')
    pinned = bool(provider or role.get('base_url') or role.get('model'))
    entries = scoped_fallback_chain(chain, role.get('fallback_providers'), pinned=pinned, owner=name)
    if not pinned:
        return {**main, 'fallback': _chain(config, entries)}
    return {**_resolve(config, provider, role.get('model'), role, role.get('base_url')), 'fallback': _chain(config, entries)}


def _auxiliary(task):
    """One auxiliary call as Hermes prepares it (the shared head of call_llm), without sending it."""
    from agent import auxiliary_client as aux
    try:
        request = aux._prepare_aux_request(
            task, provider=None, model=None, base_url=None, api_key=None, main_runtime={},
            messages=[{'role': 'user', 'content': 'route'}], temperature=None, max_tokens=None, tools=None, timeout=None,
            extra_body=None, reasoning_config=None, extra_headers=None, api_mode=None, route_info=None, async_mode=False)
    except aux.AuxiliaryClientUnavailable:
        return {'disabled': True}
    fallback = []
    for entry in aux._get_auxiliary_task_config(task).get('fallback_chain') or []:
        client, model = aux._resolve_fallback_entry(entry)
        fallback.append({'model': model, 'base_url': str(getattr(client, 'base_url', '') or '').rstrip('/'),
                         'credential': _reference(getattr(client, 'api_key', None))} if client else
                        {'unresolved': {'provider': entry.get('provider'), 'model': entry.get('model')}})
    # The JSON body the SDK sends: extra_body merges into it, so either spelling of one field is the same request.
    parameters = {key: value for key, value in request.kwargs.items()
                  if key not in {'messages', 'timeout', 'model', 'extra_body', 'extra_headers'}}
    parameters.update(request.kwargs.get('extra_body') or {})
    if request.kwargs.get('extra_headers'):
        parameters['headers'] = request.kwargs['extra_headers']
    # The client class Hermes chose is the wire protocol it speaks (chat completions, Codex responses, Anthropic).
    return {'model': request.final_model, 'base_url': (request.base_info or '').rstrip('/'),
            'client': type(request.client).__name__, 'credential': _reference(getattr(request.client, 'api_key', None)),
            'parameters': parameters, 'fallback': fallback}


def resolved_routes(config, tasks=()):
    """tasks: auxiliary task names to resolve besides Hermes's built-in ones and those this config names."""
    from hermes_cli.fallback_config import get_fallback_chain
    from hermes_cli.main_provider_setup import _AUX_TASKS
    model = config.get('model') or {}
    chain = get_fallback_chain(config)
    main = _resolve(config, model.get('provider'), model.get('default'), model)
    routes = {'model': {**main, 'fallback': _chain(config, chain)},
              'delegation': _pinned_role(config, 'delegation', main, chain),
              'cron': _pinned_role(config, 'cron', main, chain)}
    repair = (config.get('workshop') or {}).get('repair')
    if repair:
        routes['workshop.repair'] = _pinned_role(config['workshop'], 'repair', main, chain)
    tasks = set(tasks) | {task for task, _, _ in _AUX_TASKS} | {
        task for task, value in (config.get('auxiliary') or {}).items() if isinstance(value, dict)}
    routes.update({'auxiliary.' + task: _auxiliary(task) for task in sorted(tasks)})
    return routes


if __name__ == '__main__':
    import yaml
    from pathlib import Path
    import os
    loaded = yaml.safe_load((Path(os.environ['HERMES_HOME']) / 'config.yaml').read_text()) or {}
    json.dump(resolved_routes(loaded, sys.argv[1:]), sys.stdout, sort_keys=True)
