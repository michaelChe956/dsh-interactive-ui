# ActionBar 操作栏

把说明文字、未保存提示和主要操作放在卡片底部。可以让主按钮在草稿未保存或校验未通过时禁用。

## 基础用法

登记卡填写姓名后，底部显示「确认提交」；如果还有未保存修改，操作栏会提示并禁用主按钮。

```json
{
  "title": "填写入园信息",
  "summary": "请填写姓名后提交。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "bar"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/name", "writable": "user", "required": true },
      { "id": "bar", "type": "ActionBar", "label": "确认无误后继续", "actionId": "submit", "actionLabel": "确认提交" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/name"] }]
  },
  "data": { "name": "" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `ActionBar`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：表单底部确认操作栏

## 何时使用
当用户需要在表单底部集中显示说明、未保存提示和主要操作按钮时，调用 `ui_present` 用 `ActionBar` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `ActionBar` 的 `label` 写说明、`actionId` 指向动作、`actionLabel` 写按钮文字，默认 `requireSubmittable: true`；可选 `children` 放附加按钮，每个子组件只能有一个父节点。
- 本页示例的具体取值：操作栏固定为 `label: "确认无误后继续"`、`actionLabel: "确认提交"`、`actionId: "submit"`；被操作的字段由旁边的 `TextInput` 承担，固定为 `label: "孩子姓名"`、`bind: "/name"`、`writable: "user"`、`required: true`，`data` 初值为 `{"name": ""}`。建卡时把这几项原样写进 `ui_present`；换成你们业务的字段时，`bind` 路径、字段标签和动作 `read` 列表必须一起改。
- 数据与权限：`ActionBar` 不绑定字段值、不接受 `writable`；字段由旁边的输入组件负责。数据未保存、存在阻断问题或被拒输入时，操作栏会根据 `requireSubmittable` 禁用主按钮。
- 动作与确认：`actionId` 必须在 `view.actions` 中声明为 `agent` 动作（本页为 `{"id": "submit", "kind": "agent", "read": ["/name"]}`），`read` 只列本次需要的最小字段。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才调用业务 MCP：把 `projection["/name"]` 作为 `student_enroll` 的 `child_name` 参数传入，`request_id` 使用这条 `IUI_AGENT_ACTION/1` 的 `operationId`；工具名以当前会话实际可见的 MCP 工具清单为准。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具。不要把 `requireSubmittable` 设成 false 来绕过校验。

## 之后怎么做
只有业务工具返回真实结果才更新回执或状态；不确定时使用原请求键查询，不要自动重发写入。

## 渲染自检
- 不要写未声明的 `actionId`；不要在同一底部放一个 ActionBar 和一个重复提交按钮；不要用本地 action 代替需要用户确认的业务调用。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把本场景的具体字段（这里是 `/name`）、操作栏说明文案与 `actionLabel` 写清楚，并给出 `projection["/name"]` → `student_enroll` 的 `child_name` 这类具体映射；只写“调用业务 MCP”而没有具体字段和参数映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `ActionBar` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要在表单底部集中显示说明、未保存提示和主要操作按钮；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `ActionBar` 的 `label` 写说明、`actionId` 指向动作、`actionLabel` 写按钮文字，默认 `requireSubmittable: true`；可选 `children` 放附加按钮，每个子组件只能有一个父节点。Skill 必须列出本场景的具体字段路径与文案（例如 `bind: "/name"`、`label: "孩子姓名"`、操作栏 `label` 与 `actionLabel`）；初值需要从后端取时，写明先调用哪个只读 MCP 工具的哪个返回字段，不能让 Agent 猜。
4. 数据与权限：`ActionBar` 不绑定字段值、不接受 `writable`；字段由旁边的输入组件负责。数据未保存、存在阻断问题或被拒输入时，操作栏会根据 `requireSubmittable` 禁用主按钮。
5. 动作与确认：`actionId` 必须在 `view.actions` 中声明为 `agent` 动作，`read` 只列本次需要的最小字段；用户确认并收到 `IUI_AGENT_ACTION/1` 后，才调用业务 MCP。必须写出 `projection[...]` → 业务 MCP 参数的具体映射（例如 `projection["/name"]` → `student_enroll` 的 `child_name`），并写明 `request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`；不把 `label` 展示文案当业务值，用户确认前不调用写入工具。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。不要把 `requireSubmittable` 设成 false 来绕过校验。
6. 结果处理：只有业务工具返回真实结果才更新回执或状态；不确定时使用原请求键查询，不要自动重发写入。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `ActionBar`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要写未声明的 `actionId`；不要在同一底部放一个 ActionBar 和一个重复提交按钮；不要用本地 action 代替需要用户确认的业务调用。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀（示例里的 `student_enroll` 只是占位业务名，实际以会话可见清单为准）；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `label` | 字符串 | 可选 | 操作栏左侧的说明 |
| `actionId` | 动作 ID | 可选 | 主按钮引用的动作；未设置时只显示说明 |
| `actionLabel` | 字符串 | 可选，默认「继续」 | 主按钮文字 |
| `requireSubmittable` | 布尔值 | 可选，默认 `true` | 草稿未保存、存在阻断问题或被拒输入时禁用主按钮 |
| `children` | 组件 ID 数组 | 可选 | 放在同一行的附加按钮；每个子组件只能有一个父节点 |

## 注意事项

- 只读的 `actionId` 仍要做预检和确认，不能把它当成本地无副作用按钮。
- 有被拒输入时操作栏会显示「有未保存的输入」；请让用户修正或还原后再提交。
