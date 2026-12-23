"""Capture the still-running model consumers before the release can stop them."""
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
import hashlib
import json
from pathlib import Path
import subprocess
import uuid


@contextmanager
def _reader_mount(host, release: Path) -> Iterator[list[str]]:
    """Yield Docker mount arguments for the release's reader tree. Propagate Docker command errors."""
    image = host.definition(release)['services']['gateway' + host.suffix]['image']
    volume = 'paios-previous-' + uuid.uuid4().hex
    subprocess.run(['docker', 'volume', 'create', volume], check=True, capture_output=True)
    try:
        subprocess.run(['docker', 'run', '--rm', '--network', 'none', '--pull', 'never',
                        '-v', volume + ':/opt/paios', '--entrypoint', '/bin/true', image],
                       check=True, capture_output=True)
        yield ['-v', volume + ':/opt/paios-previous:ro']
    finally:
        subprocess.run(['docker', 'volume', 'rm', volume], check=True, capture_output=True)


def _result(run, command, *, payload):
    try:
        result = run(command, input=payload, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        # Readers and the migration CLI emit only typed errors and non-secret route differences.
        raise RuntimeError('MODEL_SETTINGS_PREFLIGHT_FAILED: ' + (error.stderr or '').strip()) from None
    return json.loads(result.stdout)


def _changed(before, after, path=''):
    if isinstance(before, dict) and isinstance(after, dict):
        return [item for key in sorted(before.keys() | after.keys())
                for item in _changed(before.get(key), after.get(key), path + '/' + key)]
    if isinstance(before, list) and isinstance(after, list) and len(before) == len(after):
        return [item for index, (old, new) in enumerate(zip(before, after))
                for item in _changed(old, new, path + '/' + str(index))]
    return [path] if before != after else []


def prepare(host, current, candidate, receipt):
    declaration = candidate / 'deploy/cloud/model-settings-migrate.ts'
    if not declaration.is_file():
        return None
    old = host.runner(current)
    prefix = ['exec', '-T', '--user', '10000', '--workdir', '/tmp']
    source = candidate / 'deploy/cloud'

    def capture():
        observed = _result(old, prefix + ['gateway' + host.suffix, 'node', '--input-type=module'],
                           payload=(source / 'model-settings-observe.ts').read_text())
        if observed['consumers'] == 'legacy':
            observed.update(_result(old, prefix + ['hermes' + host.suffix, '/opt/paios-phone/bin/python', '-'],
                                    payload=(source / 'model-settings-observe.py').read_text()))
        return observed

    running = capture()
    definition = host.definition(current)
    mounts = [mount for service in ('gateway', 'hermes')
              for mount in definition['services'][service + host.suffix]['volumes']]
    keys = {profile['key_file'] for profile in running.get('phone', {}).get('profiles', {}).values()}
    for kind in ('voice_frontend', 'tts'):
        value = running['config'].get(kind)
        if value:
            keys.add(value['key_file'])
    with ExitStack() as resources:
        bindings = resources.enter_context(_reader_mount(host, current))
        for key in sorted(keys):
            choices = [mount for mount in mounts if mount['type'] == 'bind'
                       and (key == mount['target'] or key.startswith(mount['target'].rstrip('/') + '/'))]
            if not choices:
                raise RuntimeError('MODEL_SETTINGS_ACTUAL_CREDENTIAL_MOUNT_REQUIRED: ' + key)
            mount = max(choices, key=lambda item: len(item['target']))
            actual = Path(mount['source']) / Path(key).relative_to(mount['target'])
            bindings.extend(['-v', str(actual) + ':' + key + ':ro'])
        command = ['run', '--rm', '--no-deps', '-T', '--pull', 'never', *bindings, 'gateway' + host.suffix,
                   'node', 'deploy/cloud/model-settings-migrate.ts', '--config', '/etc/paios/cloud.json',
                   '--legacy-root', '/opt/paios-previous', '--input-stdin', '--source-commit', host.commit(candidate)]
        run = host.runner(candidate)
        payload = json.dumps(running)
        receipt['model_settings_preflight'] = _result(run, command, payload=payload)
        if running['consumers'] == 'legacy':
            # A later rollback to this release restores these consumers; its receipt lists them against the saved choices.
            consumers = {'previous_release': str(current), **{key: running[key] for key in ('phone', 'ocr', 'config') if key in running}}
            consumers_record(candidate).write_text(json.dumps(consumers, sort_keys=True))

        def apply():
            receipt['model_settings_migration'] = _result(run, command + ['--apply', '--stopped'], payload=payload)

        def verify_before_stop():
            paths = _changed(running, capture())
            if paths:
                raise RuntimeError('MODEL_SETTINGS_RUNNING_SOURCE_CHANGED: ' + json.dumps(paths))
            receipt['model_settings_stop_preflight'] = _result(run, command, payload=payload)

        apply.verify_before_stop = verify_before_stop
        apply.cleanup = resources.pop_all().close
        return apply


def consumers_record(release):
    return Path(release) / '.release/model-settings-rollback-consumers.json'


def check_rollback(host, source, target, receipt):
    """Verify the target's own writer and list, never block on, saved choices its consumers will not use."""
    source, target = Path(source), Path(target)
    if not (source / 'deploy/cloud/model-settings-migrate.ts').is_file():
        return []
    reader = ['gateway' + host.suffix, 'node', 'deploy/cloud/model-settings-migrate.ts',
              '--config', '/etc/paios/cloud.json', '--legacy-root', '/opt/paios-previous', '--verify-only']
    record = json.loads(consumers_record(source).read_text()) if consumers_record(source).is_file() else None
    payload = ''
    if record and record['previous_release'] == str(target):
        reader.append('--consumers-stdin')
        payload = json.dumps({key: value for key, value in record.items() if key != 'previous_release'})
    with _reader_mount(host, target) as bindings:
        command = ['run', '--rm', '--no-deps', '-T', '--pull', 'never', *bindings, *reader]
        receipt['model_settings_rollback'] = _result(host.runner(source), command, payload=payload)
    return receipt['model_settings_rollback'].get('differences', [])


def differences_digest(differences):
    return hashlib.sha256(json.dumps(differences, sort_keys=True, separators=(',', ':')).encode()).hexdigest()[:16]


def _summary(value):
    if not isinstance(value, dict):
        return '无' if value is None else str(value)
    return ' / '.join(str(value[key]) for key in ('model_id', 'voice', 'base_url', 'endpoint') if value.get(key)) \
        or json.dumps(value, ensure_ascii=False, sort_keys=True)


def owner_text(differences):
    rows = ['%s：已保存 %s，回退版本实际使用 %s' % (item['role'], _summary(item['saved']), _summary(item['effective']))
            for item in differences]
    return ('系统消息：回退后以下模型与你保存的设置不同。重新升级时以回退版本实际使用的值为准，'
            '被替换的设置会再通知你。\n' + '\n'.join(rows))


def readopt_text(differences):
    """What a re-upgrade did with the choices saved while N16 ran: replaced, overridden by his N15 writes, or not applied."""
    def row(item):
        name = item.get('role') or item.get('provider')
        if item['change'] == 'replaced':
            return '%s：N16 期间保存的 %s 已替换为回退版本实际使用的 %s' % (name, _summary(item['saved']), _summary(item['running']))
        if item['change'] == 'invalidated':
            return '%s：N16 期间保存的参数 %s 已被你在回退版本里的设置覆盖，不再恢复' % (name, '、'.join(item['parameters']))
        return '%s：批准 %s 不再适用（你改过 %s 的选择），沿用回退版本实际在用的设置' % (name, item['approval'], item['source'])
    return '系统消息：重新升级时，以下设置与你在 N16 期间保存的不同，没有恢复保存的值。\n' + '\n'.join(row(item) for item in differences)


def quarantine_text(objects):
    rows = ['%s %s（版本 %s）：%s %s' % (item['kind'], item['object_id'], item.get('revision'), item['code'], item['paths'])
            for item in objects]
    return ('系统消息：升级时发现以下历史模型设置不符合安全合同，已加密隔离，不影响当前使用的设置；不含任何密钥内容。\n'
            + '\n'.join(rows))
