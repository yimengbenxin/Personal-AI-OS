# Personal-AI-OS 0.1.8

这一版统一了实时全双工语音通话管线，整理了后台任务与提醒的持久存储，并完善了桌面、手机、手表与眼镜四端在日常使用中的衔接。

实时通话方面，Qwen 与 GPT Live 接入同一套全双工通话流程，补强了语音降噪与抗干扰处理，并优化了通话期间打断与后台结果追加的衔接；未核实说话人仍受权限隔离，不会触发私人数据读取或外部操作。

动作确认收口为单一入口门禁：仅首次给某人发消息、每笔付款和明确叫车意图进入入口确认，过门后不再重复弹窗，执行现场仍保留收件人与付款金额核对。微信原生发送升级为优先按窗口辅助元素定位并隔离附件目录，兼容新版微信 4.0 桌面端。米家能力包修复了 30 天凭证静默续期与接口出站白名单问题。

服务端将运行绑定、终态、取消意图与冷数据统一收敛进 SQLite 工作记录表与只读快照入口，同时完善了定时提醒持久化与投递重试队列、原生工坊隔离执行以及单机受管发布形态。桌面端支持持续图形界面操作路由与 ACP 代理会话，Mac 端修复了菜单栏无窗启动、退出清理与二维码渲染；iPhone 与手表同步了骑行状态和高德地图拉起导航，眼镜端修复了权限与音频缓冲稳定性问题。

许可协议方面，自 2026 年 12 月 20 日许可更新起，项目维护者有权重新授权的自有内容采用自定义许可 **AGPL 3.0-NoClaude-NOTICE（修订 3.0）**（详见 `LICENSE` 与 `NOTICE`）；旧版 Apache-2.0 授权、已有外部贡献及米家 MCP（GPL-3.0-or-later）等单独标注的组件继续沿用原有许可。升级前请保留时间线与数据库备份，并协调更新服务端与各客户端。

Personal AI OS 0.1.8 unifies the real-time full-duplex voice call pipeline across Qwen and GPT Live with improved speech denoising, cleaner barge-in handling, and in-call background reply merging while keeping unverified speakers isolated. Outward action approval consolidates around a single entry gate (first send per recipient, every payment, and explicit ride intent) while preserving on-screen recipient and payment-amount verification. Native WeChat sending adopts AX-first window matching and isolated attachment staging for WeChat 4.0 desktop, and the Mi Home package fixes 30-day `passToken` silent renewal and API egress. On the server side, run bindings, terminal outcomes, cancellation intents, and cold payloads are unified under SQLite `work_records` with a shared read-only snapshot authority, alongside persistent reminders, delivery outbox retries, native workshop isolation, and single-host managed release parity. Client updates add continuous Mac GUI routing and ACP harness support, Mac menu-bar/QR fixes, Apple Watch ride status synchronization with AMap handoff from iPhone, and glasses stability and audio-buffer fixes. Project-owned portions covered by the maintainer license update now use the custom **AGPL 3.0-NoClaude-NOTICE (revision 3.0)** license (non-retroactive; prior Apache-2.0 grants, pre-existing external contributions, and separately licensed components such as the GPL-3.0-or-later Mi Home MCP service retain their original terms — see `LICENSE` and `NOTICE`). Keep a backup before upgrading and update the server and clients together.

# Personal-AI-OS 0.1.7

这一版里，打断依米说话后，已经取消的语音不会接着播。语音线路重连会保留这通电话。实时通话使用 Qwen 语音模型，长回答按顺序分段朗读。通话和语音付款的声纹按所用麦克风判断，没核实的声音只能进入受限通话。

后台任务结束后，依米可以把结果送回聊天。活动卡会按收到的结果更新，送达状态还不明确时会保留提示。定时任务的修改也会区分已排队、已处理和错过执行。手表上的静默任务结束后会正常收尾。

iPhone 和 Mac 上的确认卡会跟随服务端状态。支持 Touch ID 的配对 Mac 可以确认受支持的操作。微信发送会核对收件人，按原文发送的请求会保留原文。骑行和叫车请求在手机确认前会显示等待状态。符合条件的手机任务可以参考已核实成功的操作路径，使用时会核对应用版本和当前页面。

依米可以用高德查地点、路线和天气，用飞猪查出行选项，并把官方预订链接交给你。会议中可以在 iPhone 上确认要用的 Keynote 文件。依米读取指定文稿，按确认过的修改生成审阅副本，原文稿会保留。

模型设置可以按服务商选择配置好的模型和实时语音。升级前请保留时间线备份，并一起更新服务端、iPhone、Mac 和手表。时间线仍使用 v3 格式。

