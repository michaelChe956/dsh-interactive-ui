# Badge 徽标

Badge 用一枚小色块承载"这条记录现在处于什么状态"，适合放在列表项、表格单元格或分组标题旁，只做展示，不接受用户操作。

## 基础用法

业务情境：用户在会话里问"我的工单都什么状态"。Agent 用一张卡片把三条合成工单和它们的状态一次列出来，用户直接读到"待派单 / 处理中 / 已超时"，不用逐条点开详情。

```json
{
  "title": "报修工单状态",
  "summary": "三条合成工单的处理进度，状态标签只读展示。",
  "view": {
    "modes": ["inline"],
    "root": "list",
    "components": [
      { "id": "list", "type": "Stack", "gap": 8, "children": ["row1", "row2", "row3"] },
      { "id": "row1", "type": "Stack", "direction": "horizontal", "gap": 8, "children": ["title1", "state1"] },
      { "id": "title1", "type": "Text", "text": "工单 A-1024 空调不制冷" },
      { "id": "state1", "type": "Badge", "text": "待派单", "tone": "neutral" },
      { "id": "row2", "type": "Stack", "direction": "horizontal", "gap": 8, "children": ["title2", "state2"] },
      { "id": "title2", "type": "Text", "text": "工单 A-1031 门禁刷卡失效" },
      { "id": "state2", "type": "Badge", "text": "处理中", "tone": "info" },
      { "id": "row3", "type": "Stack", "direction": "horizontal", "gap": 8, "children": ["title3", "state3"] },
      { "id": "title3", "type": "Text", "text": "工单 A-1042 走廊灯闪烁" },
      { "id": "state3", "type": "Badge", "text": "已超时", "tone": "danger" }
    ],
    "actions": []
  },
  "data": {}
}
```

标签正文写在 `text` 上，`tone` 只决定配色与图标，不改变文字。这张卡片没有任何动作声明，是纯展示卡。

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Badge`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：工单或登记状态

## 何时使用
当用户需要给列表项、表格单元格或标题旁显示一条简短状态，例如“待派单 / 处理中 / 已超时”时，调用 `ui_present` 用 `Badge` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Badge` 的 `text` 写状态文字，`tone` 选择 `neutral`、`info`、`success`、`warning`、`danger` 或 `accent`；可用 `showIn` 控制显示模式。
- 数据与权限：状态文字来自当前卡片的真实状态；`Badge` 不接受 `writable`，不要声明 `bind` 期待它自动改值。需要更新状态时重新创建或按协议支持的更新方式生成卡片。
- 动作与确认：`Badge` 没有动作，只做展示；需要用户点击时，在它旁边放 `Button`，并把动作声明在 `view.actions`。

## 之后怎么做
展示当前状态后继续后续内容；不要让“已超时”“处理中”这类标签被误当成工具已经完成的回执。

## 渲染自检
- 不要用颜色单独传达状态（每枚 Badge 同时保留文字）；不要把长句、操作说明或表单字段塞进 Badge。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Badge` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要给列表项、表格单元格或标题旁显示一条简短状态，例如“待派单 / 处理中 / 已超时”；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Badge` 的 `text` 写状态文字，`tone` 选择 `neutral`、`info`、`success`、`warning`、`danger` 或 `accent`；可用 `showIn` 控制显示模式。
4. 数据与权限：状态文字来自当前卡片的真实状态；`Badge` 不接受 `writable`，不要声明 `bind` 期待它自动改值。需要更新状态时重新创建或按协议支持的更新方式生成卡片。
5. 动作与确认：`Badge` 没有动作，只做展示；需要用户点击时，在它旁边放 `Button`，并把动作声明在 `view.actions`。
6. 结果处理：展示当前状态后继续后续内容；不要让“已超时”“处理中”这类标签被误当成工具已经完成的回执。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Badge`、字段路径、权限和动作。
8. 自检：不要用颜色单独传达状态（每枚 Badge 同时保留文字）；不要把长句、操作说明或表单字段塞进 Badge。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `Badge` | 必填 | 组件类型，决定渲染成状态标签 |
| `text` | 字符串 | 可选 | 标签正文。同一个组件上给了 `text` 时优先于 `label`。 |
| `label` | 字符串 | 可选 | 正文的备用写法，只在 `text` 缺失时生效。 |
| `tone` | `neutral` / `info` / `success` / `warning` / `danger` / `accent` | 可选，默认 `neutral` | 色调。决定配色、图标，以及读屏播报时用的中文状态词。 |
| `showIn` | 数组，元素为 `inline` 或 `fullscreen` | 可选 | 只在这些视图模式里显示；缺省时所有模式都显示。 |
| `writable` | 不支持 | — | 只有可绑定组件（`Choice`、`TextInput`、`NumberInput`、`DateInput`、`Form`）能声明写权限，Badge 声明会被协议拒绝。 |
| `bind` | 受限 JSON Pointer | 不建议 | 协议允许声明，但 Badge 不读取绑定路径，绑了也不会改变显示内容。 |

## 交互与数据

### 色调与读屏播报

`tone` 既是视觉信号，也是播报信号：五种带状态的色调各对应一个图标和一个中文状态词，读屏时按"状态词：正文"朗读，例如 `success` 的"已通过"会被读成"成功：已通过"。`neutral` 既没有图标也没有状态词，只读正文。图标本身对读屏隐藏，不会被念成符号，所以状态词必须由 `tone` 提供，不能指望图标。

六个色调的对应关系是固定的：`neutral` 无图标无状态词，`info` 是提示，`success` 是成功，`warning` 是警告，`danger` 是错误，`accent` 是强调。语义上建议只保留四到五个常用色调，把 `accent` 留给"需要人工插队关注"这类场景，不要用它表达普通状态。

卡片本身另有一个礼貌播报区，播报的是卡片状态（正在保存、修改已保存、预检已过期、提交中、结果待核对）和被拒绝的操作，不播报组件里的文字。Badge 的状态词走的是标签自身的可访问名称，两者不重复。

### 人工修改计数

`text` 或 `label` 里的 `{edited}` 会在这张卡渲染时被替换成当前整张卡里被人工修改过的路径数量，用来做"已人工修改 N 项"的提示。没有人改过时它会变成 0，这个占位符不会原样留在卡片里。表单自己的徽标统计的是该表单绑定子树内的修改数，与 Badge 的整卡计数不是一回事，别把两者的数字放在一起比较。

### 常见错误

- `tone` 写错不会让建卡失败，但该组件会降级成"无法显示的内容"这段占位文字，很容易被当成"样式没生效"。合法值只有上面六个。
- 正文写在 `label` 上能显示，但 `label` 在别的组件里是字段名的语义，混用会让后续维护者把正文当成字段标签。
- Badge 不能声明 `writable`，也不能靠 `bind` 拉取数据：它是一枚纯展示的静态标签。真要声明 `bind`，路径还得真实存在于 `data` 里，否则建卡被拒绝。

### 放进可交互卡片

Badge 自身不接收用户操作，也不发意图，所以放在带表单的卡片里时，它只负责"看"：用户在别处改值，标签文字不会跟着变。要让标签随内容变化，用 `ui_present` 另建一张卡。同一张卡里，Badge 通常和文本、输入组件并列，用来说明某个字段当前处于什么状态。

### 限制与更新方式

Badge 的文字写在组件声明里，`ui_update` 只能改数据值、改不了声明，所以想让状态文字变化，只能用 `ui_present` 另建一张卡。状态类信息的载体更适合 [Alert](Alert.md)；需要和数字、变化幅度一起呈现时用 [Metric](Metric.md)。
