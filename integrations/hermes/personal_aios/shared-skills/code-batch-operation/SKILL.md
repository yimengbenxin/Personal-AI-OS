---
name: code-batch-operation
description: 操作 Mac 文件、表格或应用时，合批执行无需中间观察的动作。
---

# 成批操作方法〔codebatch-v1〕

方法参考 OpenGCUA `maiui_code_agent.py:build_code_prompt` L46–161，commit [b753f4c](https://github.com/Tongyi-MAI/OpenGCUA/blob/b753f4c645b499e362d70303c23c26bd4ce24937/packages/harness/examples/osworld/maiui_code_agent.py#L46-L161)，Apache-2.0；只采用方法文字。

- 原技能允许执行脚本时，不依赖中间画面的一串动作写进同一个 `owner_mac.exec` 脚本，按顺序执行。读取、计算、写入和逐项核对可以在同一批；GUI 短动作也可合批。每个动作只打印下一步判断需要的简短结果。出错立即结束业务动作，进入原技能的 finally 收尾，并保留失败原因。只能使用原技能允许的入口，不因本方法扩大执行权限。
- 下一步必须看画面才能判断时，结束当前批次。只在这时把截图作为本批最后一个业务动作，再 fetch + vision 看一次。不能把依赖未见结果的动作放进同一批盲做。纯文件计算不为结束批次而截图。
- 一次看图把当前要确认的问题一起问完。看不清再用 region 放大，不重复截同一画面。截图只用于本次判断，按操作技能的私有目录和用后删除规则处理。
- 同一办法第一次失败后，检查原因并改变方法，不原样盲重试。发送、写入等效果不明时先只读对账，不重复产生效果。
- 按实际工具结果报告；结果确实未知时才查一次。平台准入后直接执行，首次发送和每笔付款仍由平台确认。

### 修改已有 Office 文件

- 用能保留原有内容和格式的应用或库增改文件，另存为输出文件。含形状、表单控件、切片器或扩展规则时用 Excel 或 WPS 原生接口，不用会丢失这些内容的库重写；普通表格可用 openpyxl（`.xlsm` 加 `keep_vba=True`），Word 可用 python-docx。
- 不手拼 zip，不自己新写或整份替换全局部件：`styles.xml`、theme、`workbook.xml`、sharedStrings、`[Content_Types].xml`。原包缺少某个全局部件时，交给库按 Excel 隐式默认值补齐。例如默认字体是 Calibri 11、family 2、主题色 1、scheme minor；只写字号和字体名，原有单元格的默认字体就被改了。
- 按工具实际结果交付输出；结果确实未知时才查一次。

### Mac 窗口后台代码批

经 `owner_mac.exec` 执行 `"$HOME/Library/Application Support/依米/desktop/owner-ssh/opengcua" /绝对路径/batch.py`，预算沿用该调用的 timeout（1–300 秒）。程序可写顶层 `await`，得到 `mac`、`session` 和 `output_dir`。选择本次要操作的窗口并观察，用同一观察的 AXNode 或图像 PointRef 执行动作，显式指定 `delivery="background"`。不启动或激活 App，不自动转前台。用 `await session.emit(...)` 交付树、回执或截图；图片写到 `output_dir`，打印出的路径经现有 `owner_mac.fetch` 取回，按需看图。按实际结果报告；结果确实未知时只读查一次，不重放。保持本技能既有授权边界：首次向某人发送仍须确认，付款逐次且仅在手机或眼镜确认；不改全局剪贴板；不触碰系统权限弹窗，任何允许、拒绝或关闭动作都交给主人。
