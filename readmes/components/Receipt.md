# Receipt 回执

展示一次操作的结果，支持成功、部分生效、失败、处理中和结果待核对五种状态。回执正文应来自真实业务工具，不要用静态文案假装写入成功。

## 基础用法

Agent 调用登记工具成功后，把真实返回的登记编号、孩子姓名和写入位置放进回执卡。

```json
{
  "title": "新生入园登记回执",
  "summary": "登记已写入本地测试服务。",
  "view": {
    "modes": ["inline"],
    "root": "receipt",
    "components": [
      {
        "id": "receipt",
        "type": "Receipt",
        "label": "入园登记回执",
        "status": "succeeded",
        "summary": "林小满的入园登记已保存。",
        "meta": "来源：本地幼儿园测试 MCP",
        "items": [
          { "label": "登记编号", "value": "enr_demo_001", "highlight": true },
          { "label": "班级", "value": "小班" },
          { "label": "监护人", "value": "测试家长" }
        ]
      }
    ],
    "actions": []
  },
  "data": {}
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Receipt`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：新生入园登记回执

## 何时使用
当业务工具已经返回一次操作的真实结果，需要向用户展示回执时，调用 `ui_present` 用 `Receipt` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Receipt` 设置 `status`（`pending`/`succeeded`/`partial`/`failed`/`unknown`）、`label`、`summary`、`meta` 和 `items`；`items` 中可把关键编号设 `highlight: true`，可选 `actionId` 作为后续查看动作。
- 数据与权限：`items` 的编号、收件人、时间等必须取自业务 MCP 的真实返回值或真实查询结果；不要使用示例 ID、默认姓名或本地演示值。结果不确定时用 `unknown`，不要写 `succeeded`。
- 动作与确认：回执默认只读，不声明动作；如要提供“查看详情”，必须先在 `view.actions` 中声明对应动作，并确保它只是查询或允许的后续操作，不是重复写入。

## 之后怎么做
成功时展示持久化编号并说明来源；失败时显示失败原因；未知时告知用户保留原请求键查询。不要因为 `ui_receipt` 操作消息已受理就宣称业务成功。

## 渲染自检
- 不要用静态文案假装写入成功，不要在失败或超时时补全猜测的 ID；不要把成功回执用于掩盖 MCP 错误。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Receipt` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：业务工具已经返回一次操作的真实结果，需要向用户展示回执；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Receipt` 设置 `status`（`pending`/`succeeded`/`partial`/`failed`/`unknown`）、`label`、`summary`、`meta` 和 `items`；`items` 中可把关键编号设 `highlight: true`，可选 `actionId` 作为后续查看动作。
4. 数据与权限：`items` 的编号、收件人、时间等必须取自业务 MCP 的真实返回值或真实查询结果；不要使用示例 ID、默认姓名或本地演示值。结果不确定时用 `unknown`，不要写 `succeeded`。
5. 动作与确认：回执默认只读，不声明动作；如要提供“查看详情”，必须先在 `view.actions` 中声明对应动作，并确保它只是查询或允许的后续操作，不是重复写入。
6. 结果处理：成功时展示持久化编号并说明来源；失败时显示失败原因；未知时告知用户保留原请求键查询。不要因为 `ui_receipt` 操作消息已受理就宣称业务成功。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Receipt`、字段路径、权限和动作。
8. 自检：不要用静态文案假装写入成功，不要在失败或超时时补全猜测的 ID；不要把成功回执用于掩盖 MCP 错误。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `status` | `pending` / `succeeded` / `partial` / `failed` / `unknown` | 可选，默认 `succeeded` | 回执状态和图标、文字 |
| `label` | 字符串 | 可选，默认「处理回执」 | 回执标题 |
| `summary` | 字符串 | 可选 | 结果摘要 |
| `items` | `{label,value}` 数组 | 可选 | 明细；`highlight: true` 可强调关键字段，值可为字符串、数字或布尔值 |
| `meta` | 字符串 | 可选 | 时间、来源等补充信息 |
| `actionId` | 字符串 | 可选 | 回执底部的继续查看动作 |
| `actionLabel` | 字符串 | 可选，默认「查看详情」 | 底部分按钮文字 |

## 注意事项

- `succeeded` 只代表你写入回执时的判断。只有工具真实返回成功并给出持久化依据，才能把状态写成 `succeeded`。
- 结果不确定时使用 `unknown` 并提示用户用原请求键查询，不要重新提交一次。
