# 高级功能：分阶段动态表单

> 高级功能不是新的内置组件，也不是可切换的开关。它是在 [Form 表单](components/Form.md)、[动作、确认与回执](actions.md)、[编排业务 Skills](skills.md) 和 [业务 MCP](mcp.md) 之上组合出的进阶用法：每个阶段只收集当前需要的字段，用户确认后再调用业务 MCP，由 MCP 返回下一阶段的字段。

本页同时定义 Form 初值类型的建卡前严格校验。该规则对所有 Form 建卡生效，不是高级功能以外的可选配置。

## 适用场景与边界

| 维度 | 基础卡片 | 高级功能：分阶段动态表单 |
| --- | --- | --- |
| 字段来源 | 一次消息中已经确定 | 第 N 阶段的 schema 由第 N-1 阶段的业务 MCP 返回 |
| 用户确认 | 单张卡确认一次 | 每个阶段分别确认、分别调用 MCP |
| 卡片节奏 | 一张卡完成 | 一次只展示当前阶段，不能提前泄露后续阶段 |
| 状态管理 | 单个动作 | `flow_id` + 阶段号 + `request_id` 幂等 |
| 失败处理 | 当前卡修正后重试 | 不渲染下一阶段；使用原请求键查询或重试 |

分阶段流程适合字段多、前后阶段有业务依赖、或后续字段必须由后端决定的场景，例如差旅登记、多步审批、资料补录。字段少且一次能填完的表单，继续使用基础的 [Form 表单](components/Form.md) 即可。

## 幼儿园三阶段信息收集示例

