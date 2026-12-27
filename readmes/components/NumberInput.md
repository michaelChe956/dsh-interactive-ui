# NumberInput 数字输入

需要用户填写数值时使用：出行人数、报销金额、件数、体重。字段值是数字，用户在卡片里改完并确认后，卡片把值交回 Agent。

## 基础用法

差旅助手请用户填写本次行程的出行人数与报销金额。用户在卡片里输入，点「确认提交」后，人数与金额随动作投影回到 Agent，Agent 用它们生成报销单。

```json
{
  "title": "差旅报销登记",
  "summary": "填写本次行程的出行人数与报销金额，确认后生成报销单。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "children": ["travellers", "amount", "submit"] },
      { "id": "travellers", "type": "NumberInput", "label": "出行人数", "bind": "/travellers", "writable": "user", "min": 1, "max": 9, "step": 1, "integer": true },
      { "id": "amount", "type": "NumberInput", "label": "报销金额", "bind": "/amount", "writable": "user", "min": 0, "max": 5000, "unit": "元", "description": "按票据合计填写" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/travellers", "/amount"] }
    ]
  },
  "data": { "travellers": 2, "amount": 1280 }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `NumberInput`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：差旅报销登记

## 何时使用
当用户需要填写数字，例如出行人数、报销金额、件数或体重时，调用 `ui_present` 用 `NumberInput` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `NumberInput` 绑定 `bind` 路径，按需设置 `min`、`max`、`step`、`integer`、`required` 和 `unit`；`data` 初值应为 JSON 数字（未填字段可为 `null`，本页示例为数字），`unit` 只负责显示，不进入数值。
- 本页示例的具体数字字段与取值范围（直接照抄，不要换成别的默认值）：
  - 出行人数：`bind: "/travellers"`、`writable: "user"`、`min: 1`、`max: 9`、`step: 1`、`integer: true`、不设 `unit`；`data.travellers` 初值 `2`。
  - 报销金额：`bind: "/amount"`、`writable: "user"`、`min: 0`、`max: 5000`、`unit: "元"`、`description: "按票据合计填写"`；`data.amount` 初值 `1280`。
  - 实际业务要换字段名、范围或单位时，同步改 `bind`、`data` 初值和 `view.actions` 的 `read`，三者保持一致。
- 数据与权限：`bind` 路径必须存在；建议把人数和金额分别绑定到 `/travellers`、`/amount`。用户清空数字输入时写回 `null`；超出 `min`/`max`、要求整数却输入小数或非法文本时不会写回新值。
- 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"` 且 `read` 只包含 `/travellers`、`/amount` 等业务字段。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才调用报销业务 MCP；金额单位由业务工具校验，不要自行换算。
- 投影到业务 MCP 参数的映射（数字类型必须保持一致）：
  - `projection["/travellers"]` → 报销写入工具 `submit_reimbursement` 的 `traveller_count`（JSON 整数；因为 `integer: true`，收到非整数按失败处理并让用户重填）。
  - `projection["/amount"]` → `submit_reimbursement` 的 `amount_yuan`（JSON 数字，单位为元；直接传投影里的数字，不带千分位、不带“元”字、不转成字符串）。
  - `request_id` 使用 `IUI_AGENT_ACTION/1` 里的 `operationId`，不要自造请求键；`label`（“出行人数”“报销金额”）只是展示文案，不能当业务值传。
  - 工具名以当前会话实际可见的 MCP 工具清单为准；用户确认前不得调用 `submit_reimbursement`。

## 之后怎么做
根据工具返回的真实金额或失败原因生成回执（成功时展示工具返回的 `reimbursement_id` 与实际金额）；结果未知时用 `request_id`（即 `operationId`）调只读查询工具核对，不要重复提交。

