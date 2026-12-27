---
name: kindergarten-enrollment-view
description: Use when the user asks to view or query an existing synthetic kindergarten enrollment record; read it with MCP request_status only, without enrolling or sending notifications.
---

# 幼儿园入园登记信息查看

## 意图与边界

这是一个只读查看功能：用户要求查看、查询或核对已经完成的合成幼儿入园登记记录时使用。不要调用 `student_enroll` 重新登记，也不要调用 `parent_notice_send` 发送通知；不要修改任何业务数据或新建业务请求。

仅适用于本地隔离测试服务中已经存在的合成登记记录；不得展示或查询真实儿童、真实监护人或生产数据。

## 确定原登记 request_id

查看工具 `request_status` 只接收原登记请求键 `request_id`，不接收 `enrollment_id` 代替，也不能按姓名猜测记录。

按以下顺序确定 `request_id`：

1. 当前 Agent 上下文中已有真实登记结果时，使用该结果里的原登记请求键：三阶段登记的原登记请求键是**阶段 3 的 `request_id`**（即 `final_receipt.request_id`）；单阶段登记沿用原登记调用返回的 `request_id`；
2. 用户明确提供了原登记 `request_id` 时，使用用户提供的原值；
3. 当前上下文有多个 `request_id`（例如既有登记又有通知）时，只能选择登记对应的原 `request_id`，不能使用通知的 `request_id`；
4. 无法确定原登记 `request_id` 时，先向用户说明需要原登记 `request_id`，不要调用任何业务工具、不要猜测、不要重发登记。

`enrollment_id` 与 `recipient_id` 都不是原登记请求键，不得用它们冒充 `request_id` 调用 `request_status`；三阶段登记里阶段 1、阶段 2 的请求键也不是原登记请求键。

不要要求用户提供 `user_id`、服务身份或 namespace。

## MCP 调用契约

只调用当前 Agent 实际可见、映射到原始 MCP 工具 `request_status` 的工具；Studio 可能给工具名加连接器别名，不要猜别名，也不要把 catalog code 当作模型可见名。

只传一个参数：

```json
{"request_id":"<原登记 request_id>"}
```

不得附加 `user_id`、身份、namespace 或其他字段。工具缺失、MCP 明确拒绝、超时/断连或没有可核验结果时，如实告知当前无法查看，不得伪造登记字段、`enrollment_id` 或 `recipient_id`，也不得改用写工具重试。若返回内容明显是通知记录或不包含登记字段，应说明该请求键不是登记记录，请用户提供原登记 `request_id`。

### 读取登记结果：两种返回形状都要支持

`request_status` 的返回有两种形状，都要能读：

- **三阶段登记**：结果里有 `final_receipt` 对象，登记编号、收件人、原登记请求键与十二个业务字段都在里面，取 `final_receipt.enrollment_id`、`final_receipt.recipient_id`、`final_receipt.request_id` 等；
- **旧落库记录**：结果顶层直接带 `enrollment_id`、`recipient_id`、`child_name`、`birth_date`、`class_name`、`guardian_name` 等字段。

判断顺序：结果里有 `final_receipt` 就从 `final_receipt` 里取，没有就从顶层取。两种形状必须都支持，不得只认其中一种，也不得因为形状不同就断言查不到记录；某一形状里缺失的字段写「待补充」。

## 真实结果后的只读查看卡

只有收到真实 `request_status` 返回后，才调用当前可见的 `ui_present` 创建一张「入园登记信息查看」只读卡片，并保留会话中的其他卡片。必须使用真实返回值替换以下占位：

- `{{enrollment_id}}`：真实登记编号
- `{{recipient_id}}`：真实监护人收件人
- `{{request_id}}`：本次查询使用的原登记请求键
- `{{child_name}}`、`{{birth_date}}`、`{{class_name}}`、`{{guardian_name}}`：真实登记字段

这些占位符的取值来自上一节两种返回形状中真实存在的那一份（三阶段登记从 `final_receipt` 取，旧记录从顶层取）。若某个返回值不确定或缺失，写「待补充」，不得沿用示例或猜测。卡片只使用 `local` 动作（全屏/返回），不包含任何 `agent` 动作，不触发业务写调用。调用 `ui_present` 时必须传合法 JSON 对象：不要加代码围栏、不要字符串化、最外层闭合后不要追加字符。

```json
{"title":"入园登记信息查看","summary":"以下是从真实 MCP 查询到的入园登记记录，仅供核对。","view":{"modes":["inline","fullscreen"],"root":"main","components":[{"id":"main","type":"Stack","gap":12,"children":["badge","intro","metaGrid","detailTable","receipt","readonlyAlert","divider","source","open","fsBack"]},{"id":"badge","type":"Badge","tone":"success","text":"真实 MCP 只读结果"},{"id":"intro","type":"Text","segments":[{"text":"✅ 已读取 ","strong":true},{"text":"入园登记信息"},{"text":"（只读查看，未重新登记、未发送通知）。"}]},{"id":"metaGrid","type":"Grid","columns":2,"gap":12,"children":["mEnroll","mRecipient"]},{"id":"mEnroll","type":"Metric","label":"登记编号","value":"{{enrollment_id}}"},{"id":"mRecipient","type":"Metric","label":"监护人收件人","value":"{{recipient_id}}"},{"id":"detailTable","type":"Table","label":"登记字段","columns":["字段","内容"],"headers":{"字段":"字段","内容":"内容"},"rows":[{"字段":"幼儿姓名","内容":"{{child_name}}"},{"字段":"出生日期","内容":"{{birth_date}}"},{"字段":"班级名称","内容":"{{class_name}}"},{"字段":"监护人姓名","内容":"{{guardian_name}}"}]},{"id":"receipt","type":"Receipt","label":"📋 入园登记详情","status":"succeeded","summary":"真实 request_status 返回的登记记录。","meta":"登记编号：{{enrollment_id}} · 收件人：{{recipient_id}}","items":[{"label":"幼儿姓名","value":"{{child_name}}","highlight":true},{"label":"出生日期","value":"{{birth_date}}"},{"label":"班级名称","value":"{{class_name}}"},{"label":"监护人姓名","value":"{{guardian_name}}"}]},{"id":"readonlyAlert","type":"Alert","tone":"info","label":"只读查看","text":"本卡片仅展示真实查询结果，不调用 student_enroll 或 parent_notice_send。"},{"id":"divider","type":"Divider","label":"查询信息"},{"id":"source","type":"Text","tone":"muted","segments":[{"text":"查询来源：MCP request_status · request_id={{request_id}} · 只读"}]},{"id":"open","type":"Button","label":"⤢ 打开全屏查看","actionId":"expand","variant":"primary","showIn":["inline"]},{"id":"fsBack","type":"Button","label":"返回对话","actionId":"collapse","showIn":["fullscreen"]}],"actions":[{"id":"expand","kind":"local"},{"id":"collapse","kind":"local"}]},"data":{"enrollment_id":"{{enrollment_id}}","recipient_id":"{{recipient_id}}","request_id":"{{request_id}}","child_name":"{{child_name}}","birth_date":"{{birth_date}}","class_name":"{{class_name}}","guardian_name":"{{guardian_name}}"}}
```

## 结果说明

- 查看成功后只说明这是基于真实 `request_status` 的只读结果，不要宣称重新登记或已发送通知。
- 如果用户接着要求发送通知，应使用同一上下文里的真实登记结果并转由 `kindergarten-parent-notice` Skill 处理；查看本身不得提前发送通知。
