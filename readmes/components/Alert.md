# Alert 提示条

Alert 是一块带色调的整条提示，用来在卡片里播报"当前处于什么状态"或"接下来要注意什么"，区别于只标一个词的 [Badge](Badge.md)。

## 基础用法

业务情境：用户在会话里说"把这三条工单标成已处理"。Agent 先建一张只读卡片说明哪些工单可以标、哪些还差一步，其中"还差一步"用警告色提示条单独占一行，避免用户以为整批都已生效。

```json
{
  "title": "工单处理结果",
  "summary": "两条工单已标记，工单 A-1042 还差一步。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "gap": 12, "children": ["done", "pending", "doneNote"] },
      { "id": "done", "type": "Alert", "label": "处理完成", "text": "工单 A-1024 与 A-1031 已标记为处理完成。", "tone": "success" },
      { "id": "pending", "type": "Alert", "label": "还差一步", "text": "工单 A-1042 需要先联系现场确认灯线路径，现在标记不生效。", "tone": "warning" },
      { "id": "doneNote", "type": "Text", "tone": "muted", "text": "以上为本次操作的合成结果。" }
    ],
    "actions": []
  },
  "data": {}
}
```

`label` 是提示条的标题，`text` 是正文，`tone` 决定配色与播报方式。标题可以省略，但省略后这条提示在读屏里就没有可读的名字，只剩正文。

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Alert`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：工单处理结果提示

## 何时使用
当用户需要看到哪些操作已完成、哪些还差一步或存在风险时，调用 `ui_present` 用 `Alert` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Alert` 的 `label` 写标题、`text` 写正文，`tone` 选择 `info`、`success`、`warning` 或 `danger`；可为不同视图模式设置 `showIn`。
- 数据来源：提示内容必须来自业务工具的真实返回。先调用只读工单工具（示例用 `list_tickets`，参数如 `ticket_ids` 或 `status`），读取每条工单返回的 `ticket_id`、`status` 和后端返回的 `message`/`reason`；`label` 写结论标题（如「处理完成」「还差一步」），`text` 写真实的工单号与原因。只有写入工具（示例用 `update_ticket_status`）返回成功后，才把对应工单写成 `success` 提示。工具名以当前会话实际可见的 MCP 工具清单为准。
- 状态 → `tone` 的固定映射（按工具返回的 `status` 值判断，不要凭感觉写）：`resolved`/`closed` → `success`；`pending`/`waiting_customer` → `warning`；`failed`/`overdue` → `danger`；其余状态（含 `in_progress`、`dispatching`）→ `info`。
- 本页示例的工单号与结论是合成的：示例中的「工单 A-1024」「A-1031」「A-1042」以及「需要先联系现场确认灯线路径」只是演示文案，底部那句「以上为本次操作的合成结果」也只属于文档示例。实际业务必须替换为工具返回的真实工单号和真实原因，禁止硬编码合成结论。
- 数据与权限：`Alert` 不接受 `writable`，也不读取 `bind`；提示内容由 Agent 根据真实状态写在 `text` 中。
- 动作与确认：`Alert` 不触发动作；本页示例的 `view.actions` 是空数组，不要凭空补一个写入动作。需要用户确认后续写入时，另建一张卡用 `Button` 或在 `ActionBar` 中声明 `kind: "agent"` 的动作，并在 Agent 收到 `IUI_AGENT_ACTION/1` 续接后才调用写入工具。

## 之后怎么做
把“已完成”“待处理”“有风险”如实展示；不要在没有工具结果时使用成功提示，也不要靠提示条阻止提交；不要伪造工单号、状态或成功文案。

