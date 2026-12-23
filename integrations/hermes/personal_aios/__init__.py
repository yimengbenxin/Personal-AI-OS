"""Thin Personal-AIOS provider; TS owns tool contracts, Hermes owns loop/history."""
import copy
import json
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen
from agent.memory_provider import MemoryProvider
from .effects import http_error_result, http_error_block
from .ts_packages import legacy_schemas
from . import cron, kanban, self_tools

EXPERIENCE_REVIEW_CONTEXT = """【成功经验的保存门槛】
复用原生后台复盘和 skill_manage，不另建成长回路。判断操作方法是否值得保存时，本产品门槛优先于复盘中“每次都应更新技能／不保存是 missed opportunity”的通用鼓励；不合格时不写 how-to 是正确结果。
只有全部满足才写或更新 how-to：实际结果有工具收据、文件或应用状态等证据；该任务家族的整次运行耗时和工具调用数都有测量，且在预算内；无需主人救援，没有反复试错；发送确认及安全规则完整遵守；首次确认仍按同一主人、稳定收件地址和任务类型复用服务器记录，不另加每条消息确认。Mac 微信纯文本消息的初始参考预算是约120秒、约10次工具调用，覆盖准备、确认和发送；只有结果未知时才读取一次。主人等待确认的时间单独列出，不冒充执行耗时。其他家族预算从实测运行建立，不套微信数值；测量、家族预算或安全证据未知都不能认定成功经验。
合格 how-to 记录准确快路径、实测时间和调用数、验证日期、设备／系统与应用版本及证据范围；这些是方法的验证元数据，不能因原生通用提示不存事故日期而删掉。既有路径后来失败或明显变慢，先标 stale，未经重新合格验证不当作可靠快路径使用。
过慢、未核实、主人救援或反复试错的运行只保存避坑 lesson 到平台记忆或工程手册，不新建或更新成功 how-to；没有可复用教训可不保存。memory 不在当前复盘白名单时，不强行调用它，按工程手册的既有产品 patch 入口保存 lesson。
慢运行中发现的修复立即保存为 unverified candidate／候选 patch，附已验证范围和缺口，并按既有入口提交产品修复；候选不是 how-to，不能宣称已学会可靠快路径。先保存候选再清临时目录，之后只有合格运行才能将它确认为成功方法。修改已有技能仍须先读，产品技能、工坊工具包与普通自有技能各沿原生权限和发布合同。
"""


def internal_loopback(base):
    url = urlsplit(base)
    return url.scheme == "http" and url.hostname in {"127.0.0.1", "::1", "localhost"} and not url.username


def internal_request(base, key_file, path, body, headers, timeout, max_bytes):
    request = Request(base.rstrip("/") + path, data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", **headers,
                 "Authorization": "Bearer " + Path(key_file).read_text().strip()})
    with urlopen(request, **({} if timeout is None else {"timeout": timeout})) as response:
        payload = response.read() if max_bytes is None else response.read(max_bytes + 1)
    if max_bytes is not None and len(payload) > max_bytes:
        raise ValueError("internal_response_budget_exceeded")
    return json.loads(payload or 'null') if max_bytes is None else json.loads(payload)