## 渲染自检
- 不要用字符串 `"2"`、带千分位或带“元”的文字作为初值；不要把 `unit` 拼进值；不要在输入被拒时告诉用户“已保存”。
- 不要把投影值转成字符串再传给 `submit_reimbursement`；`traveller_count` 必须是整数，`amount_yuan` 必须是数字；不要把展示 `label` 当作参数名或参数值。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写清每个数字字段的 `bind` 路径、`min`/`max`/`step`/`integer`/`unit` 的具体取值和 `data` 初值，以及 `projection["/..."]` 到业务 MCP 参数名的一一对应和数字类型；只写“使用数字输入”而没有具体字段与映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `NumberInput` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要填写数字，例如出行人数、报销金额、件数或体重；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `NumberInput` 绑定 `bind` 路径，按需设置 `min`、`max`、`step`、`integer`、`required` 和 `unit`；`data` 初值应为 JSON 数字（未填字段可为 `null`，本页示例为数字），`unit` 只负责显示，不进入数值。业务 Skill 必须列出本页每个数字字段的具体配置：`bind` 路径、`min`/`max`/`step`/`integer`/`unit` 的具体取值和 `data` 初值；这些数字要来自只读 MCP 查询或用户输入，不能让 Agent 猜范围、单位或初值。
4. 数据与权限：`bind` 路径必须存在；建议把人数和金额分别绑定到 `/travellers`、`/amount`。用户清空数字输入时写回 `null`；超出 `min`/`max`、要求整数却输入小数或非法文本时不会写回新值。`data` 初值应为 JSON 数字而不是字符串（未填字段可为 `null`），并且要与该路径的 `min`/`max`/`integer` 约束一致。
5. 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"` 且 `read` 只包含 `/travellers`、`/amount` 等业务字段。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才调用报销业务 MCP；金额单位由业务工具校验，不要自行换算。必须写出逐路径映射，例如 `projection["/travellers"]` → `submit_reimbursement` 的 `traveller_count`（整数）、`projection["/amount"]` → `amount_yuan`（数字，单位元）；`request_id` 使用该动作的 `operationId`，不要把展示 `label` 传给 MCP，也不要在确认前调用写入工具。
6. 结果处理：根据工具返回的真实金额或失败原因生成回执；不确定时用原请求键查询，不要重复提交。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `NumberInput`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要用字符串 `"2"`、带千分位或带“元”的文字作为初值；不要把 `unit` 拼进值；不要在输入被拒时告诉用户“已保存”。 不要把投影值转成字符串传给业务工具，也不要把 `label` 当参数名或参数值。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `NumberInput` | 必填 | 组件类型，决定渲染成数字输入框 |
| `label` | 字符串 | 可选，缺省显示「未命名字段」 | 字段名，显示在输入框上方 |
| `bind` | 受限 JSON Pointer，如 `/amount` | 必填 | 绑定的数据路径；必须在 `data` 里已经存在 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，缺省 `user` | 谁可以改这个值，见下文「只读与权限」 |
| `description` | 字符串 | 可选 | 字段下方的说明文字 |
| `required` | 布尔 | 可选，缺省 `false` | 标成必填，显示星号并写入原生必填属性 |
| `min` | 数字 | 可选 | 允许的最小值；小于它的输入不写回 |
| `max` | 数字 | 可选 | 允许的最大值；大于它的输入不写回 |
| `step` | 大于 0 的数字 | 可选 | 原生长步长属性，通常与 `integer` 搭配使用 |
| `integer` | 布尔 | 可选，缺省 `false` | 只接受整数，小数输入按无效处理；同时把移动端键盘换成数字键盘 |
| `unit` | 字符串 | 可选 | 输入框后面的单位后缀，只是展示，不参与取值 |
| `status` | `ok` / `warn` / `err` | 可选 | 字段的展示状态，例如标红 |
| `issues` | 数组，元素为 `{ "severity": "error", "message": "…" }` | 可选 | 声明的问题清单，显示在字段下方；`severity` 可取 `error` / `warning` / `info`，省略时按 `error` 处理 |
| `actionId` | 字符串 | 可选 | 引用 `view.actions` 里的动作 id；输入框本身不发动作，这个属性一般留给按钮用 |

## 交互与数据

### 值格式与写回时机

- 写回的是 JSON 数字（`2`、`1280`、`12.5`），不是字符串。初值也要给数字；用户把输入框清空时写回 `null`。
- 输入框自己解析文字：允许开头的正负号、整数、小数与科学计数法（`1.2e3`）。千分位逗号（`1,280`）、带单位文字（`1280元`）、全角数字都不合法。
- 每次按键都会解析一次：解析通过就立刻写回；解析不通过就不写回，字段保持原值，并在字段下方给出一句说明，同时播报这句话。
- 输入框失去焦点时会发出一次失焦意图；字段的「已修改」标记是在一次写入被接受、值确实发生变化之后才打上的。

### 越界与非法的处理

- 小于 `min` 时提示「不能小于 x」；大于 `max` 时提示「不能大于 y」；`integer` 为真而输入含小数时提示「请输入整数」；完全不是数字时提示「请输入有效的数字」。
- 这四种情况都不会把输入写回数据：用户改坏了字段，卡片里的值仍是改坏之前那一个，Agent 收到的也是那一个。
- `min` 与 `max` 的语义相反，把 `min` 设得比 `max` 大，任何输入都会命中一条越界提示；这种配置没有可用区间。
- `unit` 只是后缀，不进值：`1280` 后面挂上「元」，存进去的还是 `1280`。金额单位请放在 `unit` 里，不要写进输入内容。

### 只读与权限

- `writable` 缺省是 `user`：用户在卡片里可以直接改。
- `none` 与 `ai` 在卡片里按只读展示：值仍然会出现在动作投影里，但用户改不了。`ai` 是留给 Agent 用 `ui_update` 回写的位置，`none` 表示只展示、不回写。
- 只读时按数字的原样文字展示，`unit` 不再单独拼在后面。

### 常见错误

- 初值写成字符串 `"12"`：这个绑定路径的声明类型是数字，协议按现值类型判断后续变更，用户改成数字后会被拒（报「变更值类型不符」）。要用数字 `12`。
- 想让用户填「1,280」或「1280 元」：这类文字解析不出来，会被判成无效数字，输入框里的内容不会写回。要么让用户只填数字，要么把单位放进 `unit`。
- `integer` 与小数初值：`integer` 约束的是控件输入与提示，协议对这条路径只按数字校验，`12.5` 这样的初值不会被拦下；但用户一改动就按整数规则提示。
- `min` / `max` 想写成字符串 `"0"`，或 `step` 写成 `0`：这些属性只接受数字（`step` 还要大于 0），一旦不合规，整个组件的属性校验就不通过，这一项在卡片上会落成「无法显示的内容」，连输入框都不渲染。协议不拦这种写法，但卡片也用不上它。
- 给纯展示组件声明 `writable`，或把 `bind` 指向 `data` 里不存在的路径：都会被协议拒绝，原因见 [文本输入](TextInput.md) 的常见错误。

### 相关组件

- [文本输入](TextInput.md)：电话号码、单号这类既有数字又有固定前缀或分隔符的内容。
- [日期输入](DateInput.md)：出生日期、预约日期这类日期。

动作的种类与 `read` 的语义见 [动作与回执](../actions.md)。
