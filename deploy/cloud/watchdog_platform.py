# AI_NATIVE_SPEC
# role: core
# responsibility: Provide atomic host filesystem primitives, symlink repointing, Docker/Compose helpers, and owner-delivery protocol adapters for release/watchdog.
# invariants: Persists files via 0600 temp files with fsync and directory fsync, and repoints current/previous symlinks atomically within the release root.
# forbidden: Do not perform non-atomic pointer updates, weaken 0600 permissions on state files, or allow symlinks escaping the release root.
# entry_usage: Imported by release_watchdog.py, release_build.py, and watchdog/front-transaction tests.
"""Docker/Compose and existing owner-delivery protocol adapter."""
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

FRONT_SCHEMA = 'paios.front-transaction.v1'
FRONT_MOUNTS = ('/etc/nginx/conf.d/default.conf', '/etc/paios-roaming/paios_roaming_guard.js')


def atomic_json(path, value, mode=0o600):
    atomic_write(path, json.dumps(value, sort_keys=True), mode)


def atomic_write(path, text, mode=0o600):
    temporary = path.with_name(path.name + ".watchdog.tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as stream:
        os.fchmod(stream.fileno(), mode)
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def point(root, name, release):
    """Atomically repoint root/<name> (current or previous) at a release directory below root."""
    root, release = Path(root).resolve(), Path(release).resolve()
    link = root / name
    temporary = root / ("." + name + ".tmp")
    if temporary.is_symlink():
        temporary.unlink()
    os.symlink(os.path.relpath(release, root), temporary)
    temporary.replace(link)
    fd = os.open(root, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class PointerTransitionError(RuntimeError):
    """A release transition must stop without starting a different release."""


def pointer_pair(root):
    return [str((Path(root) / name).resolve(strict=True)) if (Path(root) / name).is_symlink() else None
            for name in ('current', 'previous')]


def pointer_intent(root, *, include_done=False):
    path = Path(root) / '.release-pointers.json'
    if not path.exists():
        return None
    record = json.loads(path.read_text())
    if (record['schema'] != 'paios.release-pointers.v1' or record['root'] != str(Path(root).resolve())
            or record['state'] not in ('intent', 'services', 'done')):
        raise PointerTransitionError('RELEASE_POINTER_PAIR_INVALID')
    return record if include_done or record['state'] != 'done' else None


def finish_pair(root, generation):
    record = pointer_intent(root, include_done=True)
    if record is None or record['generation'] != generation or pointer_pair(root) != record['after']:
        raise PointerTransitionError('RELEASE_POINTER_PAIR_CONFLICT')
    try:
        atomic_json(Path(root) / '.release-pointers.json', {**record, 'state': 'done'})
    except OSError as error:
        raise PointerTransitionError('RELEASE_POINTER_PAIR_UNRESOLVED') from error


def move_pair(root, after, *, context, generation=None):
    """Under release.lock, persist the exact pair before writing; compensate only toward that target."""
    root = Path(root)
    after = [str(Path(path).resolve(strict=True)) if path is not None else None for path in after]
    predecessor = pointer_intent(root, include_done=True)
    record = predecessor if predecessor and predecessor['state'] != 'done' else None
    if record:
        if (record['after'] != after or record['context'] != context
                or generation is not None and record['generation'] != generation):
            raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
    else:
        record = {'schema': 'paios.release-pointers.v1', 'root': str(root.resolve()), 'state': 'intent',
                  'generation': generation or uuid.uuid4().hex, 'before': pointer_pair(root),
                  'after': after, 'context': context}
    path = root / '.release-pointers.json'
    def apply():
        saved = pointer_intent(root, include_done=True)
        if saved and saved['generation'] not in (record['generation'], predecessor['generation'] if predecessor else None):
            raise PointerTransitionError('RELEASE_POINTER_PAIR_CONFLICT')
        actual = pointer_pair(root)
        if actual not in (record['before'], [after[0], record['before'][1]], after):
            raise PointerTransitionError('RELEASE_POINTER_PAIR_CONFLICT')
        # Re-establish intent durability even if its previous rename succeeded but fsync failed.
        atomic_json(path, {**record, 'state': 'intent'})
        for name, target in zip(('current', 'previous'), after):
            if target is not None:
                point(root, name, target)
            elif (root / name).is_symlink():
                (root / name).unlink()
                fd = os.open(root, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
    try:
        try:
            apply()
        except OSError:
            # One forward compensation for the observed uncertain write, never an old-service restart.
            apply()
        state = 'services' if context['operation'] in ('switch', 'stage', 'rollback', 'watchdog') else 'done'
        atomic_json(path, {**record, 'state': state})
    except OSError as error:
        raise PointerTransitionError('RELEASE_POINTER_PAIR_UNRESOLVED') from error
    return record


def engine(path, payload=None):
    connection = http.client.HTTPConnection("localhost", timeout=5)
    connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.sock.settimeout(5)
    connection.sock.connect("/var/run/docker.sock")
    try:
        connection.request("POST" if payload is not None else "GET", path,
                           body=json.dumps(payload) if payload is not None else None,
                           headers={"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status not in (200, 201):
            raise OSError("Docker Engine operation failed")
        body = response.read()
        return json.loads(body) if body else None
    finally:
        connection.close()


def nginx(container, *arguments):
    execution = engine("/containers/" + container + "/exec", {"Cmd": ["nginx", *arguments]})["Id"]
    engine("/exec/" + execution + "/start", {"Detach": False, "Tty": False})
    return engine("/exec/" + execution + "/json")["ExitCode"]


def front_sources(inspection):
    """Bind recovery to the same canonical host files, even when Docker reports a symlink source."""
    sources = {}
    for destination in FRONT_MOUNTS:
        mounts = [mount for mount in inspection['Mounts'] if mount['Destination'] == destination]
        if len(mounts) != 1 or mounts[0].get('Type', 'bind') != 'bind':
            raise ValueError('FRONT_MOUNT_BINDING_REQUIRED')
        source = Path(mounts[0]['Source']).resolve(strict=True)
        if not source.is_file():
            raise ValueError('FRONT_MOUNT_BINDING_REQUIRED')
        sources[destination] = str(source)
    if len(set(sources.values())) != len(FRONT_MOUNTS):
        raise ValueError('FRONT_MOUNT_BINDING_REQUIRED')
    return sources


def front_record(release, attempt=None):
    state = Path(release) / '.release'
    path = state / 'front.json'
    if not path.exists():
        if any((state / name).exists() for name in ('front-before.conf', 'front-before.js')):
            raise ValueError('FRONT_RECOVERY_RECORD_REQUIRED')
        return None
    record = json.loads(path.read_text())
    # Old explicit no-change receipts cannot have written the front; stale detached backups are irrelevant.
    if record.get('schema') is None and record.get('changed') is False:
        return record
    if record.get('schema') != FRONT_SCHEMA:
        raise ValueError('FRONT_RECOVERY_RECORD_REQUIRED')
    if (not isinstance(record.get('attempt'), str) or not record['attempt']
            or record.get('candidate_release') != str(Path(release).resolve(strict=True))
            or not isinstance(record.get('container'), str) or not record['container']
            or any(character in record['container'] for character in '/\n\r')
            or type(record.get('changed')) is not bool
            or record.get('state') not in ('intent', 'installed', 'committed', 'restored', 'unchanged')
            or (record['state'] == 'unchanged') != (not record['changed'])):
        raise ValueError('FRONT_RECOVERY_RECORD_INVALID')
    for name in ('mount_sources', 'preimage'):
        if not isinstance(record.get(name), dict) or set(record[name]) != set(FRONT_MOUNTS):
            raise ValueError('FRONT_RECOVERY_RECORD_INVALID')
    for destination in FRONT_MOUNTS:
        source = record['mount_sources'][destination]
        if not isinstance(source, str) or not Path(source).is_absolute() or str(Path(source).resolve()) != source:
            raise ValueError('FRONT_MOUNT_BINDING_CHANGED')
        base64.b64decode(record['preimage'][destination], validate=True)
    digest = record.get('sha256')
    if (not isinstance(digest, str) or len(digest) != 64 or any(character not in '0123456789abcdef' for character in digest)
            or (record['changed'] and record.get('reviewed_sha256') != digest)):
        raise ValueError('FRONT_RECOVERY_RECORD_INVALID')
    if attempt is not None and record['attempt'] != attempt:
        raise ValueError('FRONT_ATTEMPT_MISMATCH')
    return record


def guard_front_attempt(release):
    """A retry must not turn the last attempt's candidate bytes into a new rollback preimage."""
    release = Path(release).resolve(strict=True)
    own = front_record(release)
    if own and own['changed'] and own.get('state') != 'restored':
        raise ValueError('FRONT_RECOVERY_REQUIRED')
    # The shared release lock also covers other candidates which died before their switch completed.
    for path in release.parent.glob('*/.release/front.json'):
        record = json.loads(path.read_text())
        if record.get('state') in ('intent', 'installed'):
            raise ValueError('FRONT_RECOVERY_REQUIRED')


def write_front(path, content):
    # Docker's file bind mount keeps this inode. Replacing it with an atomic rename leaves nginx on old bytes.
    with Path(path).open('r+b') as stream:
        stream.write(content)
        stream.truncate()
        stream.flush()
        os.fsync(stream.fileno())


def install_front(container, live_config, live_guard, config, guard):
    write_front(live_config, config)
    write_front(live_guard, guard)
    if nginx(container, '-t', '-q'):
        raise RuntimeError('FRONT_CONFIG_INVALID')
    if nginx(container, '-s', 'reload'):
        raise RuntimeError('FRONT_RELOAD_FAILED')


def restore_front(release, attempt=None):
    record = front_record(release, attempt)
    if record is None or not record['changed']:
        return False
    if record['state'] == 'restored':
        return True
    container = record['container']
    inspection = engine('/containers/' + container + '/json')
    if inspection['Id'] != container or front_sources(inspection) != record['mount_sources']:
        raise ValueError('FRONT_MOUNT_BINDING_CHANGED')
    install_front(container, *(Path(record['mount_sources'][key]) for key in FRONT_MOUNTS),
                  *(base64.b64decode(record['preimage'][key], validate=True) for key in FRONT_MOUNTS))
    atomic_json(Path(release) / '.release/front.json', {**record, 'state': 'restored'})
    return True


def commit_front(release, attempt):
    record = front_record(release, attempt)
    if record is None or not record['changed']:
        return False
    if record['state'] not in ('installed', 'committed'):
        raise ValueError('FRONT_RECOVERY_REQUIRED')
    atomic_json(Path(release) / '.release/front.json', {**record, 'state': 'committed'})
    return True


def front_records(releases):
    """Every front record below the releases directory; an unfinished transaction refuses, as a new attempt does."""
    records = []
    for path in sorted(Path(releases).glob('*/.release/front.json')):
        record = front_record(path.parent.parent)
        if record and record.get('state') in ('intent', 'installed'):
            raise ValueError('FRONT_RECOVERY_REQUIRED')
        records.append((path.parent.parent, record))
    return records


def rebind_front_records(records, old, new):
    """The front container moved to new mount sources holding the same bytes. A committed record still restores
    its exact preimage into the live front files, so bind exactly the records of the old (container, sources)."""
    rebound = []
    for release, record in records:
        if (record and record.get('schema') == FRONT_SCHEMA and record['changed'] and record['state'] == 'committed'
                and (record['container'], record['mount_sources']) == old):
            atomic_json(Path(release) / '.release/front.json', {**record, 'container': new[0], 'mount_sources': new[1]})
            rebound.append(str(release))
    return rebound


def copy_front(sources, targets):
    """Byte-identical, same mode and owner, durable; the targets are not mounted yet, so a rename is safe."""
    digest = hashlib.sha256()
    for destination in FRONT_MOUNTS:
        source, target = Path(sources[destination]), Path(targets[destination])
        content, status = source.read_bytes(), source.stat()
        temporary = target.with_name(target.name + '.rebind.tmp')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            stream.flush()
            os.fchown(stream.fileno(), status.st_uid, status.st_gid)
            os.fchmod(stream.fileno(), stat.S_IMODE(status.st_mode))
            os.fsync(stream.fileno())
        temporary.replace(target)
        digest.update(content + b'\0')
    fd = os.open(Path(targets[FRONT_MOUNTS[0]]).parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return digest.hexdigest()


def retire_newer_transport(run, target, source, services):
    """A build from before the model settings authority must not start on an authority generation: remove it
    from the Hermes homes with the newer release's own retirement, so the target composes its own transport.
    Key values are never copied or moved."""
    module = 'integrations/hermes/personal_aios/model_transport.py'
    if (Path(target) / module).exists() or not (Path(source) / module).exists():
        return False
    module = Path(source) / module
    hermes_service = next(name for name in services if name.startswith('hermes'))
    run(['run', '--rm', '--no-deps', '-T', '--pull', 'never', '--user', '10000:10000',
         '--entrypoint', '/opt/hermes/.venv/bin/python', '-v', f'{module}:/opt/paios-retire/model_transport.py:ro',
         hermes_service, '/opt/paios-retire/model_transport.py', 'retire',
         '/opt/data/config.yaml', '/opt/data/workshop/config.yaml'], capture_output=True)
    return True


class Platform:
    def __init__(self, root):
        self.root, self.lock = root, None
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    engine = staticmethod(engine)

    def current_release(self, record):
        link = Path(record["root"]) / "current"
        try:
            return str(link.resolve(strict=True)) if link.is_symlink() else None
        except OSError:
            return None

    def finish_rollback(self, record):
        pending = pointer_intent(record["root"])
        if pending and pending.get("context") == {"operation": "watchdog", "release_id": record["release_id"]}:
            finish_pair(record["root"], pending["generation"])

    def observe(self, record):
        filters = urllib.parse.quote(json.dumps({"label": ["com.docker.compose.project=" + record["project"]]}))
        containers = self.engine("/containers/json?all=1&filters=" + filters)
        snapshot, present_healthy, previous_healthy = {}, True, True
        for item in record["services"]:
            matches = [row for row in containers if row["Labels"].get("com.docker.compose.service") == item["service"]
                       and row["Labels"].get("com.docker.compose.oneoff", "False").lower() == "false"]
            if len(matches) > 1:
                raise ValueError("release unit must have exactly one replica per service")
            if not matches:
                present_healthy = False
                if item["previous"] is not None:
                    previous_healthy = False
                continue
            row = self.engine("/containers/" + matches[0]["Id"] + "/json")
            running = row["State"]["Running"]
            ok = running and row["State"].get("Health", {"Status": "healthy"})["Status"] == "healthy"
            snapshot[item["service"]] = {"id": row["Id"], "image": row["Image"], "restarts": row["RestartCount"], "running": running}
            present_healthy = present_healthy and ok
            if item["previous"] is not None:
                previous_healthy = previous_healthy and ok and row["Image"] == item["previous"]
            else:
                previous_healthy = previous_healthy and not running
        healthy = previous_healthy or present_healthy
        for port_env, default_port, path in (("PAIOS_GATEWAY_PORT", "8787", "/healthz"),
                                             ("PAIOS_INTEGRATION_PORT", "18661", "/health")):
            if not healthy:
                break
            try:
                with self.http.open("http://127.0.0.1:" + os.environ.get(port_env, default_port) + path,
                                    timeout=record["timing"]["probe_timeout_seconds"]) as response:
                    healthy = healthy and response.status == 200
            except (OSError, urllib.error.URLError):
                healthy = False
        return snapshot, healthy

    def save(self, record, state):
        if state['phase'] in ('verifying', 'failed'):
            from release_notice import failure, queue
            path = Path(record['candidate_release']) / '.release/request.json'
            if path.exists():
                spec = json.loads(path.read_text())
                if spec.get('origin'):
                    queue(self.root / 'notices', failure(spec, 'watchdog', state['phase']))
        atomic_json(self.root / (record["release_id"] + ".json"), state)

    def event(self, record, kind, **fields):
        event = {"schema": 1, "event": kind, "release_id": record["release_id"], "at": time.time(), **fields}
        line = json.dumps(event, sort_keys=True) + "\n"
        with (self.root / "events.jsonl").open("a") as stream:
            stream.write(line)
            stream.flush()
            os.fsync(stream.fileno())
        print(line, end="", flush=True)

    def rollback(self, record):
        # The release lock covers the pointer swap AND the Compose switch: the previous release's own tree,
        # env and rendered config become current again, exactly as a manual rollback does.
        front_record(record['candidate_release'], record['release_id'])
        armed = self.root / 'release.json'
        if not armed.exists():
            raise ValueError('WATCHDOG_NOT_ARMED')
        if json.loads(armed.read_text()) != record:
            raise ValueError('WATCHDOG_CONTRACT_SUPERSEDED')
        expected_context = {'operation': 'watchdog', 'release_id': record['release_id']}
        pending = pointer_intent(record['root'])
        if pending is not None and pending.get('context') != expected_context:
            raise PointerTransitionError('RELEASE_POINTER_PAIR_PENDING')
        current = (Path(record['root']) / 'current').resolve(strict=True)
        candidate = Path(record['candidate_release']).resolve(strict=True)
        previous_target = Path(record['previous_release']).resolve(strict=True)
        if current not in (candidate, previous_target):
            raise ValueError('WATCHDOG_CANDIDATE_NOT_CURRENT')
        from types import SimpleNamespace
        from release_migrations import (accepted_commit, boundary_transition, projection, project_rollback,
                                        timeline_contract, timeline_transition, backup_timeline, unit_roles)
        import release_compose
        from release_watchdog import release_files
        boundary_transition(record['candidate_release'], record['previous_release'],
                            accepted_commit(record['candidate_release']))
        previous_services = json.loads(Path(record['previous_compose']).read_text())['services']
        release_compose.check_rollback_images(record['previous_release'], previous_services)
        previous_units = list(unit_roles(record['previous_release'], previous_services))
        profiles = record['profiles']
        environment = {key: value for key, value in os.environ.items() if not key.startswith('PAIOS_')}
        def runner(selected):
            prefix = release_compose.command(selected, record['project'], profiles, executable=('docker-compose',))
            return lambda args, **options: subprocess.run(prefix + args, check=True, env=environment, **options)
        host = SimpleNamespace(config={'profiles': profiles}, suffix='-staging' if record['profile'] == 'staging' else '',
                               release=lambda name: (Path(record['root']) / name).resolve(strict=True),
                               runner=runner, definition=lambda selected: json.loads(runner(selected)(
                                   ['config', '--format', 'json'], capture_output=True, text=True).stdout))
        candidate_run = runner(record['candidate_release'])
        candidate_services = {item['service']: {} for item in record['services']}
        if current == candidate:
            if timeline_contract(record['candidate_release']) or timeline_contract(record['previous_release']) or projection(record['candidate_release']):
                timeline = timeline_transition(host, record['candidate_release'], record['previous_release'])
                receipt = {}
                stopped = False
                try:
                    from release_model_settings import check_rollback
                    check_rollback(host, record['candidate_release'], record['previous_release'], receipt)
                    stopped = True
                    release_compose.stop_writers(host, candidate_run, stop_transport=False, release=record['candidate_release'])
                    backup_timeline(host, record['candidate_release'], record['previous_release'], timeline, receipt)
                    project_rollback(host, record['candidate_release'], record['previous_release'], receipt)
                except BaseException:
                    if stopped and not (timeline and timeline['source_upgrades'] and not receipt.get('timeline_backup')):
                        candidate_units = list(unit_roles(record['candidate_release'],
                                                          host.definition(record['candidate_release'])['services'], suffix=host.suffix))
                        candidate_run(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', *candidate_units], capture_output=True)
                    raise
                finally:
                    atomic_json(Path(record['candidate_release']) / '.release/watchdog-memory-projection.json', receipt)
            else:
                release_compose.stop_writers(host, candidate_run, stop_transport=False,
                                             release=record['candidate_release'], services=candidate_services)
        restore_front(record["candidate_release"], record['release_id'])
        if current == candidate or pending is not None or pointer_pair(record['root']) != [str(previous_target), str(candidate)]:
            move_pair(record['root'], [record['previous_release'], record['candidate_release']],
                      context=expected_context, generation=pending['generation'] if pending else None)
        release_compose.retire_removed_units(
            host,
            Path(record['candidate_release']),
            Path(record['previous_release']),
            candidate_run,
            source_services=candidate_services,
            target_services=previous_services,
        )
        files = release_files(record["previous_release"])
        compose = ["docker-compose", "-p", record["project"], "--project-directory", str(Path(files["compose"]).parent),
                   "--env-file", files["env_file"], "--env-file", files["public_env_file"], "-f", record["previous_compose"],
                   *[arg for profile in profiles for arg in ("--profile", profile)]]
        retire_newer_transport(lambda args, **options: subprocess.run(compose + args, check=True, env=environment, **options),
                               record["previous_release"], record["candidate_release"], previous_units)
        command = compose + ["up", "-d", "--no-deps", "--no-build", "--pull", "never", *previous_units]
        # Replace Python and invoke Compose directly, so only Compose remains resident for the image switch.
        # The platform restart policy resumes verification after Compose exits, even on failure.
        os.set_inheritable(self.lock.fileno(), True)
        os.execvpe(command[0], command, environment)

    def notify(self, record, state):
        if not record.get("owner"):
            self.event(record, "rollback_healthy")
            return
        release = record["release_id"]
        text = "系统消息：版本 " + release + " 持续异常，已自动回退到上一健康版本，并通过健康检查。"
        projection = Path(record["candidate_release"]) / ".release/watchdog-memory-projection.json"
        differences = (json.loads(projection.read_text()).get("model_settings_rollback", {}).get("differences", [])
                       if projection.is_file() else [])
        if differences:
            from release_model_settings import owner_text
            text += "\n" + owner_text(differences).removeprefix("系统消息：")
        images = {}
        for item in record["services"]:
            if item.get("previous"):
                images.setdefault(item["variable"], item)
        body = {**record["owner"], "id": "release-rollback:" + release, "text": text,
                "captured_at": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(state["attempted_at"])),
                "system_event": {"type": "release_rollback", "release_id": release, "reason": state["reason"],
                                 "images": list(images.values()), **({"model_differences": differences} if differences else {})}}
        token = Path("/run/secrets/hermes-internal.key").read_text().strip()
        request = urllib.request.Request("http://127.0.0.1:" + os.environ.get("PAIOS_INTEGRATION_PORT", "18661") +
                                         "/internal/hermes/scheduled-delivery", data=json.dumps(body).encode(),
                                         headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        with self.http.open(request, timeout=20) as response:
            receipt = json.load(response)
            if receipt.get("status") != "delivered" or receipt.get("system_event_id") != body["id"]:
                raise ValueError("system notice was not accepted")
        self.event(record, "rollback_healthy_notified")
