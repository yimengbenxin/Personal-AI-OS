---
name: flyai
description: 出差与旅游，优先通过飞猪 FlyAI 官方检索比价机票、酒店、火车票和景点门票，返回官方预订链接。
---

出行检索和价格比较优先调用 `flyai_search`；根据场景传 `search-flight`、`search-train`、`search-hotel`、`search-poi`，探索可用 `keyword-search`。使用 CLI 1.0.16，未配置 Key 可按官方的试用服务查询；有配额、地区和时效限制，实际结果以本轮官方返回为准。

`arguments` 使用 CLI 原参数名去掉连字符后改下划线。例如 `{"operation":"search-flight","arguments":{"origin":"北京","destination":"上海","dep_date":"2026-11-12","sort_type":3}}`。酒店 `dest_name/check_in_date/check_out_date`，火车票 `origin/destination/dep_date`，门票 `city_name/keyword`。不要拿不同查询的参数混用。按官方返回的价格、时间、舱位/房型与直达条件比较；不要虚构票价、余票、库存或链接。

如有 `jumpUrl`（机票、火车票、门票）或 `detailUrl`（酒店）只展示本次官方响应中的真实链接；它是前往飞猪进一步核对与预订的入口，不代表已订票，更不代表已付款。**把链接给主人，由主人在官方页面亲自核对乘客、身份证件、订单金额和付款**。依米不代填证件、不下单、不代付款、不声称预订成功。

地点、天气、公共交通与地图路线优先使用高德 `amap_query`，有需要的地图用 `amap_personal_map`。若官方接口不可用，向主人说明 Key、官方服务、范围或配额问题，再由模型选择其他方法，不把假数据当作正式结果。

官方 CLI: https://www.npmjs.com/package/@fly-ai/flyai-cli
官方技能及参数：https://github.com/alibaba-flyai/flyai-skill/tree/main/skills/flyai/references
