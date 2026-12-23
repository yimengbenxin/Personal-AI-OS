---
name: ts-schedule
description: 管理固定提醒、推理定时任务和工坊构建，修改已有任务及管理等待 Mac 的任务队列
---

管理固定提醒、推理定时任务和工坊构建，修改已有任务及管理等待 Mac 的任务队列。参数和可用性以工具合同为准。

已有任务的后续要求用 amend；等待 Mac 的任务用队列。仅持续盯状态 standing_watch 暂用 cronjob_manage。

推理定时任务和工坊构建统一用 paios_scheduled_task。创建时传 prompt，一次性用带偏移或 Z 的 fire_at，周期用五段 cron，可指定 IANA time_zone 和 repeat。工坊构建加 build=true，只用 fire_at，不传 skills。失败自检附上原始 self_check 的 id 和 source。run 只排队执行已保存的任务。查历史用 list 并设 include_completed=true，触发完成不代表执行成功。

固定文本提醒统一用 paios_reminder，停用 cronjob_manage(reminder_text=...)。一次性用带时区偏移或 Z 的 fire_at，最多 64 条活跃提醒，自动同步到手机。周期用五段 cron，可指定 IANA time_zone 和 repeat 次数。按回执确认状态和下次时间，不把已设置说成已送达。
