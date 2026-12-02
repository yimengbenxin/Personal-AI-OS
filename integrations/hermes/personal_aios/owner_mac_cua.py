"""Carry native cua-driver stdio over the authenticated owner-Mac SSH transport."""
import json
import os
from pathlib import Path
import shlex
import sys

def _prepare_ssh():
    if __package__:
        from .owner_mac import prepare_ssh
        return prepare_ssh
    loaded = sys.modules.get('personal_aios.owner_mac')
    if loaded is not None:
        return loaded.prepare_ssh
    from owner_mac import prepare_ssh
    return prepare_ssh


def command(context, device_id, arguments):
    target = _prepare_ssh()(context, device_id, read_only=True)
    driver = os.environ.get('PAIOS_OWNER_MAC_CUA_DRIVER', '/Applications/CuaDriver.app/Contents/MacOS/cua-driver')
    remote = shlex.join(['env', 'CUA_DRIVER_RS_TELEMETRY_ENABLED=0', driver, *arguments])
    return [*target.command, remote]


if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    argv = command(json.loads(sys.argv[1]), sys.argv[2], sys.argv[3:])
    os.execvp(argv[0], argv)
