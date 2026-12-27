---
name: kindergarten-parent-notice
description: Use when the Agent needs to send a synthetic parent notice to the local kindergarten test inbox for a confirmed enrollment.
---

# 幼儿园家长通知

## 意图与边界

仅把合成通知写入幼儿园测试服务的本地监护人 inbox；投递范围只限这个本地收件箱，这不是外部消息投递，也不得用于真实监护人或生产数据。必须先有本次 Agent 上下文中真实 MCP 登记结果，不能只凭用户声称、记忆、示例、推算或卡片文本生成收件对象。

## 取得真实登记结果并准备通知

从同一 Agent 上下文中已取得的**真实登记结果**读取 `enrollment_id` 和 `recipient_id`，取值规则只有这一条（下文的参数表引用本节）：

- **三阶段登记**：登记结果是 `final_receipt`，取 `final_receipt.enrollment_id` 与 `final_receipt.recipient_id`；这份 `final_receipt` 可以是 `submit_stage` 阶段 3 直接返回的，也可以是用同一 `request_id` 调 `request_status` 查到的；
- **旧落库记录**：登记结果在顶层，取顶层 `enrollment_id` 与 `recipient_id`。

两种返回形状都要支持，取不到就不发。如果原登记调用结果未知，只能先用实际可见的 `request_status` 对原登记 `request_id`（三阶段登记即阶段 3 的 `request_id`）作只读核对；只有该工具返回已登记结果（含 `final_receipt` 或顶层登记字段）时才可继续。不得根据 ID 格式拼出 `recipient_id`，也不得接受用户自报的 ID 取代 MCP 返回值。

收集用户希望写入本地 inbox 的合成通知 `body`。为通知另生成一个新的、不透明 `request_id`，与登记的 `request_id` 不同；三阶段登记时不得复用阶段 1、2、3 的任何请求键。同一通知结果待核对期间保持此键不变。不要要求或传入 `user_id`、服务身份或 namespace。

通过通用 UI Skill 的动态卡片呈现通知预览与确认动作，不插入固定 JSON 卡片、固定提示词路由或静态示例。卡片顶层数据使用 `enrollment_id`、`recipient_id`、`request_id`、`body`；前两个只能取自真实登记结果并以只读上下文呈现。动作回交同一 Agent，公开 `ui_present.view.actions[]` 字段使用 `read: ["/enrollment_id", "/recipient_id", "/request_id", "/body"]`，只列本次通知所需字段。`readPaths` 是宿主内部投影白名单的名称，不是卡片 schema 字段；不要把它输出到 `actions[]` 来代替 `read`。

## MCP 调用契约

确认动作后，调用当前 Agent 实际可见且映射到服务原始 MCP 工具 `parent_notice_send` 的工具。Studio 可能添加连接器别名；以当前 Agent 的实际可见工具名及调用轨迹为准，不猜别名、不以 catalog code 代替。

只传以下四个参数，不添加身份字段：

| 参数 | 值来源 |
|---|---|
| `request_id` | 本次通知的独立幂等键；与登记请求键不同 |
| `enrollment_id` | 「取得真实登记结果并准备通知」一节确定的真实登记结果里的 `enrollment_id`：`final_receipt.enrollment_id`（三阶段登记）或顶层 `enrollment_id`（旧记录），原值传入 |
| `recipient_id` | 同一份真实登记结果里的 `recipient_id`：`final_receipt.recipient_id`（三阶段登记）或顶层 `recipient_id`（旧记录）；不得猜测、重构或改用用户提供的值 |
| `body` | 当前通知卡片确认的内容 |

MCP 服务会按 `enrollment_id` 核对 `recipient_id` 是否属于该登记的 inbox，并按 `request_id` 处理幂等；改变同一请求键对应的参数或工具会冲突。不得绕过 MCP 直接写文件、数据库或外部消息服务。`request_status` 仅接收 `request_id`，且即使只读也必须通过 bearer → 服务身份 `kindergarten-test-service` → synthetic namespace `kindergarten-test-namespace` → 请求所有权校验；不得用 `user_id` 等字段自报主体或要求服务跳过授权。

## 结果与卡片更新

- 只有真实 `parent_notice_send` 成功结果，或同一通知 `request_id` 的真实 `request_status` 返回结果，才可宣称通知已存入本地 inbox。可依据实际返回的 `notification_id`、`enrollment_id`、`recipient_id`、`body` 与 `delivery` 更新或展示回执；不得造 ID、扩展收件范围或宣称已向外部发送。
- 对 MCP 明确返回的拒绝如实说明。调用结果超时、断连或无法核验时标为未知；不重发 `parent_notice_send`、不创建新 `request_id`。只用同一个通知 `request_id` 调用 `request_status` 核对；如仍无真实结果，保持待核并说明不确定。
- `ui_update` 只能以刚收到的真实 MCP 返回结果为依据。没有真实结果时不更新业务回执，不写入推测的 `notification_id`、投递状态或成功提示。