Personal AI OS 0.1.7 makes interruptions stop playback cleanly: queued speech from a cancelled answer is dropped, a voice-line reconnect keeps the call, and long answers are read in order. Realtime calls use Qwen's voice model. Call and voice-payment identity is judged per microphone, and unverified speech stays in a restricted call. Background tasks can report their results back to the chat after the first reply ends, activity cards follow the received outcome, and scheduled-task changes show whether they were queued, processed or missed. Confirmation cards on iPhone and Mac follow the server state, and a paired Mac with Touch ID can confirm supported actions. WeChat sends check the recipient and keep verbatim text. Amap answers place, route and weather questions; FlyAI finds travel options and hands over official booking links. In meetings you can pick the Keynote file on the iPhone, and approved text edits produce a review copy while the original stays untouched. Before upgrading, keep a timeline backup and update the server, iPhone, Mac and Watch together; the timeline format stays at v3.

# Personal-AI-OS 0.1.6

让每个人都有自己的依米：一个私人助理，住在自己掌控的服务器上，用自己选的模型，在手机、手表、眼镜和 Mac 之间跟着使用者走。这一版把通话记录放回了聊天，手表绑定改为跟着 iPhone 配对走，手机和 Mac 上能改的模型设置也更多了；任务结果、失败回报和归档存储也一并做了整理。升级时需要协调 iPhone、Mac 和手表客户端一起更新，并保留升级前的备份。

手机和 Mac 的聊天里，转写按通话归在一起，标明来源和时长；通话中如果插进一条文字消息，同一通电话可以分成前后相接的两段。服务端的通话记录一到，就替换对应的本地字幕，不会再出现本地和服务端各一份的重复话轮。Mac 会先恢复已配对的聊天缓存，连接过程不会再用一个空白视图把它盖掉；缓存读取出错时会直接提示。手表的授权改为挂在持久的 iPhone 配对上，单是换一个实时会话，不会让手表绑定失效。

在手机和 Mac 的模型设置里，可以添加服务商，调整高级语音参数、向量维度和各服务商专属的请求参数，还可以选用已安装的唤醒模型和手机 OCR 模型。选择不会触发模型文件下载；通话中更换唤醒检测器，要等这通电话结束才生效。已保存的模型设置如果不安全，可以被隔离，设置页会单独显示存储审计提示。手机执行器、实时语音和朗读，都从模型设置的权威来源读取当前选择。

通话中事件循环短暂卡一下，不再自动重置语音检测，也就不会因此截掉下一句话；云端配置关掉了接通时的固定开场问候。手机不可用、收不到拍照请求，数字人视频通路不可用，或者微信传输失败时，都会返回明确的结果。任务已完成、回复已开启且文本有效时，即使工具记录的证明格式变了，回复也能送达；旧任务的回复有送达时限，不会无限重试；旧任务没有可用的原生绑定时，活动卡可以按持久保存的终止状态收尾，但仍在运行或暂时联系不上的子任务，不会被直接判为完成。

普通对话或配对响应里多出字段，或者部分活动卡、手表和通话的展示值有变化时，客户端可以继续处理自己认识的内容。这种放宽是有边界的：身份和格式检查照旧，付款消息保持原有的精确合同，付款、发送和花钱类工具的输入仍然拒收多余参数。服务商提供的模型用量按每次尝试保留；记录失败不会挡住模型调用，预算暂停照样生效。归档新增了记录存储和冷存储分层，存储预算会统计字节、inode 和文件名的增长。

升级时请协调 iPhone、Mac 和手表一起更新：终端消息合同升到了 v5，旧客户端可能拒收或漏掉新的通话记录信息。时间线存储从 v1/v2 单向升级到 v3，发布流程会先停止写入、做好备份，再迁移；不兼容的旧版本读不了 v3，只把程序回退并不能恢复数据，所以请保留升级前的备份。会话折叠在本版仍然关闭。模型文件和第三方 SDK 需要另行准备。

