"""One stateful MCP runtime over the paired owner-Mac connection module."""
import asyncio, base64, copy, json, os, shlex, stat, time, uuid
from dataclasses import asdict
from pathlib import Path

from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from mcp.types import CallToolResult, ListToolsResult, Tool

from .receipts import POLICIES, exception_result, mcp_result

MAX_COPY = 25 * 1024 * 1024
RECEIPT_SCHEMA = json.loads((Path(__file__).parents[3] / 'contracts/receipt.v1.schema.json').read_text())
COMMON_PROPS = {
    'device_id': {'type': 'string', 'default': ''}, 'context': {'type': 'object'},
    'owner_requested': {'type': 'boolean', 'description': 'Whether the owner explicitly requested this operation.'},
}
TOOL_SPECS = (
    ('exec', 'Run a shell command on the paired owner Mac. Commands are audited; stdin is sent separately.', {
        'command': {'type': 'string'}, 'cwd': {'type': 'string', 'default': ''},
        'timeout': {'type': 'integer', 'default': 60, 'minimum': 1, 'maximum': 300},
        'stdin_data': {'anyOf': [{'type': 'string'}, {'type': 'null'}], 'default': None},
    }, ['command', 'context']),
    ('read', 'Read a text file on the paired owner Mac using native Hermes file operations.', {
        'path': {'type': 'string'}, 'offset': {'type': 'integer', 'default': 1}, 'limit': {'type': 'integer', 'default': 2000},
    }, ['path', 'context']),
    ('write', "Write a text file on the paired owner Mac with the owner's account permissions.", {
        'path': {'type': 'string'}, 'content': {'type': 'string'},
    }, ['path', 'content', 'context']),
    ('fetch', 'Copy a file (at most 25 MB) from the paired owner Mac into this cloud host; returns the cloud path.', {
        'path': {'type': 'string'},
    }, ['path', 'context']),
    ('put', 'Copy a cloud file (at most 25 MB) to an absolute path on the paired owner Mac.', {
        'source': {'type': 'string'}, 'path': {'type': 'string'},
    }, ['source', 'path', 'context']),
)
ALLOWED_KEYS = {name: set(props) | {'context', 'device_id'} for name, _, props, _ in TOOL_SPECS}


def _str(args, key, default=None):
    value = args.get(key, default)
    if not isinstance(value, str):
        raise ValueError(f'{key} must be a string')
    return value


def _int(args, key, default, minimum, maximum=None):
    value = args.get(key, default)
    if type(value) is not int or value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f'{key} out of range')
    return value