## 渲染自检
- 不要写超过两三句的长说明（改用 Text 或 Group）；不要用 `bind` 期待动态更新，也不要在 Alert 上声明 `writable` 或 `actionId`。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写清提示文案来自哪个只读或业务 MCP 工具的哪个返回字段，并给出状态值 → `tone` 的固定映射；只写“根据真实状态写 text”而没有具体来源与映射，Agent 只能编造工单号和结论。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Alert` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要看到哪些操作已完成、哪些还差一步或存在风险；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Alert` 的 `label` 写标题、`text` 写正文，`tone` 选择 `info`、`success`、`warning` 或 `danger`；可为不同视图模式设置 `showIn`。Skill 必须写明提示内容的真实来源：调用哪个只读或业务 MCP 工具、读取返回的哪些字段（如 `ticket_id`、`status`、`message`），以及状态值 → `tone` 的固定映射表；示例里的工单号与结论必须标注为合成数据，不能让 Agent 硬编码。
4. 数据与权限：`Alert` 不接受 `writable`，也不读取 `bind`；提示内容由 Agent 根据真实状态写在 `text` 中。
5. 动作与确认：`Alert` 不触发动作；需要用户确认时，在下方放 `Button` 或在 `ActionBar` 中声明动作。若该 Skill 还会触发写入，必须写出 `projection[...]` → 业务 MCP 参数的具体映射，并写明 `request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`；不把 `label` 展示文案当业务值，用户确认前不调用写入工具。
6. 结果处理：把“已完成”“待处理”“有风险”如实展示；不要在没有工具结果时使用成功提示，也不要靠提示条阻止提交；不要伪造工单号、状态或成功文案。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Alert`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要写超过两三句的长说明（改用 Text 或 Group）；不要用 `bind` 期待动态更新，也不要在 Alert 上声明 `writable` 或 `actionId`。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀（示例里的 `list_tickets`、`update_ticket_status` 只是占位业务名，实际以会话可见清单为准）；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `Alert` | 必填 | 组件类型，决定渲染成提示条 |
| `label` | 字符串 | 可选 | 提示条标题，显示在正文上方，同时作为读屏播报的名字。 |
| `text` | 字符串 | 可选 | 提示条正文。省略时不渲染正文段落。 |
| `tone` | `info` / `success` / `warning` / `danger` | 可选，默认 `info` | 色调。`warning` 与 `danger` 是即时警示，`info` 与 `success` 是状态播报。 |
| `showIn` | 数组，元素为 `inline` 或 `fullscreen` | 可选 | 只在这些视图模式里显示；缺省时所有模式都显示。 |
| `writable` | 不支持 | — | 只有可绑定组件能声明写权限，Alert 声明会被协议拒绝。 |
| `bind` | 受限 JSON Pointer | 不建议 | 协议允许声明，但 Alert 不读取绑定路径，绑了也不会改变显示内容。 |

## 交互与数据

### 播报方式与色调的关系

四种色调分成两组，差别在读屏的播报时机：

- `info` 与 `success` 渲染为 `status` 角色，是礼貌播报：读屏会在当前朗读结束后补读这条提示，适合"处理完成""结果已保存"这类事后通知。
- `warning` 与 `danger` 渲染为 `alert` 角色，是即时播报：读屏会立刻打断当前朗读，适合"无法提交""有 N 项未通过校验"这类需要马上处理的阻断信息。

标题通过 `aria-labelledby` 关联到标题元素，所以读屏播报的是"标题：正文"的顺序。色调图标对读屏隐藏，不会被念成符号，因此标题里必须把状态说清楚，不要只靠颜色和图标区分严重程度。

`warning` 走橙色、`danger` 走红色，视觉上已经能区分，但两者都建议只在真的需要注意或阻断操作时使用：把每条提示都设成 `danger`，等于没有提示。

### 文本长度与换行

正文较长时按容器宽度换行，不会撑破卡片。提示条本身就是为整段说明设计的，如果内容超过两三句、还带小标题和列表，就该换用普通文本或分组组件，而不是堆进 Alert 的正文里。

### 常见错误

- `tone` 写错时建卡不会失败，但该组件会降级成"无法显示的内容"占位文字。合法值只有 `info`、`success`、`warning`、`danger` 四个，没有 `neutral`。
- 标题写在 `text` 里、正文写在 `label` 里，读屏会把整段正文念成提示条的名字，播报会变得又长又怪。
- 绑定路径必须真实存在于 `data` 里。声明了 `bind` 但 `data` 里没有这个路径，建卡会被拒绝，报错指向"绑定路径在数据中不存在"。
- Alert 不带任何动作。需要用户确认时，交给卡片里的动作组件去声明动作，不要试图靠 Alert 触发提交；动作的声明方式见 [动作](../actions.md)。

### 限制与更新方式

提示文字写在组件声明里，`ui_update` 只能改数据值、改不了声明，所以要换提示内容就得用 `ui_present` 另建一张卡。需要在卡片里显示一个数值和它的变化幅度时，用 [Metric](Metric.md) 而不是 Alert。
