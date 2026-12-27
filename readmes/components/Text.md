# Text 文本

展示说明文字、状态描述或数据摘要。所有内容按纯文本输出，不会执行 HTML 或脚本。

## 基础用法

卡片先展示一条合成的孩子信息，再展示由宿主数据绑定的状态；用户不需要编辑时可以只读查看。

```json
{
  "title": "入园资料",
  "summary": "孩子的登记状态。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["intro", "status"] },
      { "id": "intro", "type": "Text", "text": "请核对以下登记信息。" },
      { "id": "status", "type": "Text", "bind": "/status", "tone": "muted" }
    ],
    "actions": []
  },
  "data": { "status": "资料已保存，等待老师核对。" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Text`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：入园资料与状态摘要

## 何时使用
当用户需要展示说明、核对摘要或只读状态，例如“资料已保存，等待老师核对”时，调用 `ui_present` 用 `Text` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Text` 的 `text` 展示静态说明；需要强调时用 `segments`；要显示数据里的只读值，用 `bind` 指向路径（例如 `/status`），并用 `tone` 控制语气。
- 本场景的两个文本块：`intro` 用静态 `text` 展示引导说明（例如「请核对以下登记信息。」，属于固定文案，可以照抄）；`status` 用 `bind: "/status"`、`tone: "muted"` 展示真实状态，`data` 里必须有 `status` 初值。
- 状态文本的真实来源（只读 MCP）：状态不要写死在 Skill 里。先调用只读业务 MCP（示例为 `get_enrollment_status`，工具名以当前会话实际可见的 MCP 工具清单为准）取回状态，例如返回 `{"status_code":"pending_review","status_text":"资料已保存，等待老师核对。","checked_at":"2026-01-05T09:00:00.000Z"}`，再按下面拼装展示：
  - `data.status` ← `status_text`（后端返回什么就显示什么，不要自己改写成「已保存」这类文案）
  - `tone` ← 由 `status_code` 决定：`pending_review` → `muted`，`need_supplement` → `strong`，`rejected` → `strong`，`on_hold` → `muted`；`Text` 的 `tone` 只接受 `default`/`muted`/`strong`/`mono`，不要写 `warn`/`err`（需要红/橙色状态时用 `Badge` 或 `Alert`）。
  - 需要拼接时用 `segments`：先写 `{"text":"登记状态："}`，再接 `{"text":"<status_text>","strong":true}`，其中 `<status_text>` 来自 MCP 返回；`checked_at` 要展示时再加一个 `bind: "/checked_at"` 的文本块（并在 `data` 里提供 `checked_at` 初值）。
- 不要把示例里的「资料已保存，等待老师核对。」当成真实状态写进卡片；只有只读 MCP 返回了这个状态才显示它。查询失败或结果未知时显示「待核对」，不要编造成功或失败状态。
- 数据与权限：`bind` 路径必须在 `data` 中已有初值；`Text` 只读，不能声明 `writable`。需要用户编辑时改用 `TextInput`、`Choice` 或其他输入组件。
- 动作与确认：`Text` 不声明动作；需要继续查询或提交时，另放 `Button` 或 `ActionBar` 并声明对应 `agent` 动作，并把要交给 MCP 的业务标识单独放在 `data` 里（例如 `enrollment_id` 来自只读 MCP 返回）。用户确认后收到 `IUI_AGENT_ACTION/1`，再按 `read` 路径取值调用业务 MCP（例如只读 `check_enrollment` 的 `enrollment_id`）；写入类工具再传 `request_id = operationId`。不要把展示文案当业务参数。

## 之后怎么做
只读展示数据；不要把静态说明当作真实业务结果，成功或失败必须来自工具返回或查询结果。

## 渲染自检
- 不要把 HTML 或脚本放进文本（组件只显示纯文本）；不要在文字里写密码、token 或真实个人敏感信息；不要用占位文案冒充动态状态。
- 检查每个 `bind` 路径都能对上只读 MCP 的返回字段，`data` 初值来自真实返回；缺字段时先补查只读 MCP，不要用示例文案补位。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写明状态文本来自哪个只读 MCP 的哪个返回字段、状态码到 `tone` 的对应关系，以及需要写入时 `projection` 路径到 MCP 参数的映射；只写“展示只读状态”而没有具体来源，Agent 只能把示例文案当成真实状态。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Text` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要展示说明、核对摘要或只读状态，例如“资料已保存，等待老师核对”；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Text` 的 `text` 展示静态说明；需要强调时用 `segments`；要显示数据里的只读值，用 `bind` 指向路径（例如 `/status`），并用 `tone` 控制语气（`Text` 只接受 `default`/`muted`/`strong`/`mono`，不要写 `warn`/`err`）。业务 Skill 必须列出本场景的具体绑定路径（例如 `/status`）、每个路径对应哪个只读 MCP 的哪个返回字段（例如 `status_text`）、状态码到 `tone` 的对应关系，并写明拼接展示时用 `segments` 还是 `text`；不能把示例状态文案当成真实状态写死。
4. 数据与权限：`bind` 路径必须在 `data` 中已有初值；`Text` 只读，不能声明 `writable`。需要用户编辑时改用 `TextInput`、`Choice` 或其他输入组件。
5. 动作与确认：`Text` 不声明动作；需要继续查询或提交时，另放 `Button` 或 `ActionBar` 并声明对应 `agent` 动作。把要交给 MCP 的业务标识单独放进 `data`（例如 `enrollment_id`）；用户确认后收到 `IUI_AGENT_ACTION/1`，再把 `projection["/enrollment_id"]` 映射到业务 MCP 的具体参数（例如只读 `check_enrollment` 的 `enrollment_id`）；写入类工具另传 `request_id = operationId`。不要把展示文案当业务值，用户确认前不得调用写入工具。
6. 结果处理：只读展示数据；不要把静态说明当作真实业务结果，成功或失败必须来自工具返回或查询结果。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Text`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要把 HTML 或脚本放进文本（组件只显示纯文本）；不要在文字里写密码、token 或真实个人敏感信息；不要用占位文案冒充动态状态。检查 `data` 初值都来自只读 MCP 的真实返回，不要伪造状态、编号或成功结果。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；只读查询工具（如 `get_enrollment_status`）与写入工具分开，用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `text` | 字符串 | 可选 | 静态文本内容 |
| `segments` | 富文本片段数组（元素为字符串或 `{text,strong,code,br}` 对象） | 可选 | 需要强调、代码样式或换行时使用；不是单个字符串 |
| `bind` | 受限 JSON Pointer | 可选 | 从 `data` 读取只读值；支持对象/数组的展示 |
| `tone` | `default` / `muted` / `strong` / `mono` | 可选，默认 `default` | 文本展示语气 |

富文本片段可以写 `{ "text": "重点", "strong": true }`、`{ "text": "编号", "code": true }` 或 `{ "br": true }`。

## 注意事项

- `text` 与 `segments` 同时提供时，以 `segments` 为准。空值显示为占位符「—」。
- 不要把令牌、密码或个人敏感信息写入 `text`、示例数据或日志。
