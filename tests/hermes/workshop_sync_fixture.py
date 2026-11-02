"""Capture the real workshop uploader at its SSH archive boundary."""
import hashlib
import tarfile
from threading import Lock
from types import MethodType


def capture_uploads(uploaded):
    def checked(self, command, *, stdin=None, timeout=30):
        if stdin is not None:
            with tarfile.open(fileobj=stdin) as archive:
                uploaded.update({item.name: archive.extractfile(item).read() for item in archive})
        if 'sha256sum' in command:
            if not uploaded:
                return b'MISSING\0'
            return b''.join((hashlib.sha256(body).hexdigest() + '  skills/' + name + '\0').encode()
                            for name, body in uploaded.items())
        return b''
    return checked


def sync_workshop():
    from integrations.hermes.personal_aios.workshop_environment import WorkshopEnvironment
    env = object.__new__(WorkshopEnvironment)
    env.home, env.scope_id, env.sync_lock = '/tmp/hermes-workshop-fixture', 'fixture', Lock()
    uploaded = {}
    env._checked = MethodType(capture_uploads(uploaded), env)
    env._sync_skills()
    return uploaded
