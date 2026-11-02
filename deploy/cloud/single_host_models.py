"""Translate first-run model inputs to the existing settings import contract."""
import argparse
import json
import os
from pathlib import Path

ROLES = ('brain', 'vision', 'executor_fast', 'executor_thorough', 'realtime', 'tts', 'workshop_repair')


def configured_roles():
    result = {}
    for role in ROLES:
        prefix = 'PAIOS_' + role.upper()
        model = os.environ.get(prefix + '_MODEL', '')
        if not model and role != 'brain':
            continue
        result[role] = {'model': model, 'base_url': os.environ.get(prefix + '_BASE_URL', ''),
                        'provider': 'single-host-' + role.replace('_', '-'),
                        'key_file': '/run/secrets/role-' + role.replace('_', '-') + '.key'}
    return result


def snapshot(roles, production):
    budget = {field: int(os.environ['PAIOS_BRAIN_' + field.upper()])
              for field in ('context_limit', 'max_output_tokens')}
    providers = [{'id': value['provider'], 'display_name': role.replace('_', ' '),
                  'wire_protocol': {'realtime': 'dashscope_realtime', 'tts': 'dashscope_tts'}.get(role, 'chat_completions'),
                  'base_url': value['base_url'],
                  'credential_ref': value['provider']}
                 for role, value in roles.items()]
    routes = []
    if 'realtime' in roles:
        # Import the rendered voice settings after prepare-build applies first-run overrides.
        front = production['voice_frontend']
        for role, ids in [('realtime', ('voice.frontend', 'call.qwen')), ('tts', ('reply.tts',))]:
            if role not in roles:
                continue
            value = roles[role]
            provider = next(provider for provider in providers if provider['id'] == value['provider'])
            voice = production['tts'] if role == 'tts' else front
            provider.update(base_url=voice['endpoint'], region=front['region'], catalog_capability='unavailable',
                            usage_capability='unknown')
            for role_id in ids:
                selected = {**front, **front.get('call', {})} if role_id == 'call.qwen' else voice
                options = {field: selected[field] for field in (
                    ('sample_rate',) if role == 'tts' else ('dialect', 'transcription_model'))}
                routes.append({'id': role_id, 'profile': 'owner', 'provider_ref': value['provider'],
                               'model_id': selected['model'],
                               'parameters': {'voice': selected['voice'], 'extra_body': options},
                               'ordered_fallbacks': [], 'activation_boundary': 'brain_idle'})
    seed = json.loads(Path(__file__).with_name('model-settings-import.example.json').read_text())
    native_roles = seed['roles']
    clients = [role for role in native_roles if role['activation_boundary'] == 'client_restart'
               or role['profile'] == 'executor' and role['id'].startswith('executor.ocr.')]
    routes.extend(clients)
    client_providers = {role['provider_ref'] for role in clients}
    providers.extend(provider for provider in seed['providers']
                     if provider['id'] in client_providers and provider['wire_protocol'] == 'local_onnx')
    for profile, main, selection, boundary in [('owner', 'brain', 'brain', 'brain_idle'),
                                              ('workshop', 'build.workshop',
                                               'workshop_repair' if 'workshop_repair' in roles else 'brain', 'build_idle')]:
        value = roles[selection]
        routes.append({'id': main, 'profile': profile, 'provider_ref': value['provider'],
                       'model_id': value['model'], 'parameters': budget,
                       'ordered_fallbacks': [], 'activation_boundary': boundary})
        for role in ('delegation', 'cron') if profile == 'owner' else ('delegation', 'build.repair'):
            routes.append({'id': role, 'profile': profile, 'inherit_from': main, 'parameters': {},
                           'ordered_fallbacks': [], 'activation_boundary': boundary})
        # Preserve native side-task identities and parameters, without importing any example provider route.
        for role in native_roles:
            if role['profile'] != profile or not (role['id'].startswith('auxiliary.') or role['id'] == 'call.intent'):
                continue
            if role['id'] == 'auxiliary.vision':
                continue
            routes.append({'id': role['id'], 'profile': profile, 'parameters': role['parameters'],
                           'ordered_fallbacks': [], 'activation_boundary': boundary,
                           **({'disabled': True} if role.get('disabled') else {'inherit_from': main})})
        if 'vision' in roles:
            value = roles['vision']
            routes.append({'id': 'auxiliary.vision', 'profile': profile, 'provider_ref': value['provider'],
                           'model_id': value['model'], 'parameters': {},
                           'ordered_fallbacks': [], 'activation_boundary': boundary})
    for role in native_roles:
        if role['profile'] != 'executor' or role['id'].startswith('executor.ocr.'):
            continue
        selection = 'executor_thorough' if role['id'] == 'executor.thorough' else 'executor_fast'
        if selection not in roles:
            continue
        value = roles[selection]
        routes.append({'id': role['id'], 'profile': 'executor', 'provider_ref': value['provider'],
                       'model_id': value['model'], 'parameters': role['parameters'],
                       'ordered_fallbacks': [], 'activation_boundary': 'brain_idle'})
    return {'providers': providers, 'roles': routes}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--keys', type=Path, required=True)
    args = parser.parse_args()
    # The caller pipes this directly to model-settings-project.ts --keys-stdin.
    print(json.dumps({value['provider']: (args.keys / Path(value['key_file']).name).read_text().strip()
                      for value in configured_roles().values()}))
