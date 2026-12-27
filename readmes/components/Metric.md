# Metric 指标

Metric 展示一个关键数值，加上它的单位和变化幅度，适合放在卡片顶部或一排指标里。

## 基础用法

业务情境：用户在会话里问"本月报销处理得怎么样"。Agent 建一张卡片给出三个合成指标：本月已通过金额、待审批笔数和相对上月的变化，用户一眼看到量级和趋势，不用点进明细。

```json
{
  "title": "本月报销概览",
  "summary": "三个合成指标反映本月报销的处理进度。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "gap": 12, "children": ["amount", "pending", "note"] },
      { "id": "amount", "type": "Metric", "label": "本月已通过金额", "value": "3,280.50", "unit": "元", "delta": "较上月 +12.5%", "trend": "up" },
      { "id": "pending", "type": "Metric", "label": "待审批笔数", "bind": "/pendingCount", "unit": "笔" },
      { "id": "note", "type": "Text", "tone": "muted", "text": "以上为演示数据，不代表真实业务结果。" }
    ],
    "actions": []
  },
  "data": {
    "pendingCount": 4
  }
}
```

`label` 是指标名，`value` 是数值，`unit` 是单位，`delta` 是变化说明，`trend` 决定变化用上升色还是下降色。`pending` 这个指标不写 `value`，改为 `bind` 到 `/pendingCount`，数值由 `data` 里的同名字段提供。

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Metric`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：本月报销概览

## 何时使用
当用户需要快速展示一个关键数值、单位和变化趋势，例如本月已通过金额或待审批笔数时，调用 `ui_present` 用 `Metric` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Metric` 的 `label` 写指标名，`value` 或 `bind` 提供数值，`unit` 写单位，`delta` 写变化说明，`trend` 选择 `up`、`down` 或 `flat`。
- 数据来源（本页示例）：每个数值都来自只读业务 MCP 的统计返回，不得由 Agent 编造。
  - 展示前调用只读工具 `get_reimbursement_stats`（工具名以当前会话实际可见的 MCP 工具清单为准），传入统计周期，返回形如 `{"approved_amount": 3280.5, "approved_amount_delta_text": "较上月 +12.5%", "approved_amount_trend": "up", "pending_count": 4}`。
  - 映射规则：`label` 用固定指标名“本月已通过金额”“待审批笔数”；第一个指标的 `value` 取 `approved_amount`，千分位由 Agent 侧格式化成 `"3,280.50"`（不带货币符号、不带“元”字）；`unit` 固定为“元”；`delta` 取返回的 `approved_amount_delta_text`（必须自带方向文字）；`trend` 取返回的 `approved_amount_trend`，只接受 `up`/`down`/`flat`。
  - 第二个指标用 `bind` 绑到 `/pendingCount`，`data.pendingCount` 写返回的 `pending_count`（数字 `4`），`unit` 固定为“笔”；不要给这个指标写 `value`，否则 `value` 会盖掉绑定值。
  - 本页基础示例的 `3,280.50`、`4`、`较上月 +12.5%` 是演示数据，实际业务必须换成 `get_reimbursement_stats` 的真实返回值，不得伪造数值或变化幅度。数值缺失时省略 `value`，或改用 `bind` 且绑定路径值为 `null`（渲染成 `—`）；不要把 `value` 直接写成 `null`（类型校验不通过），不要用 `0` 冒充。
- 数据与权限：`bind` 路径必须在 `data` 中存在；`value` 与 `bind` 同时出现时以 `value` 为准。`Metric` 只读，不接受 `writable`。
- 动作与确认：指标不声明动作；需要查看明细或提交操作时，在父 `Stack` 或 `Grid` 中另放 `Button`，并声明对应动作。

## 之后怎么做
展示统计数据后继续说明或等待用户操作；不要把变化趋势当作业务写入结果。统计数字需要刷新时重新调用 `get_reimbursement_stats`，并用 `ui_present` 另建一张卡，不要在旧卡上改写已经展示过的历史数值。

