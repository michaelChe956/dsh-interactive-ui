# 高级功能：分阶段动态表单

> 高级功能不是新的内置组件，也不是可切换的开关。它是在 [Form 表单](components/Form.md)、[动作、确认与回执](actions.md)、[编排业务 Skills](skills.md) 和 [业务 MCP](mcp.md) 之上组合出的进阶用法：每个阶段只收集当前需要的字段，用户确认后再调用业务 MCP，由 MCP 返回下一阶段的字段。

本页同时定义 Form 初值类型的建卡前严格校验。该规则自包含该校验的版本起对所有 Form 建卡生效（版本说明见下文「Form 初值类型的建卡前严格校验」），不是高级功能以外的可选配置。

## 适用场景与边界

| 维度 | 基础卡片 | 高级功能：分阶段动态表单 |
| --- | --- | --- |
| 字段来源 | 一次消息中已经确定 | 第 N 阶段的 schema 由第 N-1 阶段的业务 MCP 返回 |
| 用户确认 | 单张卡确认一次 | 每个阶段分别确认、分别调用 MCP |
| 卡片节奏 | 一张卡完成 | 一次只展示当前阶段，不能提前泄露后续阶段 |
| 状态管理 | 单个动作 | `flow_id` + 阶段号 + `request_id` 幂等 |
| 失败处理 | 当前卡修正后重试 | 不渲染下一阶段；使用原请求键查询或重试 |

分阶段流程适合字段多、前后阶段有业务依赖、或后续字段必须由后端决定的场景，例如差旅登记、多步审批、资料补录。字段少且一次能填完的表单，继续使用基础的 [Form 表单](components/Form.md) 即可。

## 两个三阶段示例：教学用 Node 案例与可部署的 Go 案例

仓库里有两个三阶段示例，**机制相同、字段契约不同，不要混用**：

