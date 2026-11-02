"""Retain enabled package selections; the deleted registry history is replaced by one recovery pin per enabled version."""
import hashlib
import json
import os
from pathlib import Path

from data_reset_policy import RESET_ID, digest, require


def selections(owner):
    """Selection storage hashes JSON; CapabilityRegistry hashes the raw principal string."""
    directory = Path(owner)/'central-storage/capability-packages'
    if not directory.exists():
        return
    for path in sorted(directory.iterdir()):
        require(path.is_file() and not path.is_symlink(), 'RESET_PACKAGE_SELECTION_UNSAFE')
        state = json.loads(path.read_bytes())
        require(isinstance(state['principal'], str) and digest(state['principal']) == path.name
                and isinstance(state['versions'], list), 'RESET_PACKAGE_SELECTION_INVALID')
        key = hashlib.sha256(state['principal'].encode()).hexdigest()
        yield key, state


def pins(state):
    return [{'id':digest([RESET_ID,version['name'],version['digest']]),'name':version['name'],'before':None,
             'after':version,'reverted':False,'reason':RESET_ID,'state':'applied','principal':state['principal']}
            for version in state['versions']]


def publish(owner, target, history):
    from data_reset_manifest import save
    save(target, history)
    if os.geteuid() == 0:
        info = Path(owner).stat()
        os.chown(target.parent, info.st_uid, info.st_gid)
        os.chown(target, info.st_uid, info.st_gid)


def seed(owner):
    registry = Path(owner)/'central-storage/capability-registry'
    for key,state in selections(owner):
        value = pins(state)
        if value:
            publish(owner, registry/(key+'.json'), value)


def verify(owner):
    registry = Path(owner)/'central-storage/capability-registry'
    for key,state in selections(owner):
        value = pins(state)
        if value:
            target = registry/(key+'.json')
            require(target.exists() and json.loads(target.read_bytes()) == value, 'RESET_PACKAGE_PINS_MISSING')