## 渲染自检
- 不要把单位写进 `value`（例如 `1280 元`），应拆成 `value: 1280` 和 `unit: 元`；不要编造 `delta` 或 `trend`，数值来源要可核实。
- 没有 `get_reimbursement_stats`（或等价只读统计工具）的真实返回时，不要填任何数值、`delta` 或 `trend`；`delta` 与 `trend` 的方向必须一致，且方向要同时出现在 `delta` 文字里。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写清只读统计工具返回的哪个字段对应每个 `Metric` 的哪个属性（`approved_amount` → `value`、`approved_amount_delta_text` → `delta`、`approved_amount_trend` → `trend`、`unit` 固定成什么）、以及千分位格式化由谁做；只写“展示指标”而不给真实字段来源和映射，Agent 会编造数值。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Metric` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要快速展示一个关键数值、单位和变化趋势，例如本月已通过金额或待审批笔数；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Metric` 的 `label` 写指标名，`value` 或 `bind` 提供数值，`unit` 写单位，`delta` 写变化说明，`trend` 选择 `up`、`down` 或 `flat`。业务 Skill 必须列出每个指标的只读数据来源：调用哪个只读业务 MCP 工具（例如 `get_reimbursement_stats`，工具名以当前会话实际可见的 MCP 工具清单为准）、读它的哪个返回字段、哪个字段进 `value`、哪个进 `delta`、哪个进 `trend`、`unit` 固定成什么。没有真实返回时不得给出任何数值、`delta` 或 `trend`，也不能让 Agent 猜。
4. 数据与权限：`bind` 路径必须在 `data` 中存在；`value` 与 `bind` 同时出现时以 `value` 为准，`value` 只接受字符串或数字，不要直接写 `null`。`Metric` 只读，不接受 `writable`。绑定到 `data` 的数值必须是只读工具真实返回的值，不能先用占位数字建卡再补。
5. 动作与确认：指标不声明动作；需要查看明细或提交操作时，在父 `Stack` 或 `Grid` 中另放 `Button`，并声明对应动作。这个动作在用户确认并收到 `IUI_AGENT_ACTION/1` 之后才调用对应的只读明细工具，`request_id` 使用该动作的 `operationId`；指标本身不产生动作，也不要在确认前发起查询。
6. 结果处理：展示统计数据后继续说明或等待用户操作；不要把变化趋势当作业务写入结果。统计值需要刷新时重新调用只读工具并另建卡片，不要就地改写已展示的历史数值。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Metric`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要把单位写进 `value`（例如 `1280 元`），应拆成 `value: 1280` 和 `unit: 元`；不要编造 `delta` 或 `trend`，数值来源要可核实。 不要在没有只读工具真实返回时填数值、单位或变化幅度；`delta` 与 `trend` 方向必须一致，且方向要写进 `delta` 文字。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `Metric` | 必填 | 组件类型，决定渲染成指标 |
| `label` | 字符串 | 可选 | 指标名，显示在数值上方。 |
| `value` | 字符串或数值 | 可选 | 指标数值。给了 `value` 时优先于 `bind` 取到的值。 |
| `unit` | 字符串 | 可选 | 单位，紧跟在数值后面，字号更小。 |
| `delta` | 字符串 | 可选 | 变化说明，显示在数值下方。 |
| `trend` | `up` / `down` / `flat` | 可选，默认 `flat` | 变化方向，决定 `delta` 的着色：上升用绿色、下降用红色、持平用中性色。 |
| `bind` | 受限 JSON Pointer | 可选 | 数值来源路径。绑定路径必须在 `data` 里真实存在，否则建卡被拒绝。 |
| `showIn` | 数组，元素为 `inline` 或 `fullscreen` | 可选 | 只在这些视图模式里显示；缺省时所有模式都显示。 |
| `writable` | 不支持 | — | 只有可绑定组件能声明写权限，Metric 声明会被协议拒绝。 |

## 交互与数据

### 数值格式

`value` 是数字时按原样输出，不做千分位、不做小数位补齐，也不带货币符号。要显示 `3,280.50` 这样的形式，得自己把数字格式化成字符串再传进来；直接传 `3280.5` 只会显示 `3280.5`。

数值缺失时显示占位符 `—`：绑定的路径在 `data` 里存在但值为 `null`，或者 `value` 是空字符串，都落到这个占位符。占位符是渲染层的兜底，不代表业务上的零，零要显式写 `0`。

### 变化幅度要自己写清方向

`trend` 只决定颜色，不改写 `delta` 文本。`delta` 里写什么就读到什么，"较上月 +12.5%" 里的加号、百分号和比较对象都得自己写全。颜色是视觉上的辅助信息，色觉障碍用户和读屏都拿不到它，所以升降方向必须同时出现在文字里，否则这条信息在无障碍通道上等于丢失。

`trend` 的三个值里，`flat` 没有单独着色，按中性色渲染。

### 读屏读到的顺序

Metric 没有额外的无障碍标记，读屏按视觉顺序读：指标名、数值、单位、变化说明。单位是数值后面的一小段文字，"3,280.50" 会被读成"三千二百八十点五零"加上"元"，所以单位的写法要短，单位前后的数值尽量用常规读法能读顺的数字。变化说明没有特殊标记，读屏按纯文本读，这也是为什么方向必须写进文字里。

### 绑定与更新

绑定的数值来自 `data`，路径必须真实存在。声明了 `bind` 但 `data` 里没有这条路径，建卡会被拒绝，报错指向"绑定路径在数据中不存在"。

只绑定、不写 `value` 时，数值取自该路径的当前值；两者都写则以 `value` 为准。

指标本身是只读的：`ui_update` 只能写允许 AI 写入的路径，只读组件的绑定路径不在其中，所以 Agent 不能直接改这个数值。要让指标变，最直接的办法是用 `ui_present` 另建一张卡。

### 常见错误

- `value` 传成对象或布尔值会渲染不出来，落成"无法显示的内容"占位文字。合法值只有字符串和有限数值。
- 把 `delta` 和 `trend` 弄反：写 `trend: "up"` 配 `delta: "较上月 -3%"`，颜色是上升绿、文字却在说下降。两者要一致。
- 期望 `unit` 参与数值计算，或期望 `value` 自带千分位，两者都不会发生，格式化在 Agent 这一侧做。
- 绑定路径写错层级（例如实际数据在 `/stats/pending` 而声明成 `/pending`），报的是路径不存在，而不是"数据为空"，排查时要先核对 `data` 的实际结构。

### 限制

Metric 不带动作，也不接受写权限声明，只是展示。需要给数值配一句说明时用 [Alert](Alert.md)；只想标一个状态词时用 [Badge](Badge.md)。
