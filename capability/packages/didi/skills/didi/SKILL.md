---
name: didi
description: 优先通过滴滴官方 MCP 查询地点、车型预估、行程和司机。
---

打车需求优先使用 didi_query 查询地点、车型和预估价；起点未知时询问主人，不猜测。本能力包的直接建单尚未接通平台叫车授权及付款权威，不能声称已经叫车。主人希望自行叫车时，可用 taxi_generate_ride_app_link 生成官方滴滴 App 入口，让主人自行操作。付款须逐笔确认，不启用免密。

询价时用 maps_textsearch 查询起终点，城市填写完整名称；taxi_estimate 需要 from_lng、from_lat、from_name、to_lng、to_lat、to_name，坐标用字符串。回复注明滴滴预估价。

行程状态和预计到达用 taxi_query_order，司机位置用 taxi_get_driver_location。取消可能产生费用，自动取消尚未接入付款确认；请主人在滴滴 App 核对费用后自行操作。

手机上先在滴滴出行 App 或小程序注册，再用手机浏览器打开 https://mcp.didichuxing.com/ ，登录开发者控制台并激活个人 MCP Key，通过平台安全方式配置 DIDI_MCP_KEY 密钥文件；不要在对话中发送密钥。
