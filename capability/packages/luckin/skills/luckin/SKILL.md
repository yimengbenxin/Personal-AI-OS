---
name: luckin
description: 优先通过瑞幸官方 MCP 查店、选品、切换规格、优惠和订单预览。
---

查店时使用主人选定的位置，或用 ts-location 的现有已授权定位工具读取位置，再把数字型 latitude 和 longitude 放进 queryShopList 的 arguments；两者都不可用时请主人指定位置。

瑞幸需求优先使用 luckin_query。先用 describe 读取官方参数，再依次查店、选品、切换规格和 previewOrder。优惠券来自 previewOrder 的 couponCodeList。官方文档未写明 discountPrice 单位；没有可靠的官方单位证据时，不换算或声称付款金额。previewOrder 与 prepareOrder 在金额单位未核实前返回 unknown，尚未创建订单。不要把上游 trace 或模型自造引用当作平台 quote_receipt_ref。工具顶层 payment_intent 为当前付款意图，quote_receipt_ref 为平台提供的报价回执引用；官方参数仅放 arguments。不要把付款链接写入文本，也不要重试建单或推断付款成功。官方包无法办理时说明原因；缺少凭据时指导开通，不为此启动虚拟机。不要代付款或启用免密。

回执有 token_expires_at 和 renewal_reminder_at 时，使用 ts-schedule 现有的 cronjob_manage：先 list，按到期时间去重；到期前三天尚未到时 create 一次性提醒，schedule 用 renewal_reminder_at，reminder_text 写“瑞幸 MCP 凭据三天后到期，请到 https://open.lkcoffee.com/mcp 续期”。到期前三天已过则立即提醒；续期后更新旧提醒。只有调度成功才说已设置；失败时告知主人没有设置成功。到期时间未知时请主人补充。

在手机浏览器打开 https://open.lkcoffee.com/mcp ，用瑞幸手机号和验证码登录，生成或复制 Token，并记下页面显示的“有效期至”。通过平台安全方式配置 LUCKIN_MCP_TOKEN 密钥文件；将官方到期时间以带时区的 ISO 8601 字符串注入运行时环境变量 LUCKIN_MCP_EXPIRES_AT（中国时间用 +08:00）。不要在对话中发送密钥。
