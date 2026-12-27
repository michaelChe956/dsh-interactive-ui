# Issues 问题清单

集中展示校验错误、警告和提示，可选「定位」按钮把键盘焦点移到对应字段。

## 基础用法

登记卡在提交前显示两个问题：姓名还没填写，以及班级需要确认。

```json
{
  "title": "核对入园登记",
  "summary": "请在提交前处理以下问题。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "issues", "submit"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/name", "writable": "user", "required": true },
      {
        "id": "issues",
        "type": "Issues",
        "label": "待处理",
        "locate": true,
        "items": [
          { "severity": "error", "message": "请填写孩子姓名", "path": "/name" },
          { "severity": "warning", "message": "班级将在提交时再次确认" }
        ]
      },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/name"] }]
  },
  "data": { "name": "" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Issues`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：提交前问题清单

## 何时使用
当用户需要在卡片上集中展示校验错误、警告或待确认提示，并允许用户定位到字段时，调用 `ui_present` 用 `Issues` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Issues` 的 `items` 列出 `{severity,message,path}`（`severity` 取 `error`/`warning`/`info`），或用 `bind`/`rules` 根据数据生成；需要定位时设置 `locate: true`，确保 `path` 对应同卡可交互字段。
- 问题来源（本页示例）：`items` 的每一条都来自只读业务 MCP 的预检返回，不是 Agent 自己编的文案。
  - 展示问题前先调用只读预检工具 `check_enrollment`（工具名以当前会话实际可见的 MCP 工具清单为准），传入本次登记的字段，返回形如 `{"ok": false, "issues": [{"severity": "error", "code": "NAME_REQUIRED", "message": "请填写孩子姓名", "field": "child_name"}, {"severity": "warning", "code": "CLASS_UNCONFIRMED", "message": "班级将在提交时再次确认", "field": "class_name"}]}`。
  - 映射规则：把返回的 `issues[]` 逐条放进 `items`：`severity` 原样透传（`error`/`warning`/`info`）；`message` 用返回的 `message` 原文；`path` 由返回的 `field` 映射到本页示例的卡片绑定路径（`child_name` → `/name`；本页的 warning 没有对应的同卡输入字段，因此不写 `path`）。`field` 缺失或映射不到同卡可交互字段时不要写 `path`，也不要为它启用定位。
  - 本页基础示例固定的两条问题是 `{"severity":"error","message":"请填写孩子姓名","path":"/name"}` 与 `{"severity":"warning","message":"班级将在提交时再次确认"}`；这是演示数据，实际业务必须用 `check_enrollment` 真实返回的 `issues` 替换，不能把示例文案当作真实校验结果。
- 数据与权限：`Issues` 只读，不修改字段、不接受 `writable`；问题清单本身也不会替用户确认或提交。提交是否可点由宿主预检和按钮状态控制。
- 动作与确认：`Issues` 没有 `actionId`；把提交按钮放在它下方（本页示例是 `Button` 的 `actionId: "submit"`，`view.actions` 声明 `{"id":"submit","kind":"agent","read":["/name"]}`）。用户修正问题并点击按钮后才走预检、确认与业务 MCP；确认后收到 `IUI_AGENT_ACTION/1` 时，用 `projection["/name"]` 作为写入工具 `student_enroll` 的 `child_name` 参数，`request_id` 使用该动作的 `operationId`。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。
- 阻断规则：预检返回里只要存在 `severity == "error"` 的问题，就不得调用写入工具 `student_enroll`，也不得把卡片描述成“已提交”；应让用户修正后重新调用 `check_enrollment`。`warning` 不阻断，但要在卡片上原样显示。

## 之后怎么做
展示问题后引导用户修正或重试；用户改完再调用一次 `check_enrollment` 拿新的 `issues` 刷新展示。静态 `items` 不能靠 `ui_update` 改声明，需用 `ui_present` 重建卡片。`Issues` 的 `bind` 只是路径声明，不赋予写权限：只有当同一路径由可写组件声明为 `ai` 或 `both`、且未被用户修改保护时，Agent 才能用 `ui_update` 刷新该路径；否则只能用 `ui_present` 重建。不要把“问题清单为空”或静态文案当成真实写入成功。

## 渲染自检
- 不要只写“不能提交”却不把问题交给宿主/按钮禁用来处理；不要在 `locate` 没有对应字段时硬写 `path`；不要用 Issues 充当写入回执。
- 没有 `check_enrollment`（或等价只读预检工具）的真实返回时，不要编造 `issues`、`message`、`path` 或错误码文案；预检返回 `error` 时也不要调用写入工具。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写清预检工具返回的 `issues` 字段如何逐条映射成本页 `items`（`severity`/`message`/`path` 各取哪个返回字段，`field` 对应哪个卡片绑定路径），以及 `error` 阻断写入的规则；只写“展示校验错误”而不给真实字段来源和映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Issues` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要在卡片上集中展示校验错误、警告或待确认提示，并允许用户定位到字段；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Issues` 的 `items` 列出 `{severity,message,path}`（`severity` 取 `error`/`warning`/`info`），或用 `bind`/`rules` 根据数据生成；需要定位时设置 `locate: true`，确保 `path` 对应同卡可交互字段。业务 Skill 必须写明问题来自哪个只读预检 MCP 工具的哪个返回字段（例如 `check_enrollment` 返回的 `issues[]`），并给出 `issues[]` → `items[]` 的逐字段映射：`severity` 原样透传、`message` 取返回的 `message`、`path` 由返回的 `field` 映射到具体卡片绑定路径（`child_name` → `/name`）。不能让 Agent 猜问题文案，也不能让它在没有真实预检返回时编造 `issues`。
4. 数据与权限：`Issues` 只读，不修改字段、不接受 `writable`；问题清单本身也不会替用户确认或提交。提交是否可点由宿主预检和按钮状态控制。
5. 动作与确认：`Issues` 没有 `actionId`；把提交按钮放在它下方，并在 `view.actions` 中声明 `agent` 动作和所需 `read` 字段。用户修正问题并点击按钮后才走预检、确认与业务 MCP；收到 `IUI_AGENT_ACTION/1` 后，才用 `projection["/name"]` 作为写入工具 `student_enroll` 的 `child_name` 参数，`request_id` 使用该动作的 `operationId`，不要把展示用的 `message` 当业务值。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。预检返回中只要有 `severity == "error"` 的问题就禁止调用写入工具；`warning` 不阻断但必须原样展示。
6. 结果处理：展示问题后引导用户修正或重试；用户修正后重新调用同一个只读预检工具刷新 `issues`。静态 `items` 不能靠 `ui_update` 改声明，需用 `ui_present` 重建卡片。`Issues` 的 `bind` 只是路径声明，不赋予写权限：只有当同一路径由可写组件声明为 `ai` 或 `both`、且未被用户修改保护时，Agent 才能用 `ui_update` 刷新该路径；否则只能用 `ui_present` 重建。不要把“问题清单为空”或静态文案当成真实写入成功。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Issues`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要只写“不能提交”却不把问题交给宿主/按钮禁用来处理；不要在 `locate` 没有对应字段时硬写 `path`；不要用 Issues 充当写入回执。 不要在没有真实预检返回时编造 `issues`、`message`、`path` 或错误码。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `items` | 问题数组 | 可选 | 静态问题；每项有 `severity` 和 `message`，可选 `path` |
| `bind` | 受限 JSON Pointer | 可选 | 绑定数据中的问题数组 |
| `rules` | 规则数组 | 可选 | 按绑定对象的相对路径检查 `empty` / `filled` / `always` |
| `verdict` | 对象 | 可选 | 按错误/警告数量显示 `blocked` / `warn` / `pass` 文案和分数 |
| `locate` | 布尔值 | 可选，默认 `false` | 显示定位按钮；需要问题带 `path` 且同卡有对应控件 |
| `label` | 字符串 | 可选 | 问题清单标题 |

## 注意事项

- 问题清单只负责展示；是否允许提交由宿主预检和按钮状态决定，不要只在文案里写「不能提交」。
- `locate` 只移动焦点，不会修改字段，也不会替用户确认。
