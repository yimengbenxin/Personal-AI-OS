"""Read the running Hermes phone producer; never import its live executor or reveal keys."""
import ast
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import yaml


def require(value, code):
    if not value:
        raise RuntimeError('MODEL_SETTINGS_OBSERVE_' + code)


def nonsecret(value):
    if isinstance(value, dict):
        for key, item in value.items():
            name = ''.join(char.lower() for char in key if char.isalpha())
            require(name not in {'apikey', 'xapikey', 'authorization', 'password', 'token', 'accesstoken', 'secret', 'clientsecret'}, 'SECRET_FIELD')
            nonsecret(item)
    elif isinstance(value, list):
        for item in value:
            nonsecret(item)


def installed_ocr(executor):
    import rapidocr
    source_file = executor / 'payment_guard.py'
    tree = ast.parse(source_file.read_text())
    factory = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_screen_nodes')
    assignments = [node for node in ast.walk(factory) if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'models' for target in node.targets)]
    expression = ast.parse('Path(rapidocr.__file__).parent / "models"', mode='eval').body
    require(any(ast.dump(node.value) == ast.dump(expression) for node in assignments), 'OCR_FACTORY_UNSUPPORTED')
    calls = [node for node in ast.walk(factory) if isinstance(node, ast.Call)
             and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name)
             and node.func.value.id == 'rapidocr' and node.func.attr == 'RapidOCR']
    require(len(calls) == 1, 'OCR_FACTORY_UNSUPPORTED')
    params = next(item.value for item in calls[0].keywords if item.arg == 'params')
    require(isinstance(params, ast.Dict), 'OCR_FACTORY_UNSUPPORTED')
    result = {}
    for key, value in zip(params.keys, params.values):
        require(isinstance(key, ast.Constant) and key.value in {'Det.model_path', 'Cls.model_path', 'Rec.model_path'}, 'OCR_FACTORY_UNSUPPORTED')
        require(isinstance(value, ast.Call) and isinstance(value.func, ast.Name) and value.func.id == 'str'
                and len(value.args) == 1, 'OCR_FACTORY_UNSUPPORTED')
        path = value.args[0]
        require(isinstance(path, ast.BinOp) and isinstance(path.op, ast.Div) and isinstance(path.left, ast.Name)
                and path.left.id == 'models' and isinstance(path.right, ast.Constant), 'OCR_FACTORY_UNSUPPORTED')
        name = path.right.value
        require(isinstance(name, str) and Path(name).name == name, 'OCR_FACTORY_UNSUPPORTED')
        artifact = Path(rapidocr.__file__).parent / 'models' / name
        require(artifact.is_file() and artifact.stat().st_size > 0, 'OCR_ARTIFACT_MISSING')
        result[key.value[:3].lower()] = {'model_id': name, 'path': str(artifact), 'size': artifact.stat().st_size}
    require(set(result) == {'det', 'cls', 'rec'}, 'OCR_FACTORY_UNSUPPORTED')
    return {'source_file': str(source_file), 'models': result}


def observe():
    home = Path(os.environ.get('HERMES_HOME', '/opt/data'))
    config = yaml.safe_load((home / 'config.yaml').read_text())
    phone = config['mcp_servers']['phone']
    environment = phone['env']
    require(not any(name.endswith('_API_KEY') for name in environment), 'PHONE_INLINE_CREDENTIAL')
    selected = Path(environment['PAIOS_MOBILERUN_CONFIG'])
    require(selected.is_absolute() and selected.is_file(), 'PHONE_CONFIG_REQUIRED')
    raw = selected.read_bytes()
    document = yaml.safe_load(raw)
    nonsecret(document['llm_profiles'])
    executor = Path(os.environ.get('PAIOS_APP_ROOT', '/opt/paios')) / 'integrations/connectors/phone_executor'
    from mobilerun.config_manager import ConfigLoader
    with TemporaryDirectory(prefix='paios-phone-observe-') as temporary, redirect_stdout(io.StringIO()):
        copied = Path(temporary) / 'config.yaml'
        copied.write_bytes(raw)
        loaded = ConfigLoader.load(str(copied))
    profiles = {}
    allowed = {'api_key_file_env', 'session_affinity_header', 'additional_kwargs',
               'is_chat_model', 'is_function_calling_model', 'max_tokens', 'context_window', 'timeout', 'max_retries'}
    for name, profile in loaded.llm_profiles.items():
        require(set(profile.kwargs) <= allowed, 'PHONE_KWARGS_UNSUPPORTED')
        require(profile.model and (profile.api_base or profile.base_url), 'PHONE_ROUTE_REQUIRED')
        variable = profile.kwargs.get('api_key_file_env')
        if not variable and profile.provider == 'DeepSeek':
            producer = (executor / 'server.py').read_text()
            require('key_file = os.environ.get("PAIOS_DEEPSEEK_KEY_FILE")' in producer
                    and 'os.environ["DEEPSEEK_API_KEY"] = Path(key_file).read_text().strip()' in producer
                    and not os.environ.get('DEEPSEEK_API_KEY'), 'PHONE_KEY_SOURCE_UNPROVEN')
            variable = 'PAIOS_DEEPSEEK_KEY_FILE'
        require(variable and variable.endswith('_KEY_FILE'), 'PHONE_KEY_REFERENCE_REQUIRED')
        key_file = environment.get(variable, os.environ.get(variable))
        require(key_file and Path(key_file).is_absolute() and Path(key_file).is_file(), 'PHONE_KEY_REFERENCE_REQUIRED')
        profiles[name] = {'provider': profile.provider, 'model': profile.model, 'base_url': profile.api_base or profile.base_url,
                          'temperature': profile.temperature, 'kwargs': profile.kwargs, 'key_file': key_file}
    require(selected.read_bytes() == raw, 'PHONE_SOURCE_CHANGED')
    result = {'phone': {'source_file': str(selected), 'profiles': profiles,
                        'environment': {key: value for key, value in environment.items() if key.endswith('_KEY_FILE')}},
              'ocr': installed_ocr(executor)}
    nonsecret(result)
    return result


try:
    with redirect_stdout(io.StringIO()):
        result = observe()
    print(json.dumps(result))
except Exception as error:
    code = str(error) if isinstance(error, RuntimeError) and str(error).startswith('MODEL_SETTINGS_OBSERVE_') else 'MODEL_SETTINGS_OBSERVE_FAILED'
    print(code, file=sys.stderr)
    raise SystemExit(1) from None
