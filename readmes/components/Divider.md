# Divider 分隔线

把卡片内容隔开，强调阅读段落边界；可带一行居中标题。

## 基础用法

登记卡先说明孩子的信息，再用分隔线引出「家长联系方式」部分。

```json
{
  "title": "入园登记",
  "summary": "分两部分核对幼儿资料。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["child", "line", "parent"] },
      { "id": "child", "type": "Text", "text": "幼儿信息：林小满，2022-08-20。" },
      { "id": "line", "type": "Divider", "label": "家长联系方式" },
      { "id": "parent", "type": "Text", "text": "监护人：测试家长，138-0000-0000。" }
    ],
    "actions": []
  },
  "data": {}
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Divider`；字段与 JSON 配置保持和上面的基础示例一致。示例中的幼儿与监护人信息是合成数据，实际业务必须由只读业务 MCP 的真实返回值替换。

```skill
# 业务 Skill 片段：入园登记分段

## 何时使用
当用户需要把幼儿信息和家长联系方式分成两个阅读段落时，调用 `ui_present` 用 `Divider` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：在 `Stack.children` 中放一个 `Divider`，可选 `label` 作为分隔线中间的标题；没有标题时只显示一条线。本场景的结构是固定的：`Stack` 的 `children` 为 `["child","line","parent"]`，`Divider` 的 `id` 为 `"line"`、`label` 为 `"家长联系方式"`；建卡时把这两个值原样写进 `ui_present`，不要让分隔线标题随会话变化。
- 数据与权限：`Divider` 不绑定 `data`、不接受 `writable`，也不触发动作。
- 数据来源：分段里的两段文字来自只读业务 MCP：先调用只读工具 `get_enrollment_detail`（工具名以当前会话实际可见的 MCP 工具清单为准），读取返回的 `child_name`、`birth_date`、`guardian_name`、`guardian_phone`，再拼成两段——幼儿段用 `child_name` 与 `birth_date` 拼成「幼儿信息：{child_name}，{birth_date}。」，监护人段用 `guardian_name` 与 `guardian_phone` 拼成「监护人：{guardian_name}，{guardian_phone}。」。示例里的「林小满」「2022-08-20」「测试家长」是合成数据，实际业务一律用 MCP 返回值替换；MCP 没返回的字段不要编造，直接说明缺哪一项。
- 动作与确认：`Divider` 没有 `actionId`；需要确认或继续时，在分隔线下方放 `Button` 或 `ActionBar`，并在 `view.actions` 声明动作。

## 之后怎么做
只负责视觉分段，展示后继续展示下一个子组件；不要用分隔线模拟校验或阻断提交。

## 渲染自检
- 不要为了分隔而打断同一组字段；不要把按钮或输入控件当成 Divider 的 children（它没有这个属性）。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写清只读业务 MCP 的工具名、它返回的具体字段，以及这些字段分别填进哪一段 `Text`；只写“把内容分段展示”而不给数据来源和字段映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Divider` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要把幼儿信息和家长联系方式分成两个阅读段落；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：在 `Stack.children` 中放一个 `Divider`，可选 `label` 作为分隔线中间的标题；没有标题时只显示一条线。本场景要写死 `Stack.children` 的 `["child","line","parent"]` 与 `Divider` 的 `id`/`label` 取值，让 Agent 原样放进 `ui_present`。
4. 数据与权限：`Divider` 不绑定 `data`、不接受 `writable`，也不触发动作。
5. 数据来源：必须写明两段文字的真实数据来源——调用哪个只读业务 MCP 工具（工具名以当前会话实际可见的 MCP 工具清单为准）、读取返回的哪些字段、分别映射到哪一段 `Text`；不能只写“展示幼儿和监护人信息”，也不许让 Agent 硬编码示例里的姓名、日期、联系方式或自行编造缺失字段。
6. 动作与确认：`Divider` 没有 `actionId`；需要确认或继续时，在分隔线下方放 `Button` 或 `ActionBar`，并在 `view.actions` 声明动作。
7. 结果处理：只负责视觉分段，展示后继续展示下一个子组件；不要用分隔线模拟校验或阻断提交。
8. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Divider`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
9. 自检：不要为了分隔而打断同一组字段；不要把按钮或输入控件当成 Divider 的 children（它没有这个属性）。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
10. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
11. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `label` | 字符串 | 可选 | 显示在分隔线中间的标题；省略时是一条细线 |

## 注意事项

- 分隔线没有数据绑定，也不会触发动作。
- 优先用于内容分段，不要用它模拟表单校验或阻断提交。
