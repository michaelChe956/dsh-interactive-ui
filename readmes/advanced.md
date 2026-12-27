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

## 常见问题

**为什么下一阶段不能在 Skill 里提前写死？**  
因为高级功能的核心是「上一阶段 MCP 决定下一阶段字段」。Skill 负责任务规则和工具调用方式，具体 schema 由业务 MCP 根据真实状态返回；写死后续字段会失去动态流程的意义。

**看到 `表单初值类型不符` 怎么办？**  
按错误返回中的路径核对原始数据。需要保持前导零的账号、编号用字符串，数字字段不要加引号；修正后再调用 `ui_present` 建卡即可。不要尝试在原卡片里把错误类型改回来，插件不会自动转换。
