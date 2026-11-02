# 微信短动作源码索引

本文件由 `skill_view(name="personal_aios:wechat")` 的 `linked_files.references` 列出。Hermes 当前不会在 `linked_files.scripts` 中枚举 `.swift`；不表示脚本缺失。直接用 `skill_view(name="personal_aios:wechat", file_path="scripts/Support.swift")` 读取下面需要的源码，不用 terminal、search_files 或 Mac 去找云端路径。

| 文件 | 作用 |
| --- | --- |
| [install.py](../scripts/install.py) | 无 GUI：按本版源码 key 安装/复用缓存；同版本编译受文件锁保护。 |
| [cache-key.txt](cache-key.txt) | 本版完整源码缓存身份；改源码后用 install.py --print-key 更新。 |
| [Support.swift](../scripts/Support.swift) | 每个入口都要编译的公共支持和系统权限弹窗拒绝。 |
| [activate.swift](../scripts/activate.swift) | 激活微信并返回原前台 PID。 |
| [AX.swift](../scripts/AX.swift) | ax-read、ax-write、ax-send 共用的 AX 读取。 |
| [ax-read.swift](../scripts/ax-read.swift) | 只读当前微信 AX 内容。 |
| [ax-write.swift](../scripts/ax-write.swift) | 写入并回读搜索词或草稿。 |
| [ax-send.swift](../scripts/ax-send.swift) | 从 stdin 接收冻结 JSON；精确标题与空草稿检查，文字回读后仅按唯一可用的“发送”AX按钮。文件用 System Events 粘贴批准副本一次，粘贴后预览须恰好一个附件叶、叶名为原文件名，才按发送；输入框完全无值且无子节点时保留 N15 下限。结果一律 unknown。另含释放前的只读“已发出”核对。不会激活或切换 App。 |
| [Send.swift](../scripts/Send.swift) | 可注入驱动的单次发送事务；ChatIdentity.verify 封装当前标题规则以便替换 K2R；无送达确认时一律 unknown，输入前拒绝为 not_executed。 |
| [Attachment.swift](../scripts/Attachment.swift) | 准备只冻结源身份并按 preparation_id 预留副本路径（满 32 份或合计超过 1 GiB 即拒绝并列出占用者；先释放做出已满 24 小时的副本）；批准后才物化不可变副本。确定未投递、wechat_release_settled_attachment 核对已发出，或主人用 confirmation_ids 批量确认后释放。拥有 --inspect-file 与 --release-file 入口。 |
| [click.swift](../scripts/click.swift) | 在微信窗口内点击一次。 |
| [clipboard.swift](../scripts/clipboard.swift) | 保存、恢复或设置剪贴板。 |
| [paste.swift](../scripts/paste.swift) | 通过 System Events 粘贴一次。 |
| [key.swift](../scripts/key.swift) | Cmd-F、Cmd-A、Return、Escape。 |
| [screenshot.swift](../scripts/screenshot.swift) | 截取选定微信窗口。 |
| [restore.swift](../scripts/restore.swift) | 恢复原前台 App。 |
| [wechat-bridge-mac-LICENSE](wechat-bridge-mac-LICENSE) | 社区源码许可与署名。 |

`file_path` 一律相对本技能根，如 `scripts/click.swift` 和 `references/wechat-bridge-mac-LICENSE`。主技能返回的 `skill_dir` 是 Hermes 主机上的真实目录。先读 cache-key.txt 并检查设备库存中的对应缓存，命中时直接运行。只有缓存缺失才用 `owner_mac.put` 按原目录结构传送上述全部源码、install.py 与许可，然后执行 install.py --key。源码已存在，不另写 click/key/paste 代替它。

`ax-send` 的 stdin 合同为 `{identity:{display_name:精确显示标题,...平台元数据},operation:"message.text"|"message.file",content:{text:正文}|{path:Mac绝对路径,file_identity:{source:{device,inode,size,sha256},snapshot_path,snapshot?:{device,inode,size,sha256}}}}`。不接受命令或脚本。产品准备提交 `printf '%s' '{"path":"Mac绝对路径","reserve_only":true,"preparation_id":"平台注入的 64 位十六进制"}' | ax-send --inspect-file`，只冻结源身份及副本路径 `<存储根>/<preparation_id>/<原文件名>`，不分配副本。preparation_id 就是这次准备将来的确认 id，所以存储目录本身列出谁占着副本。已物化副本满 32 份或合计超过 1 GiB 时在这里（主人批准前）拒绝，返回 `{not_executed:"WECHAT_ATTACHMENT_SNAPSHOT_LIMIT",occupied_preparation_ids:[...]}`；批准后的物化不再撞配额。已有确认记录持有路径与实际 Mac 后，批准执行才物化不可变副本；复制时源身份与批准必须完全相同，副本内容也必须匹配。叶名保持原文件名，收件人看到的名字与批准一致。`reserve_only` 只接受布尔 true。

