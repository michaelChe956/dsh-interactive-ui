---
name: kindergarten-staged-enrollment
description: 幼儿园幼儿信息分阶段收集演练。用于用户要求开始幼儿入园登记或继续当前阶段时；每阶段只展示当前字段，用户确认后才调用业务 MCP，下一阶段字段由 MCP 的 next_stage 返回决定。
---

# 幼儿园幼儿信息分阶段收集

本 Skill 管理一个严格顺序的三阶段流程：阶段 1 幼儿基本信息 → 阶段 2 监护人信息 → 阶段 3 健康与接送信息。每阶段先展示交互卡片，等待用户确认后，才调用业务 MCP `submit_stage`；下一阶段的字段 schema 必须来自上一阶段 MCP 返回的 `next_stage`，不能猜测或提前渲染。

## 强制顺序

1. 用户说“开始幼儿信息分阶段收集”“开始登记幼儿信息”或同义请求时，直接调用 `ui_present`，原样使用下面的阶段 1 模板创建第一张卡片。不要先调用 `submit_stage`，不要用文字提问替代卡片，不要提前创建阶段 2 或阶段 3。
2. 用户点击阶段卡片按钮并确认后，宿主会在同一会话发送以 `IUI_AGENT_ACTION/1` 开头的消息，包含 `actionId`、`projection`、`operationId`、`surfaceId`、`baseRevision`。此时才调用当前会话实际可见的业务 MCP 工具 `submit_stage`（工具名可能带 `mcp__...__` 前缀，以当前工具清单为准）。
3. 调用 `submit_stage` 时，`fields` 对象只包含本阶段字段的“字段名 → 值”，不要把带斜杠的 JSON Pointer 直接作为键。例如投影里的 `"/stage1/child_name": "林小满"` 对应 `fields.child_name = "林小满"`。
   - 必须保持字段的 JSON 类型：`siblings_count` 是 `number`，传数字 `1` 而不是字符串 `"1"`；其他字段是字符串。创建 `ui_present` 的 `data` 时也要原样保留 `next_stage.defaults` 中的类型。
   - 阶段 1：参数为 `{"stage":1,"request_id":"<operationId>","fields":{...}}`，不要传 `flow_id`。
   - 阶段 2-3：参数为 `{"flow_id":"<上一阶段返回的 flow_id>","stage":N,"request_id":"<operationId>","fields":{...}}`。
   - `request_id` 必须使用该条 `IUI_AGENT_ACTION/1` 的 `operationId`；如果消息中缺少 `operationId`，不要调用 `submit_stage`，先向用户说明无法确认操作编号，不要自行生成请求键。同一阶段重试必须复用同一个请求键。
4. 读取工具结果中的 JSON（可能在 `structuredContent` 或正文文本中）：
   - 若结果有 `next_stage`，必须立即调用 `ui_present` 创建一张新卡片。保留已经存在的旧卡片，不要用 `ui_update` 修改旧卡，不要关闭旧卡。新卡片内容必须严格从 `next_stage` 复制，不能增删字段或改写 schema：
     - `title` 使用 `next_stage.title`，`summary` 使用 `next_stage.summary`。
     - `view.modes` 为 `["inline"]`，`view.root` 为 `"root"`。
     - `Stack` 的 children 为 `["intro","form","submit"]`；`intro` 是说明当前阶段的 `Text`。
     - `Form`：`id:"form"`、`type:"Form"`、`label: next_stage.title`、`bind:"/stageN"`（N 为下一阶段编号）、`schema: next_stage.schema`（逐字复制）。
     - `Button`：`id:"submit"`、`type:"Button"`、`label: next_stage.submit_label`、`actionId:"submit_stage_N"`（N 为下一阶段编号）、`variant:"primary"`。
     - `view.actions` 只有一项：`{"id":"submit_stage_N","kind":"agent","read": next_stage.read_paths}`；`read` 必须逐字复制 `next_stage.read_paths`。
     - `data` 为 `{ "stageN": next_stage.defaults }`（`stageN` 是实际的阶段键，例如 `stage2`）。
     - 创建后等待用户点击确认，不要自动调用下一阶段 MCP。
   - 若结果为 `{"status":"completed","final_receipt":{...}}`：调用一次 `ui_present` 创建只读回执卡（`Receipt` 组件，`status:"succeeded"`），列出真实返回的 `flow_id`、`enrollment_id`、`completed_stages`、`completed_fields`、`child_name`、`class_name`、`guardian_name`、`meal_preference`；不要再次调用 `submit_stage`。
   - 若工具返回 `isError` 或 `error`：如实向用户报告错误并停止该阶段，不能伪造成功、不能跳过阶段、不能自行构造下一阶段 schema。

## 阶段 1 卡片模板（必须原样复制）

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

## 完成后的回执模板

将尖括号替换为真实返回值后再调用 `ui_present`；没有真实结果时不要生成成功回执：

```json
{
  "title": "幼儿入园登记回执",
  "summary": "三阶段信息收集已完成并取得业务 MCP 真实回执。",
  "view": {
    "modes": ["inline"],
    "root": "receipt",
    "components": [
      {
        "id": "receipt",
        "type": "Receipt",
        "label": "幼儿入园登记回执",
        "status": "succeeded",
        "summary": "已完成 3 个阶段，共 12 个字段。",
        "meta": "来源：幼儿园分阶段测试 MCP",
        "items": [
          { "label": "流程编号", "value": "<flow_id>", "highlight": true },
          { "label": "登记编号", "value": "<enrollment_id>" },
          { "label": "幼儿姓名", "value": "<child_name>" },
          { "label": "班级", "value": "<class_name>" },
          { "label": "监护人", "value": "<guardian_name>" },
          { "label": "餐食偏好", "value": "<meal_preference>" }
        ]
      }
    ],
    "actions": []
  },
  "data": {}
}
```