Personal AI OS 0.1.6 groups call transcripts by call in the phone and Mac chats, showing source and duration, and replaces matching local captions with the server's call records instead of showing both. The Mac restores its paired chat cache before connection activity can overwrite it with an empty view. Watch authorization now rests on the durable iPhone pairing, so rotating a realtime session no longer invalidates it on its own. Phone and Mac model settings can add providers, edit advanced voice, embedding-dimension and provider-specific parameters, and select installed wake and phone OCR models without downloading anything. A brief event-loop stall no longer automatically resets call voice detection. When the phone is unavailable for a camera request, the avatar video route is unavailable, or WeChat transport fails, you now get an explicit result. A completed task with an opened reply and valid text can still be delivered when the tool-transcript proof changes shape, and old replies have a delivery age limit. When ordinary conversation or pairing responses gain fields, or selected activity, Watch and call display fields gain new values, clients keep processing what they recognize, while identity checks, payment messages and payment, send and spend tool inputs stay strict. Archives gain record storage and cold tiering. Before upgrading, coordinate the iPhone, Mac and Watch client updates for terminal message contract v5, and keep a pre-upgrade backup: the timeline store moves one way from v1/v2 to v3, and an incompatible older release cannot read it. Session folding stays off. Model files and third-party SDKs are obtained separately.

# Personal-AI-OS 0.1.5

让每个人都有自己的依米：部署在自己的服务器上，连接自己选择的模型、数据和设备。这一版里，依米可以换用部署者自备的本地模型；新增了可选的会议助手服务端能力和 Keynote 编辑协议；对外发送的许可细化到收件人和消息类别。从这一版起，版本号跟随项目自身的发布序列，0.0.2 之后直接是 0.1.5。

模型设置新增本地模型目录。语音识别、语音活动检测、声纹、唤醒词和向量模型可以通过签名请求切换，也可以退回上一个模型。语音类模型要重启服务后才加载；换声纹模型后要重新录入和校准；换唤醒词模型时，原有的唤醒词和通话中断词必须保留；向量模型要先建好新索引再切换；人脸模型不在这里切换。模型文件和运行环境由部署者自备，目录本身不下载、也不安装模型。

改模型配置或换密钥后，服务会保留切换仍需要的旧密钥，直到确认新设置已启用。估算费用时，能区分缓存写入是按普通输入计价还是单独计价；缺少计量或价格时，费用仍标为未知。如果主脑配有有序后备路由，而通话分类 `call.intent` 的后备链为空，可以用新增的命令把这条后备路由补给它。

新增可选的会议服务端能力包和 Keynote 编辑协议。它用于读取指定本地 Keynote 的当前页和文字，再结合会上的话、眼镜画面和投影片，定位到唯一对应的文字元素。实际读写还需要实现该协议的 Mac 执行端，本版所附的 Mac 源码尚未提供。修改只限替换文字和追加段落，每条修改都绑定原页面、原文和预览。第一次修改需要确认，确认后会对同一文件、同一台电脑和允许的操作类型建立最长两小时的会话许可。结果不明时，先查询原来那次操作，核对修改前后的文字回读。会议媒体只用于这场会议，不进入日常的人物与情绪记录。

对外发送的许可按解析出的收件人和消息类别（文本、文件、添加或移除反应等）来认。微信收件人必须在通讯录里唯一匹配；按名称匹配有歧义或查不到时，就不发送。升级迁移会把能无歧义识别的旧许可加入新的许可空间，旧记录照常保留；分不清文本与附件的旧通用许可，以及收件人不明确的许可，会留在未迁移清单里，需要重新确认。需要确认的操作中断后恢复，或者写操作结果不明时，先核查原来那次操作，不会自动重做。手机任务遇到来源无法核实的付款记录，会先核对原订单再继续。

手机聊天默认显示最新 150 行，每次往前展开 100 行；超长消息先显示开头，可以打开全文。随身模式下，眼镜的空闲画面会显示一条最多 48 字符、两行的短回复；眼镜与其他客户端使用同一张获授权的 AI 生成虚构默认头像；公开源码将随身回复界面的头像文件替换为中性的矢量占位图。Mac 离线时也能解除配对。服务端执行可选的历史隔离后，手机、手表、Mac 和眼镜收到可信的新历史代次，就会清掉旧的本地历史，所以四端要一起升级。

依米的说话偏好可以在语气、表达和习惯里选择，最多 1500 字符，可以恢复上一版。执行结果会合并重复的事实，每次最多展示 12 项。声纹阈值按采集通道逐步上调，重启或调低配置都不会让它自动降低；通话里没核实的声音，不会因为这通电话是已配对用户发起的，就算作已核实。部署时区从 `PAIOS_TIME_ZONE`、产品配置或宿主机时区解析，然后固定下来。感谢 Chirag Jangir（#15）和 Pralav Singh（#16）的贡献。

