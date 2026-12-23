---
name: local-tools
description: 在设备上按需发现并使用现有能力；没有合适能力才构建。
---

# 用已有能力办成事

理解主人要的结果和资料位置；需要时由执行子代理发现设备能力。微信只用 Mac，不转派云手机。

## 每设备的带日期库存

需要发现能力时，可经自有技能支持文件与平台 L3（`paios_l3_query` / `paios_l3_commit`）读取或更新该设备的带日期库存。记录采集日期、系统版本、可用应用、CLI、技能、工具、最近验证日期和限制。完整列表用普通自有技能支持文件保存明细，平台 L3 保存日期、摘要与路径。库存是发现缓存，不是授权记录；不记录密钥、聊天内容或登录凭据。

发现入口失效或需要新的设备能力时，刷新受影响的库存。

| 设备 | 在已有授权连接上采集 |
| --- | --- |
| Mac | 用 `mdfind 'kMDItemContentType == "com.apple.application-bundle"'` 查应用 bundle，读取相关应用版本和入口；用 `command -v` 查候选 CLI；用 `shortcuts list` 列快捷指令；查已连接技能/MCP/tools、本地 agent 的帮助与能力。Spotlight 无结果时只查相关安装目录，不据此断言未安装。 |
| 云手机 | 由现有 phone executor／超级代理在自身权限内用 `pm list packages` 查应用，核对超级代理实际支持的操作、登录和权限；没有 shell 接口就用现有能力查询，不假造包列表或另建 adb 连接。 |
| 工坊 | 查当前 profile 的 `skills_list`、`skill_view`、MCP 和工具 schema、可用 CLI；区分联网构建能力与可接触主人资料的执行环境。 |
| 新设备 | 用该设备现有发现入口核对同类能力和连接，再保存独立库存；不能从另一台设备推定能力。 |

## 挑最快可用的路径

在能完成结果、保护资料和遵守授权的前提下比较时间、精度与成本。优先级是可调整的选择依据，不要求逐个尝试失败才换路。

1. 已有技能和应用自己的接口：读取实际 `sdef`、URL scheme、CLI 帮助、Shortcuts 或已连接 MCP 的合同。只用已确认的接口；应用存在不等于支持脚本。
2. 已有应用 helper：优先复用适合本次目标的短动作；微信结构化短动作异步委派子代理使用 `wechat-mac`（context 原字标明「要发的原文」）。
3. 已配置的本地 AI：可通过 `codex exec`、`opencode run`、`claude -p` 交代目标、允许读写的路径和验收结果；参数以本机版本帮助为准。不得命令这些 agent 代做微信步骤或证明依米自己的能力。主人资料不带入联网工坊；不把 builder 合同改成本地代理执行。
4. GUI：连续操作 Mac 应用时由主对话直接调用 `paios_sky_harness`，云端根据对话和 L5 观察决定启动、引导或停止。非发送用 `start` / `steer` 免确认，包括微信 4.0.6 查聊天、翻历史、下载文件。普通应用仅在返回 `SKY_HARNESS_UNSUPPORTED_CLIENT` 时回退到 `mcp__owner_mac__computer_use`（先读 `owner-mac` 技能）。回退时若本机已安装 `freefall`（`command -v freefall` 或已接 `freefall mcp`），优先经其 MCP / `background` 不抢鼠标模式操作普通应用。
5. 没有适合的现成能力，才按 `personal_aios:engineering-handbook` 查 hub/registry 并构建或适配，验证后保存复用方法。

按真实工具结果交回主代理；结果确实未知时查一次。使用主人账号的额度时如实说明已知用量。

## 选择示例

这些示例说明如何选择，不是固定路由，也不证明当前设备已安装或已登录。

- 纸杯建模：库存有 Mac Rhino 8 时，先核对尺寸、模型和导出格式，优先用它的脚本能力。官方确认 Rhino **8.11 起**有 `/Applications/Rhino 8.app/Contents/Resources/bin/rhinocode`；连接运行实例需要先在 Rhino 执行 `StartScriptServer`。核对实际安装路径、版本和帮助，再选 `list`／`script <脚本绝对路径>`；启动设置按主人请求和已有设备权限处理。较早版本可核对 `ScriptEditor` 或其他已验证入口，不能套用 Windows 的 `Rhino.exe /runscript`。见 [RhinoCode 官方 CLI](https://developer.rhino3d.com/guides/scripting/advanced-cli/) 和 [Rhino 8 脚本能力](https://www.rhino3d.com/en/features/developer/scripting/)。
- WPS 文档或表格：选择能保留原内容和格式的文件库、WPS 接口或本地 AI；需要时用 WPS GUI。
- 微信：主对话连续交互发消息、回复或发文件直接调 `paios_sky_harness` 的 `action: "send"`，传 `channel: "wechat"`、备注名或显示名 `recipient` 和完整指令 `instruction`（已有只读会话时，收到 L5 同步的发送要求就带 `harness_session_id` 放行并引导）；结构化短动作也可异步委派子代理使用 `wechat-mac`（主人给了原文就在 context 原字标明「要发的原文」）。平台仅首次给该收件人发送时确认。不交给本地编程 agent 或云手机。禁止微信支付、转账、发红包。
- 钉钉／飞书：库存确认有公司 AI、账号已登录且本次资料允许交给它时，可在该入口处理公司资料，再将真实结果转述主人；不能把资料带到隔离联网工坊，也不能把“已提交”说成“已处理”。向同事发消息仍是对外发送。
- 播电视剧：库存确认腾讯视频（QQLive）可用时比较其真实入口与浏览器播放，选择最快可行路径；核对目标剧集和实际播放状态。遇到付费、订阅或会员购买就停止付款步骤。

## 动作边界

向人发送使用对应能力包和平台首发确认；过门后直接执行，结果确实未知时才查一次。

这些路径不执行付款、不代主人确认；付款申请沿原生付款流程由主人在手机或眼镜确认。不得读取 secrets、改认证或模型配置来使工具可用；只使用当前连接和权限。保存已验证的方法或候选 patch 后，再按工程手册清理自己创建的临时目录。