独立检查模式 `{path}` 仍可立即创建完整副本。文件限 25 MiB 普通文件，不跟随末级符号链接；源与副本摘要一致后，副本和 UUID 目录均加 `UF_IMMUTABLE`，权限分别为 `0400`、`0500`，存储根为 `~/Library/Application Support/PersonalAIOS/wechat/attachments`（`0700`）。根目录文件锁约束创建和释放；32 份 / 1 GiB 上限在准备时检查，满额拒绝。原语复核源身份及字节、副本位置、所有者、权限、不可变标志及字节；完整旧身份还核对副本 inode。不匹配就拒绝，不重建已有副本。

拒绝、取消、过期或放弃的准备从未物化副本，平台 finalize 不连 Mac；发送前失败或原生证明 input_posted:false 时由准备所有者按冻结身份释放，释放失败只保留副本，不阻塞回执。完整副本及中断的单个有界复制文件均只能按原目录路径释放，不递归删除其他内容。任何释放都先非阻塞地独占 `send.lock`（与发送同一把锁）；有发送正在进行就返回 WECHAT_SEND_BUSY 并保留副本。可能仍被读取的副本跨越原语退出及 unknown 保留。第七轮起修订第三轮“不按时间删除”的规则：副本只在发送执行时才做出，做出满 24 小时后（无论 sent、unknown 还是下限形态），下一次 `--inspect-file` 预留前先释放它；未执行的准备没有副本可删。接受的残余：24 小时后才在微信里手动重试失败的上传，会找不到副本。

正常发送后，after-check 看到原聊天里本次文件已发出、不在上传中，依米调用 wechat_release_settled_attachment（confirmation_id、outcome=settled_in_chat），无需主人卡；平台从原冻结调用注入 Mac、副本身份与聊天显示名，连同发送原语粘贴前记下的同名行数，交给 `ax-send --release-file` 的 `{file_identity,settled_in,named_rows_before}`。原语只读 AX 复核、失败即保留：该聊天恰好一个窗口可见；输入框可读为空且没有任何节点（下限形态从不自动释放，包直接返回 WECHAT_ATTACHMENT_SETTLE_UNVERIFIABLE）；叶标签与原文件名精确相等的行恰好多一行；最新一行明确显示“已发送/发送成功/已送达”，没有进度指示、失败字样或无标签图标，才释放；否则返回 WECHAT_ATTACHMENT_NOT_SETTLED、WECHAT_ATTACHMENT_STILL_IN_DRAFT 或 WECHAT_ATTACHMENT_CHAT_NOT_VISIBLE 并保留。这只说明微信不再需要副本，不是送达证据。其余占用的副本由主人确认微信已读完或已丢弃后，用一次 wechat_release_attachment 提交 confirmation_ids（一到八个）与 read_complete 或 discarded，一张卡批量释放。平台只从原冻结调用取出实际 Mac 和 `{file_identity:...}`，此入口不接触源文件。

慢校验后重新核对进程、窗口、输入框、精确标题及空草稿：输入框下除规范关闭按钮外有任何子节点（哪怕读不出）都按“草稿不空”拒绝，不粘贴。复用 click 聚焦当前输入，再用 System Events 粘贴一次。预览必须恰好一个附件叶、叶名为原文件名（若暴露大小须与批准字节相符），复读同一聊天、预览和剪贴板版本后才按唯一 AX 发送按钮；不符、多余叶、读不出的子节点或 AX 查询失败时不再发送，保留草稿。最多 20 次/50 ms 的观察只等待预览，不重贴；已出现同名新消息就不再发送。只有输入值不支持/无值且输入框下没有任何子节点时保留 N15 路径，并标明 input_unexposed_n15_floor。排队消费和最后核对到动作之间仍可能发生聊天/剪贴板切换，粘贴本身也可能直接发送。原生只返回 unknown 与实际边界说明；包随后用现有 wechat_read_recent 只读 after-check。未确认同一聊天的新文件和发送状态前不说 sent，不重复输入。系统权限弹窗、非前台微信或已有可读草稿均拒绝。`ax-read` 没有完整联系人列表合同，不能据通用节点推断唯一联系人。
