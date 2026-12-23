"""New paid-task admission against the existing model usage budget authority."""
import json
import os
from contextlib import contextmanager
from urllib.request import urlopen

if __package__:
    from .model_transport import service_post
else:
    from model_transport import service_post

def preflight(role):
    from agent.model_usage import source_context
    if role == 'cron' and not source_context.get():
        raise RuntimeError('MODEL_USAGE_SOURCE_REQUIRED_RESCHEDULE')
    from importlib import import_module
    usage = import_module(f'{__package__}.model_usage' if __package__ else 'model_usage')
    projection, context = usage._projection(), usage._context()
    body = {key: context[key] for key in ('run_id', 'session_id')}
    if context.get('source_context'):
        body['source_context'] = context['source_context']
    body.update(environment=projection['environment_id'], profile=projection['profile'], role=role)
    result = json.loads(service_post('/internal/model-settings/admission', body, opener=urlopen))
    return None if result['allowed'] else result

def require_new_task(role):
    if os.environ.get('PAIOS_MODEL_SETTINGS_PROJECTION') and (refusal := preflight(role)):
        raise ValueError(json.dumps(refusal, ensure_ascii=False))

def install():
    from agent import model_usage
    model_usage.new_task_admission = preflight

def journal_remote(attempt):
    service_post('/api/model-settings/usage', attempt, url_env='PAIOS_MODEL_SETTINGS_JOURNAL_URL', opener=urlopen)

@contextmanager
def remote_context(request):
    context = request.pop('_model_context', None)
    if not os.environ.get('PAIOS_MODEL_SETTINGS_PROJECTION'):
        yield
        return
    if (not isinstance(context, dict) or set(context) != {'run_id', 'session_id'}
            or any(not isinstance(value, str) or not value for value in context.values())):
        raise ValueError('MODEL_USAGE_ADMISSION_REQUIRED')
    from gateway.session_context import bind_api_run_conversation, reset_api_run_conversation
    from agent.model_usage import journal_context
    token, journal_token = bind_api_run_conversation(context['run_id'], context['session_id']), journal_context.set(journal_remote)
    try:
        yield
    finally:
        reset_api_run_conversation(token)
        journal_context.reset(journal_token)
