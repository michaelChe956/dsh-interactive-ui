# Button 按钮

触发一个已声明的动作，适合放在卡片底部、行内或操作栏中。按钮的动作类型由 `view.actions` 决定。

## 基础用法

登记卡上的「确认提交」引用一个 `agent` 动作，只把孩子姓名交给 Agent 继续处理。

```json
{
  "title": "确认孩子信息",
  "summary": "核对后把姓名交给助手。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "submit"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/name", "writable": "user" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit", "variant": "primary", "description": "只发送姓名" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/name"] }]
  },
  "data": { "name": "林小满" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Button`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：确认提交入园信息

## 何时使用
当用户需要确认、继续或进入下一步业务动作时，调用 `ui_present` 用 `Button` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Button` 设置非空 `label` 和必填 `actionId`，可选 `variant`、`icon`、`description`、`disabled`、`loading` 与 `payload`；`actionId` 必须已在 `view.actions` 中声明。
- 本页示例的具体取值：按钮固定为 `label: "确认提交"`、`variant: "primary"`、`actionId: "submit"`、`description: "只发送姓名"`；它读取的字段由 `TextInput` 承担，固定为 `label: "孩子姓名"`、`bind: "/name"`、`writable: "user"`，`data` 初值为 `{"name": "林小满"}`（示例姓名，实际按你们业务替换）。动作声明固定为 `{"id": "submit", "kind": "agent", "read": ["/name"]}`。建卡时原样写进 `ui_present`；换业务字段时 `bind` 路径与 `read` 列表要一起改。
- 数据与权限：动作要读取的字段来自输入组件的 `bind` 数据，并在 `view.actions[].read` 中逐项列出；不要把用户看不到或未确认的字段加入 `read`。
- 动作与确认：业务写入使用 `kind: "agent"` 动作：用户点击后先由宿主预检和确认，确认后才会收到 `IUI_AGENT_ACTION/1`。收到该续接消息后，按业务 Skill 调用当前可见的 MCP 业务工具；不要在点击时直接写数据库或 API。
- 参数映射（必须写死具体参数名）：把 `projection["/name"]` 作为 `student_enroll` 的 `child_name` 参数传入，`request_id` 使用这条 `IUI_AGENT_ACTION/1` 的 `operationId`。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具。`student_enroll` 只是示例业务名，工具名以当前会话实际可见的 MCP 工具清单为准。不要把 `label`（如「孩子姓名」「确认提交」）当业务值传给 MCP。内联 `agent` 动作不要声明 `payload`（非空会在预检被 `INVALID_FIELD` 拒绝）；要交给 Agent 的值写进 `data` 并在 `read` 里声明。

## 之后怎么做
根据业务 MCP 的真实结果创建 `Receipt` 或更新预留字段；结果未知时用原业务请求键查询，不重发、不伪造编号。

## 渲染自检
- 不要把 `actionId` 指向不存在的动作；不要写 `tool` 动作强行绕过审批；不要使用 `disabled: false` 掩盖未保存草稿或校验问题；不要把业务工具和本地动作混为一谈。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把按钮读取的字段路径（如 `/name`）和 `projection["/name"]` → `student_enroll` 的 `child_name` 这类参数映射写清楚；只写“调用业务 MCP”而没有具体参数名，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Button` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要确认、继续或进入下一步业务动作；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Button` 设置非空 `label` 和必填 `actionId`，可选 `variant`、`icon`、`description`、`disabled`、`loading` 与 `payload`；`actionId` 必须已在 `view.actions` 中声明。Skill 必须列出本场景的具体字段路径与文案（例如 `bind: "/name"`、`label: "孩子姓名"`、按钮 `label` 与 `description`）；初值需要从后端取时，写明先调用哪个只读 MCP 工具的哪个返回字段，不能让 Agent 猜。
4. 数据与权限：动作要读取的字段来自输入组件的 `bind` 数据，并在 `view.actions[].read` 中逐项列出；不要把用户看不到或未确认的字段加入 `read`。
5. 动作与确认：业务写入使用 `kind: "agent"` 动作：用户点击后先由宿主预检和确认，确认后才会收到 `IUI_AGENT_ACTION/1`。收到该续接消息后，按业务 Skill 调用当前可见的 MCP 业务工具；不要在点击时直接写数据库或 API。必须写出 `projection[...]` → 业务 MCP 参数的具体映射（例如 `projection["/name"]` → `student_enroll` 的 `child_name`），并写明 `request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`；不把 `label` 展示文案当业务值，用户确认前不调用写入工具。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。内联 `agent` 动作不要声明 `payload`（非空会在预检被 `INVALID_FIELD` 拒绝）；要交给 Agent 的值写进 `data` 并在 `read` 里声明。
6. 结果处理：根据业务 MCP 的真实结果创建 `Receipt` 或更新预留字段；结果未知时用原业务请求键查询，不重发、不伪造编号。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Button`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要把 `actionId` 指向不存在的动作；不要写 `tool` 动作强行绕过审批；不要使用 `disabled: false` 掩盖未保存草稿或校验问题；不要把业务工具和本地动作混为一谈。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀（示例里的 `student_enroll` 只是占位业务名，实际以会话可见清单为准）；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `label` | 非空字符串 | 必填 | 按钮文字 |
| `actionId` | 字符串 | 必填 | 引用 `view.actions` 中的动作 |
| `variant` | `primary` / `secondary` / `ghost` / `danger` | 可选，默认 `secondary` | 外观风格 |
| `icon` | 字符串 | 可选 | 按钮前的短图标文字 |
| `description` | 字符串 | 可选 | 按钮下方的辅助说明 |
| `disabled` | 布尔值 | 可选，默认 `false` | 手动禁用 |
| `loading` | 布尔值 | 可选，默认 `false` | 显示处理中并阻止重复点击 |
| `payload` | 普通对象 | 可选 | 随动作发送到宿主动作的 `input`。内联 `agent` 动作不要声明 `payload`：宿主对 `agent` 动作没有输入白名单，非空 `payload` 会在预检时被 `INVALID_FIELD` 拒绝；需要交给 Agent 的数据请写进 `data` 并用 `view.actions[].read` 声明 |

## 注意事项

- 动作必须已在 `view.actions` 中声明，否则整张卡校验不通过。
- `agent` 动作只会把读到的字段和旧版数据带入后续对话；真正的写操作应由业务 MCP 执行并返回回执。