Personal AI OS 0.1.5 adds a local model catalog to model settings. Speech recognition, voice activity detection, voiceprint, wake-word and embedding models are switched through signed requests; speech models load after a service restart, a voiceprint change requires re-enrollment and calibration, and the deployer supplies model files and runtimes. An optional meeting package adds server orchestration and a Keynote editing protocol. It limits planned edits to replacing text and appending paragraphs, and asks for confirmation before the first edit, which then opens a session grant of up to two hours. Actual reads and writes require a Mac executor that implements this protocol; the included Mac source does not yet provide one. Send consent is now keyed to the resolved recipient and message category; the migration keeps legacy records and leaves ambiguous grants for re-confirmation. Interrupted confirmations and writes with unknown outcomes are checked against the original operation instead of being repeated automatically. The phone chat loads history lazily, the glasses show short replies in companion mode, and clients clear old local history after receiving a trusted new history epoch. A new command can give `call.intent` the brain's ordered fallbacks when its own fallback chain is empty, and the deployment time zone is resolved and fixed when the configuration is rendered. Version numbers now follow the project's release sequence, so 0.1.5 comes directly after 0.0.2. See the README and the release page for upgrade steps.

# Personal-AI-OS 0.0.2

让每个人都有自己的依米：部署在自己的服务器上，连接自己选择的模型、数据和设备。这一版把依米会做的事整理成统一的能力包。

米家、手机任务、消息、微信、桌面、Mac 和内置工具都以能力包接入，每个包可以单独启用和回退（单机外设还需启用对应开关），确认和执行回执各走同一份合同。能力包是本项目在 Hermes 之上的一层，不改动上游。查找技能和 MCP 服务、检查包的合同、登记和回退，都在同一个工坊里完成。

模型设置只有一个权威来源：单机部署第一次启动时从 `.env` 导入主脑、视觉和工坊的配置，之后沿用已保存的设置和凭据，改动在客户端的“模型与密钥”页面进行。启动命令需要在 Linux 部署主机上以 root 身份执行，工坊使用独立的 1 GiB ext4 容量卷。模型用量分开记录输入、输出、缓存读取和缓存写入，用量或费用无法确认时保留估算或未知标记。

新版本启动时把 Hermes 原生核心记忆里已有的条目导入个人记忆。通过正式发布流程回退后，旧版本读取的是当前核心记忆资料的投影；重新升级只导入回退期间新增的条目；代码回退仍不撤销数据库变更或外部操作。

手机、手表和 Mac 的连接、音频与界面更新以源码交付，第三方 SDK 和模型资源需另行取得。保留社区贡献的 Mac 桌面模拟器指南和原生端测试的环境说明。项目继续采用 Apache-2.0；独立运行的米家 MCP 服务保留 GPL-3.0-or-later 许可，见 NOTICE。

Personal AI OS 0.0.2 organizes Yimi's capabilities into capability packages with shared consent and receipt contracts, each enabled and rolled back on its own (single-host peripherals also need their corresponding switches enabled); they are this project's layer on top of Hermes, not an upstream change. Brain, vision and workshop settings have one authority, imported from `.env` on first start. Existing Hermes native core memories are imported at release startup, and release rollback projects the current core memory profile. Third-party SDKs and model resources are obtained separately. See README for deployment requirements and LICENSE / NOTICE for licensing.

# Personal-AI-OS 0.0.1

让每个人都有自己的依米：部署在自己的服务器上，连接自己选择的模型、数据和设备。未来，各自使用者的依米可以在授权范围内相互协商。

这个源码版本包含 Linux 容器服务端，以及手机、眼镜、手表和 Mac 客户端。服务端连接设备输入、实时通话、个人时间线、记忆、归档和工具执行。模型按角色配置；依米的声音来自 Qwen。

对外发送遵循同一收件人和同一任务类型的首次确认。支付授权绑定本次请求，默认使用手机确认卡；语音支付和小额自动支付需在手机单独启用，两项默认关闭，并保留各自的身份、金额与撤销条件。工具工坊提供隔离执行空间；发布工具支持版本回滚。回滚不撤销数据库变更或外部系统操作。

服务端以源码和 Compose 交付，在本机构建镜像；0.0.1 不发布 GHCR 镜像。iPhone、Mac、手表和眼镜均以源码与构建说明交付，0.0.1 不附带预编译客户端。部署与客户端资源要求见 README 和 docs/。第三方 SDK、模型和外部服务遵循各自许可与使用条件。项目采用 Apache License 2.0；文件与 NOTICE 标明的许可例外继续适用，包括独立运行的 GPL 米家 MCP 服务。

Personal AI OS is a self-hosted personal assistant across phone, glasses, watch, and Mac. Model roles are configuration; Qwen provides its voice. See README for deployment requirements and consent boundaries, and LICENSE / NOTICE for licensing.
