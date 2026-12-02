---
name: mcd
description: 优先通过麦当劳官方 MCP 查询门店、菜单、价格及订单。
---

麦当劳需求优先使用 mcd_query。先调用 describe 获取官方工具参数，再查门店和菜单，再按官方字段算价；calculate-price 返回分单位结构化报价。记住平台提供的报价回执引用，不能使用官方 traceId 替代。需要建单时，先取得当前 payment_intent，再调用 prepare-order；将 payment_intent 与 quote_receipt_ref 放在工具顶层，官方建单参数放在 arguments。prepare-order 仅创建一次未付款订单，不重试。付款链接只由平台展示，不能复制到文本。query-order 核对订单；未识别的付款状态必须说未知，不能推断已付款。官方包无法办理时说明原因；缺少凭据时指导开通，不为此启动虚拟机。不要代付款或启用免密。

未配置凭据时，请主人在手机浏览器打开 https://open.mcd.cn/mcp ，登录后进入控制台、激活并复制 MCP Token，通过平台安全方式配置；不要在对话中发送密钥。
