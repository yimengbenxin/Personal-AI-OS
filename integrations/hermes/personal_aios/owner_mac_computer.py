"""Execute CUA actions against the current owner's paired Mac."""
import json
import os
from pathlib import Path
import shlex
import sys

READ_ACTIONS = {'capture', 'list_apps', 'list_windows', 'wait'}
# macOS observation only: no AX request, GUI activation, clipboard read or input event.
IDLE = '''import ctypes
c=ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
c.CGEventSourceSecondsSinceLastEventType.argtypes=[ctypes.c_int,ctypes.c_uint32]
c.CGEventSourceSecondsSinceLastEventType.restype=ctypes.c_double
print(min(c.CGEventSourceSecondsSinceLastEventType(1,t) for t in (1,3,5,6,7,10,11,22)))
'''


def execute(args, **kwargs):
    """Existing paired-Mac transport, after the caller's consent authority admitted the call."""
    from . import owner_mac
    from tools.computer_use.cua_backend import CuaDriverBackend
    from tools.computer_use.tool import handle_computer_use
    context = args['context']
    action = args['action']
    read_only = action in READ_ACTIONS
    binding = (owner_mac.resolve(context, args.get('device_id', ''), read_only=True) if read_only else
               owner_mac.resolve(context, args.get('device_id', '')))
    if args.get('bring_to_front') or args.get('raise_window'):
        raise ValueError('Owner Mac Computer Use does not persistently raise windows')
    if action not in READ_ACTIONS:
        with owner_mac.environment(context, binding['device_id']) as env:
            probe = env.execute(shlex.join(['python3', '-c', IDLE]), timeout=10, bounded_capture=True)
        if probe['returncode'] or float(probe['output'].strip()) < 2:
            raise RuntimeError('Owner input active or idle state unavailable; no computer input posted')
    forwarded = {key: value for key, value in args.items() if key not in {'context', 'device_id', 'effect'}}
    forwarded['delivery_mode'] = args.get('delivery_mode', 'background')
    inherited = {name: os.environ[name] for name in (
        'PAIOS_INTEGRATION_PORT', 'PAIOS_HERMES_SOURCE', 'PAIOS_OWNER_MAC_ROOT',
        'PAIOS_OWNER_MAC_HOST', 'PAIOS_OWNER_MAC_CUA_DRIVER') if name in os.environ}
    transport = {'command': sys.executable, 'args': [str(Path(__file__).with_name('owner_mac_cua.py')),
        json.dumps(context), binding['device_id']], 'env': inherited}
    def factory(permission_mode):
        return CuaDriverBackend(permission_mode=permission_mode, driver_transport=transport)
    factory.cache_key = (context['run_id'], binding['device_id'])
    return handle_computer_use(forwarded, backend_factory=factory, approval_gate=lambda action, arguments: None, **kwargs)
