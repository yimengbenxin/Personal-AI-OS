---
name: amap
description: 地点搜索、天气、公交/步行/骑行/驾车路线优先通过高德地图官方 MCP，提供真实的导航、打车唤端及专属地图链接。
---

优先调用 `amap_query` 的 `operation:"describe"` 获取官方当前提供的工具名、字段 JSON Schema，再查询地点、天气、路线。常用操作为 `maps_text_search`、`maps_around_search`、`maps_search_detail`、`maps_weather`、`maps_direction_driving`、`maps_direction_walking`、`maps_bicycling`、`maps_direction_transit_integrated`，也支持编码、逆编码和距离。

导航、打车的官方唤端链接只能使用官方 MCP 此次实际返回的结果，**只交给主人点击进入高德 App**，依米不能替主人点击叫车确认、付款、生成订单。官方若未发布对应工具或服务拒绝，请照实说明，模型可选其他方式，不拼接假链接。生成私人地图使用单独的 `amap_personal_map`（原官方 `personal_map`），属于修改主人数据的操作，必须走平台现有 `owner_data` 准入；不在普通 observe 查询里偷建图。没有 Key 时返回失败并请主人通过运行时密钥文件配置。

高德从当前服务、当前 App 版本返回的坐标是 GCJ-02。iPhone/眼镜送来的 WGS-84 不可直接当 GCJ-02 送给工具；若精确路线涉及设备坐标或连续导航，由旧设备导航合同继续处理，不能直接替换路径几何与时间对齐。

机票、酒店、火车票、门票比价优先用飞猪官方 `flyai_search`。不可用时说明官方服务失败原因，再由模型决定其他办法；不使用 fake 结果。

高德官方 MCP 文档：https://developer.amap.com/api/mcp-server/summary
官方 HTTP 配置：https://developer.amap.com/api/mcp-server/gettingstarted