class PersonalAIOSProvider(MemoryProvider):
    name = "personal_aios"

    def __init__(self):
        from hermes_cli.config import load_config
        config = load_config()
        self.owner_mac_enabled = 'owner_mac' in config.get('mcp_servers', {})
        config = config.get("personal_aios", {})
        self.profile = config.get("profile", "default")
        self.base_url = config.get("internal_base_url", "")
        # One tool RPC may include a cold download and the bounded native vision call.
        self.timeout = float(config.get("timeout_seconds", 600))
        self.key_file = config.get("internal_key_file", "")
        self._schemas = None
        self.capability_tools = frozenset(config.get('capability_tools', []))

    def capability_enabled(self, package):
        """Use the loader's active gateway catalog, including its rollback and single-host filtering."""
        manifest=Path(__file__).resolve().parents[3]/'capability/packages'/package/'plugin.json'
        server=json.loads(manifest.read_text())['extensions']['ai.yimi.capability']['runtime']['server']
        return any(tool.startswith(f'mcp__{server}__') for tool in self.capability_tools)

    def is_available(self):
        return internal_loopback(self.base_url) and Path(self.key_file).is_file()

    def initialize(self, session_id, **kwargs):
        pass

    def prefetch(self, query, *, session_id=""):
        return self._gateway_request('prefetch', {'session_id': session_id, 'input': query})['context']

    def _gateway_request(self, operation, body, **kwargs):
        return self._request('/internal/hermes/gateway/' + quote(self.profile, safe='') + '/' + operation, body, **kwargs)

    def _request(self, path, body=None, max_bytes=1048576):
        if not self.is_available():
            raise ValueError("internal_loopback_configuration_required")
        return internal_request(self.base_url, self.key_file, path, body,
                                {"X-Yimi-Profile": self.profile}, self.timeout, max_bytes)

    def get_tool_schemas(self):
        if self._schemas is None:
            self._schemas = self._request("/internal/hermes/tool-contracts", max_bytes=131072)
        return copy.deepcopy(legacy_schemas(self._schemas, self.capability_tools))

    def handle_tool_call(self, tool_name, args, **kwargs):
        from .call_context import tool_context
        context = tool_context(self)["context"]
        try:
            result = self._request("/internal/hermes/tools/" + quote(tool_name, safe=""), {"context": context, "args": args})
        except HTTPError as exc:
            result = {"status": "rejected", **http_error_result(exc)}
        except (URLError, TimeoutError, ValueError):
            result = {"status": "failed", "error_code": "internal_service_unavailable"}
        if isinstance(result, dict) and result.get("status") in {"rejected", "failed"}:
            result = {**result, "success": False, "error": result["error_code"]}
        return json.dumps(result, ensure_ascii=False)


def register(ctx):
    from .workshop_environment import WorkshopEnvironmentProvider
    ctx.register_terminal_environment_provider(WorkshopEnvironmentProvider())
    from .model_transport import register_source
    register_source()
    rules = (Path(__file__).parent / 'skills/personal-aios-main/SKILL.md').read_text()
    for name, heading in (('reporting', '### 只报告记录支持的事实'), ('owner-input', '### 子代理需要主人介入'), ('spillover', '### Hermes 的 spillover 文件')):
        section = heading + rules.split(heading, 1)[1].split('\n### ', 1)[0]
        ctx.register_system_prompt_section('personal-aios.' + name, section, max_chars=4000)
    provider = PersonalAIOSProvider()
    for schema in provider.get_tool_schemas():
        ctx.register_tool(schema['name'], 'personal_aios', schema,
            lambda args, _name=schema['name'], **kwargs: provider.handle_tool_call(_name, args, **kwargs))
    ctx.register_system_prompt_section('personal-aios.experience-review', EXPERIENCE_REVIEW_CONTEXT)
    self_tools.register(ctx, provider)
    cron.register(ctx, provider)
    from .skill_registry import register as register_skills
    register_skills(ctx)
    kanban.register(ctx, provider)
    from .effects import register as register_effects, register_execution_gate
    register_effects(ctx, provider)
    phone_tools = {"phone_task", "phone_status", "phone_control_link", "phone_start", "phone_restore_apps", "phone_save_apps", "phone_close"}
    def phone_source(tool_name, args, **kwargs):
        if tool_name.removeprefix("mcp__phone__") in phone_tools and not provider.capability_enabled("phone"):
            return {"action": "block", "message": "旧手机直连已停用，请使用 phone 能力包。"}
        return None
    register_execution_gate(ctx, phone_source)
    if __import__('os').environ.get('PAIOS_WORKSHOP_HOST'):
        from .workshop import register as register_workshop, registry_call
        config = __import__('hermes_cli.config', fromlist=['load_config']).load_config().get('personal_aios', {})
        register_workshop(ctx, provider, registry=registry_call if config.get('capability_registry') else None)
    from .spillover import register as register_spillover
    register_spillover(ctx)

from .receipt_source import publish_receipt
from .cron import register as register_cron, reminders
from .model_task_admission import require_new_task, remote_context
from .model_transport import activate, initialize_credentials
from .model_usage import _context
from .self_observe import scrub_value
from .skill_registry import dispatch
from .watch import query_result
from .workshop_capability import draft_files, local_discovery
from .workshop_environment import WorkshopEnvironmentProvider, workshop_ssh_argv