class OwnerMacPackage:
    def __init__(self, *, environment=None, file_ops=None, computer=None, runner=None):
        self._env, self._files, self.computer, self.runner = environment, file_ops, computer, runner
        async def listing(context, params):
            return ListToolsResult(tools=await self.list_tools())
        async def calling(context, params):
            return await self.call_tool(params.name, params.arguments or {})
        self.server = Server('owner_mac', on_list_tools=listing, on_call_tool=calling)

    def _environment(self, context, device_id, *, read_only=False):
        env_fn = self._env
        if env_fn is None:
            from integrations.hermes.personal_aios.owner_mac import environment as env_fn
        return env_fn(context, device_id, read_only=True) if read_only else env_fn(context, device_id)

    def _file_ops(self, env):
        factory = self._files
        if factory is None:
            from tools.file_operations import ShellFileOperations as factory
        return factory(env)

    def _computer(self, args, **kwargs):
        fn = self.computer
        if fn is None:
            from integrations.hermes.personal_aios.owner_mac_computer import execute as fn
        return fn(args, **kwargs)

    async def list_tools(self):
        from tools.computer_use.schema import COMPUTER_USE_SCHEMA
        tools = [Tool(name=name, description=desc, outputSchema=RECEIPT_SCHEMA,
                      inputSchema={'type': 'object', 'properties': {**props, **COMMON_PROPS},
                                   'required': req, 'additionalProperties': False})
                 for name, desc, props, req in TOOL_SPECS]
        cua = copy.deepcopy(COMPUTER_USE_SCHEMA['parameters'])
        cua['properties'].pop('effect', None)
        cua['properties'].update(COMMON_PROPS)
        cua['required'] = [k for k in cua.get('required', []) if k != 'effect'] + ['context']
        cua['additionalProperties'] = False
        tools.append(Tool(name='computer_use', inputSchema=cua, outputSchema=RECEIPT_SCHEMA,
                          description='Operate the paired owner Mac through its existing SSH/CUA transport. Read the owner-mac skill first; background only.'))
        return tools

    def _run_ssh_tool(self, name, args):
        context, device_id = args['context'], _str(args, 'device_id', '')
        if name == 'exec':
            command, cwd, timeout = _str(args, 'command'), _str(args, 'cwd', ''), _int(args, 'timeout', 60, 1, 300)
            stdin_data = args.get('stdin_data')
            if stdin_data is not None and not isinstance(stdin_data, str):
                raise ValueError('stdin_data must be a string or null')
            with self._environment(context, device_id) as env:
                return env.execute(command, cwd=cwd, timeout=timeout, bounded_capture=True,
                                   **({'stdin_data': stdin_data} if stdin_data is not None else {}))
        if name == 'read':
            path, offset, limit = _str(args, 'path'), _int(args, 'offset', 1, 1), _int(args, 'limit', 2000, 1)
            with self._environment(context, device_id, read_only=True) as env:
                return asdict(self._file_ops(env).read_file(path, offset=offset, limit=limit))
        if name == 'write':
            path, content = _str(args, 'path'), _str(args, 'content')
            with self._environment(context, device_id) as env:
                return asdict(self._file_ops(env).write_file(path, content))
        if name == 'fetch':
            path = _str(args, 'path')
            with self._environment(context, device_id, read_only=True) as env:
                done = env.execute(f'test -f {shlex.quote(path)} && head -c {MAX_COPY + 1} < {shlex.quote(path)} | base64', timeout=120)
            if done.get('hermes_timed_out') or done['returncode'] in {124, 255, 130}:
                return done
            if done['returncode'] != 0:
                return {'error': done.get('output', '')[-500:] or 'fetch failed'}
            data = base64.b64decode(done['output'])
            if len(data) > MAX_COPY:
                raise ValueError('file larger than 25 MB')
            from hermes_constants import get_hermes_home
            folder = Path(os.environ.get('PAIOS_OWNER_MAC_FILES') or get_hermes_home() / 'cache/owner-mac')
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            for old in folder.iterdir():
                if old.stat().st_mtime < time.time() - 86400:
                    old.unlink(missing_ok=True)
            local = folder / f'{uuid.uuid4().hex[:12]}-{Path(path).name}'
            local.write_bytes(data)
            return {'path': str(local), 'bytes': len(data)}
        source, path = _str(args, 'source'), _str(args, 'path')
        try:
            with open(source, 'rb', opener=lambda p, flags: os.open(p, flags | os.O_NONBLOCK)) as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError('source must be a regular file')
                if info.st_size > MAX_COPY:
                    raise ValueError('file larger than 25 MB')
                data = stream.read(MAX_COPY + 1)
        except (FileNotFoundError, IsADirectoryError, PermissionError) as error:
            raise ValueError('source file cannot be opened') from error
        if len(data) > MAX_COPY:
            raise ValueError('file larger than 25 MB')
        with self._environment(context, device_id) as env:
            done = env.execute(f'base64 -D > {shlex.quote(path)} && stat -f %z {shlex.quote(path)}',
                               stdin_data=base64.b64encode(data).decode(), timeout=120)
        if done.get('hermes_timed_out') or done['returncode'] in {124, 255, 130}:
            return done
        if done['returncode'] != 0 or done['output'].strip() != str(len(data)):
            return {'error': done.get('output', '')[-500:] or 'put failed'}
        return {'path': path, 'bytes': len(data)}

    async def call_tool(self, name, arguments):
        if name not in POLICIES:
            raise ValueError('Unknown owner Mac package tool')
        try:
            if not isinstance(arguments, dict) or 'effect' in arguments:
                raise ValueError('Invalid owner Mac tool arguments')
            if 'owner_requested' in arguments and type(arguments['owner_requested']) is not bool:
                raise ValueError('owner_requested must be boolean')
            args = {key: item for key, item in arguments.items() if key != 'owner_requested'}
            context = args.get('context')
            if not isinstance(context, dict):
                raise ValueError('context must be an object')
            if name in ALLOWED_KEYS and (set(args) - ALLOWED_KEYS[name]):
                raise ValueError('Unexpected owner Mac tool argument')
            if name == 'computer_use':
                if _str(args, 'action') not in POLICIES['computer_use']['effect_by_arg']['$.action']:
                    raise ValueError('Unknown computer_use action')
                if not isinstance(context.get('session_id'), str) or not isinstance(context.get('tool_call_id'), str):
                    raise ValueError('context must include session_id and tool_call_id')
            if self.runner is not None:
                raw = await asyncio.to_thread(self.runner, name, args)
            elif name == 'computer_use':
                raw = await asyncio.to_thread(self._computer, args, session_id=context['session_id'], tool_call_id=context['tool_call_id'])
            else:
                raw = await asyncio.to_thread(self._run_ssh_tool, name, args)
            result = mcp_result(name, args, raw)
        except Exception as error:
            result = exception_result(name, error)
        return CallToolResult.model_validate(result)

    async def run(self):
        async with stdio_server() as (read, write):
            await self.server.run(read, write, self.server.create_initialization_options())


def create_server(**kwargs):
    return OwnerMacPackage(**kwargs)