| 示例 | 定位 | MCP 实现 | `next_stage` 的形状 |
| --- | --- | --- | --- |
| [`examples/kindergarten-staged`](https://github.com/michaelChe956/dsh-interactive-ui/tree/main/examples/kindergarten-staged) | **教学用** Node 示例，零依赖、随读随跑 | `mcp/server.mjs`（Node） | `schema`（JSON Schema 对象）+ `defaults` + `read_paths` |
| [`examples/kindergarten`](https://github.com/michaelChe956/dsh-interactive-ui/tree/main/examples/kindergarten) | **可部署的单预设案例**：一个业务预设 `kindergarten_collector`，含登记 → 查看 → 通知全链路 | `mcp/main.go`（Go） | `fields[]`（字段名/标题/类型/输入方式）+ `defaults` + `read_paths` |

**要装配到 Harness Studio 或官方 DSH 的，走 Go 案例。** 本页下面的 JSON 片段取自 Node 教学示例，用来说明「上一阶段 MCP 决定下一阶段字段」这件事本身；换成 Go 案例时，把 `next_stage.schema` 换成 `next_stage.fields[]` 即可，其余（`title`、`summary`、`defaults`、`submit_label`、`read_paths`）用法一致。

Go 案例额外提供：与登记配套的只读查看与家长通知两份 Skill、独立的通知请求键、`final_receipt` 的两种来源、阶段 3 的 `FileUpload` 只作展示区，以及 `request_id` 幂等与冲突的完整服务端实现。完整装配步骤见[案例说明](kindergarten.md)。

Node 教学示例包含：

- `examples/kindergarten-staged/skills/kindergarten-staged-enrollment/SKILL.md`：业务 Skill；
- `examples/kindergarten-staged/mcp/server.mjs`：零依赖 Node MCP 合成服务，实现 `submit_stage`、`stage_status` 与幂等状态文件；
- `examples/kindergarten-staged/mcp/server.test.mjs`：三阶段、幂等、乱序和类型冲突的自动化测试；
- `examples/kindergarten-staged/README.md`：Harness Studio / 官方 DSH 接入步骤与验收方式。

两个示例都只使用合成数据。

## 推荐流程

1. **展示第 1 阶段**：Agent 用 `ui_present` 创建当前阶段的卡片，只包含第 1 阶段字段和一个提交按钮。
2. **用户确认**：按钮动作只声明当前阶段需要回传的字段。用户确认后，同一会话收到 `IUI_AGENT_ACTION/1`，其中包含 `actionId`、`baseRevision`、`operationId`、`projection` 和 `surfaceId`（当前阶段投影在 `projection` 中）。
3. **调用业务 MCP**：Agent 使用 `operationId` 作为该阶段的 `request_id` 调用 `submit_stage`，只提交本阶段字段，并保持字段的 JSON 类型。
4. **根据 MCP 结果继续**：第 1 阶段调用成功后，MCP 返回 `flow_id` 和 `next_stage`（包含第 2 阶段的字段定义、`title`、`defaults`、`read_paths`）。Agent 使用返回结果创建第 2 阶段卡片，不要在 Skill 中提前写死后续阶段的字段。字段定义在 Node 教学示例里是 `next_stage.schema`，在 Go 案例里是 `next_stage.fields[]`——按实际后端的形状读，不要混用。
5. **重复直到完成**：每个阶段重复「确认 → MCP → 下一阶段」。直到 MCP 返回 `final_receipt`，再创建 [Receipt 回执](components/Receipt.md)；真实业务结果返回前不要声称流程已成功。

## 三个阶段的卡片示例

下面用 Node 教学示例（`examples/kindergarten-staged`）给出三个阶段的完整卡片。阶段 1 的字段写在卡片里；阶段 2、阶段 3 的 schema、初值和 `read` 路径都来自上一阶段 MCP 返回的 `next_stage`，Agent 不自己写死。

> Go 案例（`examples/kindergarten`）的卡片结构不同：阶段字段用 `TextInput` / `DateInput` / `Choice` / `NumberInput` 逐个绑定，而不是把四个字段塞进一个 `Form`；下一阶段取自 `next_stage.fields[]` 与 `next_stage.read_paths`。字段契约与卡片形态都不同，不要把两边的 JSON 混着写。

### 阶段 1 卡片

```json
{
  "title": "阶段 1/3 · 幼儿基本信息",
  "summary": "请核对并填写幼儿基本信息。确认后只提交阶段 1，监护人字段由业务 MCP 返回。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["intro", "form", "submit"] },
      { "id": "intro", "type": "Text", "text": "三阶段流程：1 幼儿基本信息 → 2 监护人信息 → 3 健康与接送信息。当前仅提交阶段 1。" },
      {
        "id": "form",
        "type": "Form",
        "bind": "/stage1",
        "label": "阶段 1 幼儿基本信息",
        "schema": {
          "type": "object",
          "required": ["child_name", "birth_date", "gender", "class_name"],
          "properties": {
            "child_name": { "type": "string", "title": "幼儿姓名" },
            "birth_date": { "type": "string", "format": "date", "title": "出生日期" },
            "gender": { "type": "string", "title": "性别", "enum": ["男", "女"] },
            "class_name": { "type": "string", "title": "班级名称" }
          }
        }
      },
      { "id": "submit", "type": "Button", "label": "确认并提交阶段 1", "actionId": "submit_stage_1", "variant": "primary" }
    ],
    "actions": [
      {
        "id": "submit_stage_1",
        "kind": "agent",
        "read": ["/stage1/child_name", "/stage1/birth_date", "/stage1/gender", "/stage1/class_name"]
      }
    ]
  },
  "data": {
    "stage1": {
      "child_name": "林小满",
      "birth_date": "2022-08-20",
      "gender": "女",
      "class_name": "中班"
    }
  }
}
```

阶段 1 提交成功后，MCP 返回 `flow_id` 和阶段 2 的 `next_stage`；下一阶段的字段、schema、初值和 `read` 路径都在这个返回里：

```json
{
  "flow_id": "flow_example_001",
  "stage": 1,
  "status": "in_progress",
  "summary": "阶段 1 已受理，共 4 个字段；请继续填写下一阶段。",
  "next_stage": {
    "stage": 2,
    "title": "阶段 2/3 · 监护人信息",
    "summary": "已接收中班幼儿 林小满 的基本信息，请补充监护人信息。",
    "schema": {
      "type": "object",
      "required": ["guardian_name", "guardian_relation", "guardian_phone", "siblings_count"],
      "properties": {
        "guardian_name": { "type": "string", "title": "监护人姓名" },
        "guardian_relation": { "type": "string", "title": "与幼儿关系", "enum": ["父亲", "母亲", "其他监护人"] },
        "guardian_phone": { "type": "string", "title": "联系电话" },
        "siblings_count": { "type": "number", "title": "兄弟姐妹数量" }
      }
    },
    "defaults": {
      "guardian_name": "林海",
      "guardian_relation": "父亲",
      "guardian_phone": "138-0000-0000",
      "siblings_count": 1
    },
    "submit_label": "确认并提交阶段 2",
    "read_paths": ["/stage2/guardian_name", "/stage2/guardian_relation", "/stage2/guardian_phone", "/stage2/siblings_count"]
  }
}
```

### 阶段 2 卡片（字段来自阶段 1 返回的 `next_stage`）

收到上面这段返回后，Agent 才用 `next_stage` 的 `title`、`summary`、`schema`、`defaults`、`submit_label` 和 `read_paths` 创建阶段 2 卡片；这些值不能由 Agent 自己写死：

```json
{
  "title": "阶段 2/3 · 监护人信息",
  "summary": "已接收中班幼儿 林小满 的基本信息，请补充监护人信息。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["intro", "form", "submit"] },
      { "id": "intro", "type": "Text", "text": "三阶段流程：1 幼儿基本信息 → 2 监护人信息 → 3 健康与接送信息。当前仅提交阶段 2。" },
      {
        "id": "form",
        "type": "Form",
        "bind": "/stage2",
        "label": "阶段 2/3 · 监护人信息",
        "schema": {
          "type": "object",
          "required": ["guardian_name", "guardian_relation", "guardian_phone", "siblings_count"],
          "properties": {
            "guardian_name": { "type": "string", "title": "监护人姓名" },
            "guardian_relation": { "type": "string", "title": "与幼儿关系", "enum": ["父亲", "母亲", "其他监护人"] },
            "guardian_phone": { "type": "string", "title": "联系电话" },
            "siblings_count": { "type": "number", "title": "兄弟姐妹数量" }
          }
        }
      },
      { "id": "submit", "type": "Button", "label": "确认并提交阶段 2", "actionId": "submit_stage_2", "variant": "primary" }
    ],
    "actions": [
      {
        "id": "submit_stage_2",
        "kind": "agent",
        "read": ["/stage2/guardian_name", "/stage2/guardian_relation", "/stage2/guardian_phone", "/stage2/siblings_count"]
      }
    ]
  },
  "data": {
    "stage2": {
      "guardian_name": "林海",
      "guardian_relation": "父亲",
      "guardian_phone": "138-0000-0000",
      "siblings_count": 1
    }
  }
}
```

`siblings_count` 是 number：卡片初值写 `1`，提交时 `fields.siblings_count` 也传数字 `1`，不要写成字符串 `"1"`。

阶段 2 提交成功后，MCP 返回阶段 3 的 `next_stage`：

```json
{
  "flow_id": "flow_example_001",
  "stage": 2,
  "status": "in_progress",
  "summary": "阶段 2 已受理，共 4 个字段；请继续填写下一阶段。",
  "next_stage": {
    "stage": 3,
    "title": "阶段 3/3 · 健康与接送信息",
    "summary": "已接收监护人 林海（父亲）信息，请补充健康与接送信息。",
    "schema": {
      "type": "object",
      "required": ["allergy_note", "health_note", "pickup_person", "meal_preference"],
      "properties": {
        "allergy_note": { "type": "string", "title": "过敏史（合成）" },
        "health_note": { "type": "string", "title": "健康备注（合成）" },
        "pickup_person": { "type": "string", "title": "接送人" },
        "meal_preference": { "type": "string", "title": "餐食偏好", "enum": ["普通餐", "素食", "清真餐"] }
      }
    },
    "defaults": {
      "allergy_note": "无已知过敏（合成）",
      "health_note": "健康，无特殊照护（合成）",
      "pickup_person": "林海",
      "meal_preference": "普通餐"
    },
    "submit_label": "确认并提交阶段 3",
    "read_paths": ["/stage3/allergy_note", "/stage3/health_note", "/stage3/pickup_person", "/stage3/meal_preference"]
  }
}
```

### 阶段 3 卡片（字段来自阶段 2 返回的 `next_stage`）

```json
{
  "title": "阶段 3/3 · 健康与接送信息",
  "summary": "已接收监护人 林海（父亲）信息，请补充健康与接送信息。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["intro", "form", "submit"] },
      { "id": "intro", "type": "Text", "text": "三阶段流程：1 幼儿基本信息 → 2 监护人信息 → 3 健康与接送信息。当前仅提交阶段 3。" },
      {
        "id": "form",
        "type": "Form",
        "bind": "/stage3",
        "label": "阶段 3/3 · 健康与接送信息",
        "schema": {
          "type": "object",
          "required": ["allergy_note", "health_note", "pickup_person", "meal_preference"],
          "properties": {
            "allergy_note": { "type": "string", "title": "过敏史（合成）" },
            "health_note": { "type": "string", "title": "健康备注（合成）" },
            "pickup_person": { "type": "string", "title": "接送人" },
            "meal_preference": { "type": "string", "title": "餐食偏好", "enum": ["普通餐", "素食", "清真餐"] }
          }
        }
      },
      { "id": "submit", "type": "Button", "label": "确认并提交阶段 3", "actionId": "submit_stage_3", "variant": "primary" }
    ],
    "actions": [
      {
        "id": "submit_stage_3",
        "kind": "agent",
        "read": ["/stage3/allergy_note", "/stage3/health_note", "/stage3/pickup_person", "/stage3/meal_preference"]
      }
    ]
  },
  "data": {
    "stage3": {
      "allergy_note": "无已知过敏（合成）",
      "health_note": "健康，无特殊照护（合成）",
      "pickup_person": "林海",
      "meal_preference": "普通餐"
    }
  }
}
```

阶段 3 提交成功后，MCP 返回 `final_receipt`，不再有 `next_stage`：

```json
{
  "flow_id": "flow_example_001",
  "stage": 3,
  "status": "completed",
  "next_stage": null,
  "final_receipt": {
    "receipt_id": "receipt_example_001",
    "flow_id": "flow_example_001",
    "enrollment_id": "enroll_example_001",
    "status": "completed",
    "completed_stages": 3,
    "completed_fields": 12,
    "child_name": "林小满",
    "birth_date": "2022-08-20",
    "class_name": "中班",
    "guardian_name": "林海",
    "guardian_relation": "父亲",
    "meal_preference": "普通餐",
    "completed_at": "2026-01-05T09:00:00.000Z"
  }
}
```

Agent 收到 `final_receipt` 后才创建 [Receipt 回执](components/Receipt.md) 卡片（`status: "succeeded"`，`items` 用返回里的真实 `flow_id`、`enrollment_id`、`child_name`、`class_name`、`guardian_name`、`meal_preference`）。回执里的编号、完成阶段数和完成字段数都来自 MCP 返回，不要自己编；没有真实返回就不建回执卡片。

阶段 2、阶段 3 卡片的 schema、初值与 `read` 路径必须逐字来自上一阶段返回的 `next_stage`，`read_paths` 原样复制成 `view.actions[].read`；不要复用阶段 1 的 schema，也不要自行编造 MCP 没有返回的字段。

## 业务 Skill 要写清的事

把下面这段复制到业务 `SKILL.md`（替换场景、阶段字段和工具名），让 Agent 逐阶段建卡、逐阶段调用业务 MCP。

```skill
# 业务 Skill 片段：分阶段幼儿登记

## 何时使用
当用户要办理需要多阶段确认的登记（例如幼儿园三阶段信息收集）时使用；先展示阶段 1，不要一次展示全部阶段。

## 每个阶段的规则
- 只用 `ui_present` 展示当前阶段；等用户点击卡片上的确认按钮，收到 `IUI_AGENT_ACTION/1` 后才调用业务 MCP。
- 阶段字段写清楚，不要让 Agent 猜：阶段 1 是 `child_name`、`birth_date`、`gender`、`class_name`（`bind: "/stage1"`）；阶段 2 是 `guardian_name`、`guardian_relation`、`guardian_phone`、`siblings_count`（`bind: "/stage2"`，其中 `siblings_count` 是 number）；阶段 3 是 `allergy_note`、`health_note`、`pickup_person`、`meal_preference`（`bind: "/stage3"`）。阶段 2、阶段 3 的实际 schema、初值和 `read` 路径以上一阶段 MCP 返回的 `next_stage` 为准，这里只写键名和类型。
- 投影到 MCP 参数的映射：按当前阶段的 `read` 路径取 `projection` 的值，去掉 `/stageN/` 前缀后放进 `fields`：
  - `projection["/stage1/child_name"]` → `fields.child_name`，`projection["/stage1/birth_date"]` → `fields.birth_date`，`projection["/stage1/gender"]` → `fields.gender`，`projection["/stage1/class_name"]` → `fields.class_name`
  - `projection["/stage2/guardian_name"]` → `fields.guardian_name`，`projection["/stage2/guardian_relation"]` → `fields.guardian_relation`，`projection["/stage2/guardian_phone"]` → `fields.guardian_phone`，`projection["/stage2/siblings_count"]` → `fields.siblings_count`
  - `projection["/stage3/allergy_note"]` → `fields.allergy_note`，`projection["/stage3/health_note"]` → `fields.health_note`，`projection["/stage3/pickup_person"]` → `fields.pickup_person`，`projection["/stage3/meal_preference"]` → `fields.meal_preference`
- 工具调用参数：把当次 `IUI_AGENT_ACTION/1` 的 `operationId` 作为 `request_id`。
  - 阶段 1：`submit_stage({ stage: 1, request_id: "<operationId>", fields: { child_name, birth_date, gender, class_name } })`，不传 `flow_id`；MCP 在返回里生成 `flow_id`。
  - 阶段 2：`submit_stage({ flow_id: "<阶段 1 返回的 flow_id>", stage: 2, request_id: "<operationId>", fields: { guardian_name, guardian_relation, guardian_phone, siblings_count } })`。
  - 阶段 3：`submit_stage({ flow_id: "<同一个 flow_id>", stage: 3, request_id: "<operationId>", fields: { allergy_note, health_note, pickup_person, meal_preference } })`。
  - 工具名以当前会话实际可见的 MCP 工具清单为准；只读查询用 `stage_status`（或 `request_status`），传同一个 `flow_id` 或 `request_id`。
- `fields` 只包含当前阶段字段，键名不要带 `/stageN/` 前缀；字段值保持原始 JSON 类型，`siblings_count` 传数字而不是字符串，日期 `birth_date` 传 `YYYY-MM-DD` 字符串。
- MCP 返回 `next_stage` 后，用它的 `title`、`summary`、`schema`、`defaults`、`submit_label` 和 `read_paths` 创建下一阶段卡片（`data` 用 `defaults`，`view.actions[].read` 用 `read_paths`）；不要提前渲染后续阶段，也不要凭空补字段。
- **每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`**：同一张卡在待核期间只认这一个键，用户再次点击不换键。待核期间只查不写——只用原 `request_id` 调只读查询，不重发、不换键、不跳步；阶段 1 换键会新建一条流程与一条登记。
- `final_receipt` 有两个来源：阶段 3 直接返回的 `final_receipt`，或用同一 `request_id` 调只读查询得到的含 `final_receipt` 的结果；两者同等对待。
- MCP 返回 `final_receipt`（含 `flow_id`、`enrollment_id`、`completed_stages`、`completed_fields`）后才创建真实回执并结束流程；结果未知时使用原 `request_id` 或 `flow_id` 查询，不要生成新请求键重复写入。
```

Skill 可以描述业务阶段顺序、每个阶段的含义和调用哪个工具，但不能把本应由 MCP 返回的后续字段 schema 写死；否则就退化成固定表单，失去按业务结果动态渲染的能力。反过来，当前阶段的字段名、`projection` 路径到 `fields` 键的映射、`submit_stage` 的参数和 `flow_id` 的传递方式必须写具体：只写“分阶段确认”而没有这些，模型只能猜，运行时就会传错字段或漏传 `flow_id`。

## 业务 MCP 接口约定

工具名可以按业务命名，但返回结构需要让 Agent 能区分下一阶段和最终结果：

| 工具 | 作用 | 关键入参 | 成功返回 |
| --- | --- | --- | --- |
| `submit_stage` | 校验并保存当前阶段 | `stage`、`request_id`、`fields`；后续阶段带 `flow_id` | `flow_id`、`status`、`next_stage` 或 `final_receipt` |
| `request_status` | 只读查询流程结果 | `request_id`（Go 案例）或 `request_id` / `flow_id`（Node 教学示例） | 已保存阶段、当前状态或最终结果 |

`next_stage` 的形状按后端实现而定：Node 教学示例给 `schema`，Go 案例给 `fields[]`；`read_paths` 两者都有。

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
{"actionId":"continue","baseRevision":1,"operationId":"op_0123456789abcdef01234567","projection":{"/method":"digital"},"surfaceId":"sf_0123456789abcdef"}
```

Agent 再按业务 Skill 调用 MCP，例如（工具名为示意）：

```js
submit_delivery({
  request_id: "op_0123456789abcdef01234567",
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
  -> Agent 调用 MCP submit_delivery({ request_id:"op_0123456789abcdef01234567", delivery_method:"digital" })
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

仓库两个本地示例（`examples/kindergarten/mcp`（Go，可部署案例）和 `examples/kindergarten-staged/mcp`（Node，教学示例））为了离线测试，把最终写入简化成了本地 `state.json`。真实接入时，把对应的持久化位置替换为后端 API 或数据库调用即可；工具名、参数、幂等和错误映射保持稳定。

## Harness Studio 预设白名单

Harness Studio 中让分阶段卡片真正出现，除了配置 Skills、MCP 和预设外，还要把预设 ID 加入服务端 `runtime.dsh.iui.preset_ids` 白名单（本地 5273 开发栈对应 `.podman-dev/config/harness-server.yaml`）。配置后重启 `harness-api`。

常用检查项：

- `tool_profile` 使用 `mcp_and_readonly_skill`（或允许 UI 工具的策略）；
- 预设的 `required_skills` 同时引用 `dsh-interactive-ui` 与业务 Skill；
- 预设的 `default_mcp_ids` 引用业务 MCP 连接器，并在该连接器的 `tool_policy.allowlist` 里放行阶段工具；
- 预设 ID 在 `runtime.dsh.iui.preset_ids` 内。

如果漏掉白名单，模型能看到 Skills 和业务 MCP，但工具清单里没有 `ui_present` / `ui_update` / `ui_close`，通常会退化成 `ask_user_question` 或普通文字提问。官方 DSH 原生 Web 没有这个 Studio 白名单配置，但同样要确认目标 Agent 能看到 UI 插件工具和业务 MCP 工具。

## Form 初值类型的建卡前严格校验

版本说明：该校验（`validatePresentFormTypes`）自 npm `0.1.2` 起随包提供；`0.1.1` 及更早版本不包含它——用旧版本时类型错误的 Form 初值不会被建卡拒绝，需要升级到 `0.1.2` 或更高版本，或按仓库 `main` 自建插件。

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
- （在包含该校验的版本上）官方 DSH 和 Harness Studio 两条建卡入口都会执行同一校验。

## 验收清单

- [ ] 第 1 阶段卡片只展示当前阶段字段；用户确认前没有调用 `submit_stage`。
- [ ] 用户确认后，轨迹中只有一次当前阶段的 `submit_stage` 调用，`request_id` 与卡片 `operationId` 一致。
- [ ] 每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`；待核期间没有第二次写入调用。
- [ ] 第 N 阶段卡片由第 N-1 阶段 MCP 返回的 `next_stage` 生成；字段数量、标题和默认值与返回结果一致。
- [ ] 每个阶段只提交本阶段字段，字段的 JSON 类型与 MCP 返回的 schema/defaults 一致。
- [ ] MCP 返回 `final_receipt` 前没有生成成功回执；回流显示真实的 `flow_id`、阶段数和完成字段数。
- [ ] 重复使用同一个 `request_id` 调用不会产生重复业务写入。
- [ ] 用错误类型构造 Form 初值时，建卡前返回 `INVALID_FIELD` 并包含字段路径；修正类型后能正常建卡。
- [ ] 业务 Skill 写清楚固定选项的具体 `value` / `label`（或指定只读查询 MCP），并写明 `projection` 路径到 MCP 参数的映射；不要把 `label` 当作业务值。
- [ ] Harness Studio 预设 ID 已加入 `runtime.dsh.iui.preset_ids`（**追加**，并保留原有的通用助手预设），会话轨迹里实际可见 `ui_present` 工具。

## 常见问题

**为什么下一阶段不能在 Skill 里提前写死？**  
因为高级功能的核心是「上一阶段 MCP 决定下一阶段字段」。Skill 负责任务规则和工具调用方式，具体 schema 由业务 MCP 根据真实状态返回；写死后续字段会失去动态流程的意义。

**看到 `表单初值类型不符` 怎么办？**  
按错误返回中的路径核对原始数据。需要保持前导零的账号、编号用字符串，数字字段不要加引号；修正后再调用 `ui_present` 建卡即可。不要尝试在原卡片里把错误类型改回来，插件不会自动转换。
