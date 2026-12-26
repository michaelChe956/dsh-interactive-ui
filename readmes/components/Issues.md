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
- 数据与权限：`Issues` 只读，不修改字段、不接受 `writable`；问题清单本身也不会替用户确认或提交。提交是否可点由宿主预检和按钮状态控制。
- 动作与确认：`Issues` 没有 `actionId`；把提交按钮放在它下方，并在 `view.actions` 中声明 `agent` 动作和所需 `read` 字段。用户修正问题并点击按钮后才走预检、确认与业务 MCP。

## 之后怎么做
展示问题后引导用户修正或重试；不要把“问题清单为空”或静态文案当成真实写入成功。

## 渲染自检
- 不要只写“不能提交”却不把问题交给宿主/按钮禁用来处理；不要在 `locate` 没有对应字段时硬写 `path`；不要用 Issues 充当写入回执。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Issues` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要在卡片上集中展示校验错误、警告或待确认提示，并允许用户定位到字段；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Issues` 的 `items` 列出 `{severity,message,path}`（`severity` 取 `error`/`warning`/`info`），或用 `bind`/`rules` 根据数据生成；需要定位时设置 `locate: true`，确保 `path` 对应同卡可交互字段。
4. 数据与权限：`Issues` 只读，不修改字段、不接受 `writable`；问题清单本身也不会替用户确认或提交。提交是否可点由宿主预检和按钮状态控制。
5. 动作与确认：`Issues` 没有 `actionId`；把提交按钮放在它下方，并在 `view.actions` 中声明 `agent` 动作和所需 `read` 字段。用户修正问题并点击按钮后才走预检、确认与业务 MCP。
6. 结果处理：展示问题后引导用户修正或重试；不要把“问题清单为空”或静态文案当成真实写入成功。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Issues`、字段路径、权限和动作。
8. 自检：不要只写“不能提交”却不把问题交给宿主/按钮禁用来处理；不要在 `locate` 没有对应字段时硬写 `path`；不要用 Issues 充当写入回执。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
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
