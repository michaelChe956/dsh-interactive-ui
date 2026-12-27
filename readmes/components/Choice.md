# Choice 选择

让用户从一组选项里单选或多选。值是业务选项的稳定值，而不是显示标签；适合选择领取方式、班级或通知渠道。选中的 `value` 如何经过确认投影传给 Agent、MCP 和后端，见[高级功能](../advanced.md)中的“JSON、业务 Skill 与 Prompt 怎么配合”。

## 基础用法

入园助手请家长选择资料领取方式。用户选好后点击「确认继续」，选中的值会传给 Agent。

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

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Choice`；字段与 JSON 配置保持和上面的基础示例一致。实际业务要把下面示例中的具体 `value`/`label` 同步替换成自己的选项。

```skill
# 业务 Skill 片段：入园资料领取方式

## 何时使用
当用户需要从一组稳定的业务选项里单选或多选，例如领取方式、班级或通知渠道时，调用 `ui_present` 用 `Choice` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Choice` 设置 `options`（每项 `{value,label}`，`value` 是稳定业务值）、`bind`、`writable`；可选 `multi`、`display`（`radio` 或 `select`）、`inline`。单选的初值是选项值字符串（未选择时为 `null`），多选的初值是数组；单选没有清空入口——组件只写回被选中的 `value`，再次点击已选项不会写回 `null`，需要「无」时请提供一个显式选项；多选取消全部勾选写回空数组。
- 固定选项示例：本页示例的选项固定为 `{"value":"pickup","label":"到园领取"}` 与 `{"value":"digital","label":"电子版"}`；创建卡片时把这两项原样放进 `ui_present` 的 `options`。选项由后端决定时，先调用只读 MCP 获取 `{value,label}` 列表，不能猜。
- 数据与权限：`bind` 路径必须在 `data` 中存在；用户只能修改 `writable: "user"` 或 `"both"` 的字段。选项显示用 `label`，交回 Agent 的值必须是稳定的 `value`，不要把显示文案作为业务值。
- 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"` 及最小 `read` 路径（例如只读 `/method`）。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才按选择值调用业务 MCP（例如 `projection["/method"]` → `delivery_method`，`request_id` 使用 `operationId`）；不要把显示 `label` 传给 MCP，也不要在确认前调用写入工具。

## 之后怎么做
工具返回后才生成回执；结果未知时用原业务请求键查询，未确认或预检失败时不要继续写入。

## 渲染自检
- 不要写没有 `options` 的 Choice，不要让 `value` 随显示文案变化；不要省略 `view.actions`，不要把 `read` 写成模型看不到的字段。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把 `options` 的具体 `value`/`label` 写清楚，或者明确让 Agent 先调用只读 MCP 获取；只写“使用稳定 value”而没有具体值，Agent 无法可靠生成本场景的选项。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Choice` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要从一组稳定的业务选项里单选或多选，例如领取方式、班级或通知渠道；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Choice` 设置 `options`（每项 `{value,label}`，`value` 是稳定业务值）、`bind`、`writable`；可选 `multi`、`display`（`radio` 或 `select`）、`inline`。单选的初值是选项值字符串（未选择时为 `null`），多选的初值是数组；单选没有清空入口——组件只写回被选中的 `value`，再次点击已选项不会写回 `null`，需要「无」时请提供一个显式选项；多选取消全部勾选写回空数组。业务 Skill 必须列出具体 `options` 的 `value`/`label`，或要求先调用只读 MCP 查询，不能让 Agent 猜。
4. 数据与权限：`bind` 路径必须在 `data` 中存在；用户只能修改 `writable: "user"` 或 `"both"` 的字段。选项显示用 `label`，交回 Agent 的值必须是稳定的 `value`，不要把显示文案作为业务值。
5. 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"` 及最小 `read` 路径（例如只读 `/method`）。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才按选择值调用业务 MCP（例如 `projection["/method"]` → `delivery_method`，`request_id` 使用 `operationId`）；不要把显示 `label` 传给 MCP，也不要在确认前调用写入工具。
6. 结果处理：工具返回后才生成回执；结果未知时用原业务请求键查询，未确认或预检失败时不要继续写入。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Choice`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要写没有 `options` 的 Choice，不要让 `value` 随显示文案变化；不要省略 `view.actions`，不要把 `read` 写成模型看不到的字段。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `options` | `{value,label}[]` | 必填 | 可选项；`value` 是写回数据的值 |
| `bind` | 受限 JSON Pointer | 必填 | 绑定的数据路径，必须在 `data` 中存在 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，默认 `user` | 谁可以修改该值 |
| `multi` | 布尔值 | 可选，默认 `false` | 为 true 时多选，值为数组 |
| `inline` | 布尔值 | 可选，默认 `false` | 选项横向排布 |
| `display` | `radio` / `select` | 可选，默认 `radio` | 展示为单选/复选框或下拉选择 |
| `required` | 布尔值 | 可选，默认 `false` | 标为必填并显示星号 |
| `description` | 字符串 | 可选 | 字段说明 |
| `status` | `ok` / `warn` / `err` | 可选 | 字段状态样式 |
| `issues` | 问题数组 | 可选 | 字段旁的错误或警告 |

## 交互与数据

- 单选缺省值为选项值字符串（未选择为 `null`）；多选为选项值数组。单选没有清空入口：组件只写回被选中的 `value`，不会写回 `null`；多选取消全部勾选写回空数组。
- 用户修改会保存为草稿；只有带动作的按钮触发 `prepare` 和确认后才交给 Agent。
- `writable: "none"` 或 `"ai"` 时用户看到只读文本，不能在卡片里修改；`ai` 留给后续 `ui_update` 回写。
