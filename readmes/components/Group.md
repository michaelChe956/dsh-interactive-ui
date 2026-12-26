# Group 内容分组

把一组内容放进带标题和说明的区域，适合在卡片里区分「申请人信息」「材料清单」等段落。

## 基础用法

入托登记卡在基本信息之外，单独标出材料核对区域。

```json
{
  "title": "幼儿园资料核对",
  "summary": "请先核对材料，再继续填写。",
  "view": {
    "modes": ["inline"],
    "root": "group",
    "components": [
      { "id": "group", "type": "Group", "label": "材料清单", "description": "以下内容仅供老师核对。", "children": ["tip", "status"] },
      { "id": "tip", "type": "Text", "text": "入园登记表、出生证明和监护人联系方式。" },
      { "id": "status", "type": "Badge", "text": "待核对", "tone": "warning" }
    ],
    "actions": []
  },
  "data": {}
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Group`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：幼儿园资料核对

## 何时使用
当用户需要把申请信息、材料清单或核对项分成带标题的独立区域时，调用 `ui_present` 用 `Group` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Group` 设置 `label`、`description` 和 `children`，把同一类字段或说明放进一个组；一个子组件只能属于一个父节点。
- 数据与权限：`Group` 不绑定 `data`、不接受 `writable`，也不会自动校验；输入字段由子组件绑定路径，需要校验时用 `Form` 或在字段上声明 `required`、`issues`。
- 动作与确认：`Group` 本身不触发动作；需要继续、提交或取消时，把 `Button` 或 `ActionBar` 放进组内，并在 `view.actions` 声明动作。

## 之后怎么做
用户填写或查看分组内容后，按组内按钮的动作进入确认；不要把 Group 当成表单校验器，也不要在没有用户确认时调用写入工具。

## 渲染自检
- 不要用 Group 代替 Form 的 schema，或指望 Group 自动阻止无效提交；不要嵌套多个同名无意义分组。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Group` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要把申请信息、材料清单或核对项分成带标题的独立区域；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Group` 设置 `label`、`description` 和 `children`，把同一类字段或说明放进一个组；一个子组件只能属于一个父节点。
4. 数据与权限：`Group` 不绑定 `data`、不接受 `writable`，也不会自动校验；输入字段由子组件绑定路径，需要校验时用 `Form` 或在字段上声明 `required`、`issues`。
5. 动作与确认：`Group` 本身不触发动作；需要继续、提交或取消时，把 `Button` 或 `ActionBar` 放进组内，并在 `view.actions` 声明动作。
6. 结果处理：用户填写或查看分组内容后，按组内按钮的动作进入确认；不要把 Group 当成表单校验器，也不要在没有用户确认时调用写入工具。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Group`、字段路径、权限和动作。
8. 自检：不要用 Group 代替 Form 的 schema，或指望 Group 自动阻止无效提交；不要嵌套多个同名无意义分组。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `children` | 组件 ID 数组 | 必填 | 分组内容 |
| `label` | 字符串 | 可选 | 分组标题；省略时只显示边框和内容 |
| `description` | 字符串 | 可选 | 标题下的补充说明 |

## 注意事项

- Group 不改变字段值，也不自动校验；表单字段仍由 [Form](Form.md) 或输入组件声明。
- 需要页签切换时使用 [Tabs](Tabs.md)，需要多列对齐时使用 [Grid](Grid.md)。
