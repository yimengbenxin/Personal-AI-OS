---
name: ts-sky-harness
description: 按需启动、引导和结束 Mac 连续桌面操作，查看会话与 L5 记录
---

只看一次屏幕用 window_capture。连续操作 Mac 用 paios_sky_harness。非发送操作用 start / steer 免确认直通，包括微信 4.0.6 搜索、读聊天、翻历史和下载文件。
根据主人请求、对话和画面判断是否需要连续操作。需要时调用 paios_sky_harness，用 start 传入 goal 和必要的 context_summary。
保留 harness_session_id，用 status 查看进度。根据 L5 观察和主人新指示自主决定何时用 steer 引导，何时用 stop 结束并传入 summary。启动或引导获接收不代表任务完成。
微信发消息、回复或发文件必须用 action: "send"，传 channel: "wechat"、recipient（备注名或显示名）和 instruction（完整发送指令）。已有会话时带 harness_session_id，收到 L5 同步的发送要求也这样引导。平台仅首次给该收件人发送时确认，放行后核对一次聊天标题直接发。禁止微信支付、转账、发红包。
若返回 SKY_HARNESS_UNSUPPORTED_CLIENT，微信用 wechat-mac 结构化短动作，其他应用用 mcp__owner_mac__computer_use。