仓库提供了一个非核心示例，把幼儿入园信息拆成三个阶段。完整文件见 [examples/kindergarten-staged](https://github.com/michaelChe956/dsh-interactive-ui/tree/main/examples/kindergarten-staged)：

| 阶段 | 当前阶段字段 | 确认后的 MCP 调用 | MCP 返回 |
| --- | --- | --- | --- |
| 阶段 1 · 幼儿基本信息 | `child_name`、`birth_date`、`gender`、`class_name` | `submit_stage({ stage: 1, request_id, fields })` | `flow_id` + 阶段 2 的 `next_stage` |
| 阶段 2 · 监护人信息 | `guardian_name`、`guardian_relation`、`guardian_phone`、`siblings_count`（number） | `submit_stage({ flow_id, stage: 2, request_id, fields })` | 阶段 3 的 `next_stage` |
| 阶段 3 · 健康与接送信息 | `allergy_note`、`health_note`、`pickup_person`、`meal_preference` | `submit_stage({ flow_id, stage: 3, request_id, fields })` | `final_receipt`（含 `enrollment_id`、3 个阶段、12 个字段） |

示例包含：

- `examples/kindergarten-staged/skills/kindergarten-staged-enrollment/SKILL.md`：业务 Skill；
- `examples/kindergarten-staged/mcp/server.mjs`：零依赖 Node MCP 合成服务，实现 `submit_stage`、`stage_status` 与幂等状态文件；
- `examples/kindergarten-staged/mcp/server.test.mjs`：三阶段、幂等、乱序和类型冲突的自动化测试；
- `examples/kindergarten-staged/README.md`：Harness Studio / 官方 DSH 接入步骤与验收方式。

这个示例与现有的单卡 `examples/kindergarten` 相互独立：原有 `student_enroll` 是一次性登记；三阶段版本需要业务 MCP 提供阶段工具，并在最后把阶段结果合并为真实登记回执。示例只使用合成数据。

## 推荐流程

1. **展示第 1 阶段**：Agent 用 `ui_present` 创建当前阶段的卡片，只包含第 1 阶段字段和一个提交按钮。
2. **用户确认**：按钮动作只声明当前阶段需要回传的字段。用户确认后，同一会话收到 `IUI_AGENT_ACTION/1`，其中包含 `actionId`、`operationId` 和当前阶段的投影字段。
3. **调用业务 MCP**：Agent 使用 `operationId` 作为该阶段的 `request_id` 调用 `submit_stage`，只提交本阶段字段，并保持字段的 JSON 类型。
4. **根据 MCP 结果继续**：第 1 阶段调用成功后，MCP 返回 `flow_id` 和 `next_stage`（包含第 2 阶段的 `schema`、`title`、`defaults`）。Agent 使用返回结果创建第 2 阶段卡片，不要在 Skill 中提前写死后续阶段的字段。
5. **重复直到完成**：每个阶段重复「确认 → MCP → 下一阶段」。直到 MCP 返回 `final_receipt`，再创建 [Receipt 回执](components/Receipt.md)；真实业务结果返回前不要声称流程已成功。

## 第 1 阶段卡片示例

下面是一张合法的第 1 阶段卡片：只有当前阶段的姓名和住宿晚数两个字段。第 2 阶段字段不会出现在这张卡里。

```json
{
  "title": "差旅登记 · 第 1 阶段",
  "summary": "先核对基本信息，确认后才会调用业务 MCP。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["form", "submit"] },
      {
        "id": "form",
        "type": "Form",
        "bind": "/stage1",
        "label": "基本信息",
        "schema": {
          "type": "object",
          "required": ["applicant_name", "hotel_nights"],
          "properties": {
            "applicant_name": { "type": "string", "title": "申请人姓名", "minLength": 2 },
            "hotel_nights": { "type": "number", "title": "住宿晚数", "minimum": 1 }
          }
        }
      },
      {
        "id": "submit",
        "type": "Button",
        "label": "确认并提交阶段 1",
        "actionId": "submit_stage_1",
        "variant": "primary"
      }
    ],
    "actions": [
      {
        "id": "submit_stage_1",
        "kind": "agent",
        "read": ["/stage1/applicant_name", "/stage1/hotel_nights"]
      }
    ]
  },
  "data": {
    "stage1": {
      "applicant_name": "张三",
      "hotel_nights": 5
    }
  }
}
```

第 1 阶段 MCP 成功返回后，下一阶段的字段来自后端结果：

```json
{
  "flow_id": "flow_example_001",
  "accepted": true,
  "status": "in_progress",
  "next_stage": {
    "stage": 2,
    "title": "行程与偏好",
    "schema": {
      "type": "object",
      "required": ["airline"],
      "properties": {
        "airline": { "type": "string", "title": "航空公司" }
      }
    },
    "defaults": {
      "airline": "示例航空"
    }
  }
}
```

Agent 应使用这个 `next_stage` 原样构建第 2 阶段 `ui_present` 卡片，而不是复用第 1 阶段的 schema，也不要自行编造 MCP 没有返回的字段。

## 业务 Skill 要写清的事

```skill
# 业务 Skill 片段：分阶段差旅登记

## 何时使用
当用户要办理需要多阶段确认的差旅登记时使用；先展示阶段 1，不要一次展示全部阶段。

## 每个阶段的规则
- 只用 `ui_present` 展示当前阶段；等用户点击卡片上的确认按钮，收到 `IUI_AGENT_ACTION/1` 后才调用业务 MCP。
- 把当次 `IUI_AGENT_ACTION/1` 的 `operationId` 作为 `request_id`。第 1 阶段调用 `submit_stage` 时由 MCP 生成 `flow_id`；后续阶段带上同一个 `flow_id`。
- `fields` 只包含当前阶段字段，键名不要带 `/stageN/` 前缀；字段值保持原始 JSON 类型，数字传数字，字符串传字符串。
- MCP 返回 `next_stage` 后，用它的 `title`、`schema` 和 `defaults` 创建下一阶段卡片；不要提前渲染后续阶段，也不要凭空补字段。
- MCP 返回 `final_receipt` 后才创建真实回执并结束流程；结果未知时使用原 `request_id` 查询，不要生成新请求键重复写入。
```

Skill 可以描述业务阶段顺序、每个阶段的含义和调用哪个工具，但不能把本应由 MCP 返回的后续字段 schema 写死；否则就退化成固定表单，失去按业务结果动态渲染的能力。

## 业务 MCP 接口约定

工具名可以按业务命名，但返回结构需要让 Agent 能区分下一阶段和最终结果：

| 工具 | 作用 | 关键入参 | 成功返回 |
| --- | --- | --- | --- |
| `submit_stage` | 校验并保存当前阶段 | `stage`、`request_id`、`fields`；后续阶段带 `flow_id` | `flow_id`、`status`、`next_stage` 或 `final_receipt` |
| `request_status` | 只读查询流程结果 | `request_id` 或 `flow_id` | 已保存阶段、当前状态或最终结果 |

- `request_id` 必须按「可信租户/主体 + 工具名 + request_id」做幂等；同一个 `request_id` 重复调用应返回原结果，不能重复写入。
- 写操作只有在 MCP 返回成功或明确的 `next_stage` / `final_receipt` 后才算成功；MCP 失败或超时不能继续渲染后续阶段。
- 业务鉴权、字段合法性、阶段顺序和最终写入由 MCP 负责；插件只负责展示表单、回传用户确认过的字段和创建卡片。
- 示例中的只读查询工具叫 `stage_status`；业务也可以统一使用 `request_status`，但 Skill 必须引用当前会话实际可见的真实工具名。

## JSON、业务 Skill 与 Prompt 怎么配合（以 Choice radio 为例）

交互卡片里没有独立的 `Radio` 组件：`Choice` 设置 `display: "radio"`（默认值）就是单选按钮。下面用“领取方式”说明一份完整的 JSON、业务 Skill 和 Prompt 各自负责什么。

### 1. JSON 是卡片运行时的 `ui_present` 参数

```json
{
  "title": "领取入园资料",
  "summary": "请选择资料领取方式。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["method", "submit"] },
      {
        "id": "method",
        "type": "Choice",
        "display": "radio",
        "label": "领取方式",
        "bind": "/method",
        "writable": "user",
        "options": [
          { "value": "pickup", "label": "到园领取" },
          { "value": "digital", "label": "电子版" }
        ]
      },
      { "id": "submit", "type": "Button", "label": "确认继续", "actionId": "continue", "variant": "primary" }
    ],
    "actions": [{ "id": "continue", "kind": "agent", "read": ["/method"] }]
  },
  "data": { "method": "pickup" }
}
```

- `label` 只用于显示；`value` 是写入 `data` 和业务函数的稳定值。
- `bind: "/method"` 表示用户选择的值写入 `data.method`；初始 `data.method` 是默认选中项。
- 用户改选“电子版”后，卡片草稿里的 `/method` 变成 `"digital"`。
- 只有写在 `actions[].read` 里的路径才会进入确认投影；没写 `/method` 就收不到用户选择。

用户点击按钮并确认后，宿主向同一 Agent 发送 `IUI_AGENT_ACTION/1`，Agent 才会看到类似：

```text
IUI_AGENT_ACTION/1
{"actionId":"continue","operationId":"op_example","projection":{"/method":"digital"}}
```

Agent 再按业务 Skill 调用 MCP，例如（工具名为示意）：

```js
submit_delivery({
  request_id: "op_example",
  delivery_method: "digital"
});
```

MCP 服务随后用 `delivery_method: "digital"` 调用后端 API 或写入业务存储。`label` 不会作为业务值传给后端。

### 2. 业务 Skill 是运行时 Agent 读取的规则

组件页里的 `skill` 代码块是**可复制的模板**，不是已经完成的业务 Skill。你要把它复制到自己的 `SKILL.md`，并把里面“替换场景、字段和工具名”的部分补全：

- **固定选项**：把具体 `value` / `label` 写进业务 Skill，或者把完整 `options` 写进 Skill 内的 `ui_present` 示例。只写“value 是稳定业务值”而没有任何具体值，模型只能猜。
- **动态选项**：如果领取方式、班级或时间段由后端决定，让 Agent 先调用只读 MCP（例如 `list_delivery_methods`），再把返回的 `options` 原样放进 `ui_present`；后端提交时必须再次校验 `value` 合法。
- **动作映射**：写清楚用户确认后调用哪个 MCP 工具、`projection` 中的哪个路径对应哪个参数。例如：“收到 `IUI_AGENT_ACTION/1` 后调用 `submit_delivery`，`request_id` 使用 `operationId`，`delivery_method` 使用 `projection["/method"]`，不要传 `label`。”
- 业务 Skill 不直接执行代码，也不直接访问后端；它指导 Agent 何时建卡、如何组装 `ui_present`、如何调用 MCP。

### 3. Prompt 是给 Coding Agent 的编写提示

组件页的 `prompt` 代码块（例如 [Choice 页面](components/Choice.md) 的“给 Coding Agent 的 Skill 编写指令”）是给 Claude Code、Codex 等 coding agent 的提示词，让它生成或修改业务 `SKILL.md`。它不是业务 Agent 的运行提示词，也不会被插件执行。业务运行时的规则来源是业务上挂载的 Skill 和业务 MCP 工具。

## MCP 服务如何调用最终后端 API

MCP 服务是你自己的业务适配层。以“用户选了电子版”为例，完整链路是：

```text
Choice value "digital"
  -> 卡片 data.method = "digital"
  -> IUI_AGENT_ACTION/1 projection["/method"] = "digital"
  -> Agent 调用 MCP submit_delivery({ request_id:"op_example", delivery_method:"digital" })
  -> MCP 服务调用后端 API / 写数据库
  -> MCP 返回真实结果
  -> Agent 生成 Receipt 回执
```

MCP handler 通常做以下事情：

1. 按当前工具 `inputSchema` 校验参数类型、必填项和枚举值；
2. 使用服务端配置的凭据和可信租户上下文，调用后端 API；不要让模型传入或自报租户/权限；
3. 把 `request_id` 传给后端或写入 `Idempotency-Key`，保证同一请求重放不重复写入；
4. 解析后端的成功响应、业务错误和超时，返回 `structuredContent` / `content`；
5. 结果不确定时提供只读查询工具（`request_status` 或 `stage_status`），不要自动换新请求键重试。

示意代码（不是完整实现，凭据只从服务端环境或密钥文件读取）：

```js
async function handleSubmitDelivery(args) {
  if (!['pickup', 'digital'].includes(args.delivery_method)) {
    return toolError('INVALID_FIELD', 'delivery_method must be pickup or digital');
  }
  const response = await fetch(`${process.env.BACKEND_URL}/deliveries`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.BACKEND_TOKEN}`,
      'Idempotency-Key': args.request_id
    },
    body: JSON.stringify({ delivery_method: args.delivery_method })
  });
  if (!response.ok) return toolError('BACKEND_ERROR', `backend status ${response.status}`);
  return toolSuccess(await response.json());
}
```

仓库两个本地示例（`examples/kindergarten/mcp` 和 `examples/kindergarten-staged/mcp`）为了离线测试，把最终写入简化成了本地 `state.json`。真实接入时，把对应的持久化位置替换为后端 API 或数据库调用即可；工具名、参数、幂等和错误映射保持稳定。

## Harness Studio 预设白名单

Harness Studio 中让分阶段卡片真正出现，除了配置 Skills、MCP 和预设外，还要把预设 ID 加入服务端 `runtime.dsh.iui.preset_ids` 白名单（本地 5273 开发栈对应 `.podman-dev/config/harness-server.yaml`）。配置后重启 `harness-api`。

常用检查项：

- `tool_profile` 使用 `mcp_and_readonly_skill`（或允许 UI 工具的策略）；
- 预设的 `required_skills` 同时引用 `dsh-interactive-ui` 与业务 Skill；
- 预设的 `default_mcp_ids` 引用业务 MCP 连接器，并在 `tool_policy.allowlist` 放行阶段工具；
- 预设 ID 在 `runtime.dsh.iui.preset_ids` 内。

如果漏掉白名单，模型能看到 Skills 和业务 MCP，但工具清单里没有 `ui_present` / `ui_update` / `ui_close`，通常会退化成 `ask_user_question` 或普通文字提问。官方 DSH 原生 Web 没有这个 Studio 白名单配置，但同样要确认目标 Agent 能看到 UI 插件工具和业务 MCP 工具。

## Form 初值类型的建卡前严格校验

在分阶段流程里，后续阶段的 `defaults` 会被模型复制进下一张卡的 `ui_present`。为避免类型被模型改写后把卡片卡死，Form 在**建卡前**做一次显式标量类型检查：

| `schema.properties` 中的显式类型 | 合格初值 | 会被拒绝的初值 |
| --- | --- | --- |
| `string` | `"000123"`、`"6222-0000"` | `123`、`6222000000000000` |
| `number` / `integer` | `5`、`0` | `"5"`、`"0"` |
| `boolean` | `true`、`false` | `"true"`、`1`、`0` |

- 未填写的字段可以省略或设为 `null`；不要用空字符串代替数字或布尔的未填值。
- 本规则只检查显式声明的标量类型；`enum`、范围、长度、对象和数组等其他规则仍按原有机制校验。
- 不匹配时 `ui_present` 在建卡前返回 `INVALID_FIELD`，错误路径指向数据中的实际字段，例如 `表单初值类型不符：/form/bank_account，应为 string，实际为 number。请核对原始数据后重新调用 ui_present。`
- 插件不会自动把数字转成字符串，也不会把字符串转成数字；请修正原始数据后重新调用 `ui_present`。已经创建的旧卡片读取与编辑规则不变，不能依赖本校验自动恢复历史错误卡片。
- 官方 DSH 和 Harness Studio 两条建卡入口都会执行同一校验。

## 验收清单

- [ ] 第 1 阶段卡片只展示当前阶段字段；用户确认前没有调用 `submit_stage`。
- [ ] 用户确认后，轨迹中只有一次当前阶段的 `submit_stage` 调用，`request_id` 与卡片 `operationId` 一致。
- [ ] 第 N 阶段卡片由第 N-1 阶段 MCP 返回的 `next_stage` 生成；字段数量、标题和默认值与返回结果一致。
- [ ] 每个阶段只提交本阶段字段，字段的 JSON 类型与 MCP 返回的 schema/defaults 一致。
- [ ] MCP 返回 `final_receipt` 前没有生成成功回执；回流显示真实的 `flow_id`、阶段数和完成字段数。
- [ ] 重复使用同一个 `request_id` 调用不会产生重复业务写入。
- [ ] 用错误类型构造 Form 初值时，建卡前返回 `INVALID_FIELD` 并包含字段路径；修正类型后能正常建卡。
- [ ] 业务 Skill 写清楚固定选项的具体 `value` / `label`（或指定只读查询 MCP），并写明 `projection` 路径到 MCP 参数的映射；不要把 `label` 当作业务值。
- [ ] Harness Studio 预设 ID 已加入 `runtime.dsh.iui.preset_ids`，会话轨迹里实际可见 `ui_present` 工具。

## 常见问题

**为什么下一阶段不能在 Skill 里提前写死？**  
因为高级功能的核心是「上一阶段 MCP 决定下一阶段字段」。Skill 负责任务规则和工具调用方式，具体 schema 由业务 MCP 根据真实状态返回；写死后续字段会失去动态流程的意义。

**看到 `表单初值类型不符` 怎么办？**  
按错误返回中的路径核对原始数据。需要保持前导零的账号、编号用字符串，数字字段不要加引号；修正后再调用 `ui_present` 建卡即可。不要尝试在原卡片里把错误类型改回来，插件不会自动转换。
