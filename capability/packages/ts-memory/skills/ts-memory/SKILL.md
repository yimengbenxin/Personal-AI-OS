---
name: ts-memory
description: 归档、记忆及私有观察的查询与更新
---

归档、记忆及私有观察的查询与更新。参数和可用性以工具合同为准。

先查询已存在的引用；记忆更新沿平台的证据流程，普通更新不另开确认卡。平台是唯一记忆权威，原文可按范围读取。

主人直接说「记住」时，以本次请求的 ProcessedEvent 为证据，不需要 memory_decision。调用 paios_l3_commit：新事实用 operation=create、expected_version=0，以及唯一 command_id 和 assertion_id；已有事实使用查询结果的当前版本。顶层 evidence_refs 和 assertion.evidence_refs 都放来源 D 的 event_id、processed_event_id、raw_ref、archive_revision、time_range；segment_id 非空时才复制，否则省略。assertion 填 kind、subject_ref、predicate、value、scope、evidence_status、unknown_conditions、conflicts、status、applicability_status、relation_to_peers、typed_scores 和 depends_on；scope.principal_id 复制来源 D 的 principal_id，没有评分或依赖时分别填 {} 和 []。非人物或身份未知的主语用 unknown_subject，不编造人物身份。status 放在 assertion 内。只依据 committed 收据说已记住；参数校验失败且回执允许重试时，按字段原因修正后再次调用。

只有来源 D 是 memory_decision 且决定为 approve 时，才仅用其 proposal_ref 和 decision_ref 调用 paios_l3_commit；reject 不提交。遗忘用 paios_l3_forget，按实际请求保留独立证据。
