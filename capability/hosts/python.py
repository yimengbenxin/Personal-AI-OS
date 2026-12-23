# AI_NATIVE_SPEC
# role: infra
# responsibility: Provide the shared stdio MCP Host runtime for small Python capability packages selected by the deployment loader.
# invariants: Enforces unique namespaced tool registration, binds receipt.v1.schema.json as outputSchema, strips reserved owner_requested hook arguments, and normalizes return values via to_mcp_result.
# forbidden: Do not allow duplicate package tool names, leak owner_requested into tool implementations, or bypass receipt v1 wrapping.
# entry_usage: Run as the shared Python MCP host process or imported by Python capability packages and host tests.
"""One stdio MCP host for small Python packages; the deployment loader chooses its modules."""
import asyncio
import importlib
import json
import logging
import sys
from pathlib import Path

from mcp.server.lowlevel import Server, NotificationOptions
from mcp.server.stdio import stdio_server
from mcp.types import CallToolRequestParams, CallToolResult, ListToolsResult, Tool

from capability.sdk.python.yimi_receipt import to_mcp_result


class Host:
    def __init__(self):
        self.tools = {}
        self.namespace = ''
        self.refresh = lambda: False
        self.session = None
        self.schema = json.loads((Path(__file__).parents[1] / 'contracts/receipt.v1.schema.json').read_text())

    def add(self, name, function, parameters, description):
        name = self.namespace + name
        if name in self.tools:
            raise ValueError('Duplicate package tool')
        self.tools[name] = (function, Tool(name=name, description=description,
            inputSchema=parameters, outputSchema=self.schema))

    def server(self, name='yimi-shared'):
        async def tools(context, params):
            self.refresh()
            self.session = context.session
            return ListToolsResult(tools=[tool for _, tool in self.tools.values()])

        async def call(context, params):
            # Hooks shallow-merge arguments. Consume the reserved judgment before execution.
            arguments = {k: v for k, v in params.arguments.items() if k != 'owner_requested'}
            result = await asyncio.to_thread(self.tools[params.name][0], **arguments)
            return CallToolResult(**(result if 'structuredContent' in result else to_mcp_result(result)))

        if hasattr(Server, 'list_tools'):  # MCP 1.x uses decorators; MCP 2.x accepts callbacks.
            server = Server(name)
            @server.list_tools()
            async def list_tools():
                return (await tools(server.request_context, None)).tools
            @server.call_tool()
            async def call_tool(tool_name, arguments):
                return await call(server.request_context, CallToolRequestParams(name=tool_name, arguments=arguments))
            return server
        return Server(name, on_list_tools=tools, on_call_tool=call)

    async def watch(self):
        while True:
            await asyncio.sleep(1)
            try:
                if self.refresh() and self.session:
                    await self.session.send_tool_list_changed()
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.getLogger(__name__).exception('CAPABILITY_HOST_WATCH_ERROR')


async def main(modules):
    host = Host()
    for module in modules:
        namespace, separator, module_name = module.partition('=')
        host.namespace = namespace + '__' if separator else ''
        module = module_name if separator else namespace
        importlib.import_module(module).register(host)
    server = host.server()
    watcher = asyncio.create_task(host.watch())
    try:
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options(
                notification_options=NotificationOptions(tools_changed=True)))
    finally:
        watcher.cancel()


if __name__ == '__main__':
    asyncio.run(main(sys.argv[1:]))
