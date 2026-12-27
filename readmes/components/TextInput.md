# TextInput 单行文本输入

需要用户填写一段自由文本时使用：姓名、备注、地址、关键词、原因。字段值是字符串，用户在卡片里改完并确认后，卡片把值交回 Agent。

## 基础用法

客服助手请用户补全寄件人姓名，并附一句包装要求。用户在卡片的两个输入框里直接输入，点「确认提交」后，姓名与备注随动作投影回到 Agent，Agent 用它们继续生成寄件单。

```json
{
  "title": "核对寄件信息",
  "summary": "请填写寄件人姓名与备注，确认后继续生成寄件单。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "children": ["sender_name", "remark", "submit"] },
      { "id": "sender_name", "type": "TextInput", "label": "寄件人姓名", "bind": "/sender_name", "writable": "user", "placeholder": "例如：张三", "required": true },
      { "id": "remark", "type": "TextInput", "label": "备注", "bind": "/remark", "writable": "user", "multiline": true, "rows": 4, "maxLength": 200, "description": "写清楚物品与包装要求" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/sender_name", "/remark"] }
    ]
  },
  "data": { "sender_name": "", "remark": "两箱书籍，纸箱加固" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `TextInput`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：寄件信息或登记姓名

## 何时使用
当用户需要填写自由文本，例如姓名、备注、地址或原因时，调用 `ui_present` 用 `TextInput` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `TextInput` 绑定 `bind` 路径，并按需设置 `writable`、`required`、`placeholder`、`multiline`、`rows`、`maxLength` 和 `inputMode`；`data` 初值通常为字符串（未填字段可为 `null`，本页示例为字符串）。
- 本场景的两个字段：`sender_name` 写 `bind: "/sender_name"`、`writable: "user"`、`required: true`、`placeholder: "例如：张三"`；`remark` 写 `bind: "/remark"`、`writable: "user"`、`multiline: true`、`rows: 4`、`maxLength: 200`、`description: "写清楚物品与包装要求"`。`data` 初值写 `{"sender_name": "", "remark": "两箱书籍，纸箱加固"}`，两个初值都是字符串。
- 初值的真实来源：示例里的「两箱书籍，纸箱加固」是合成数据，实际业务替换成你们的值；如果初值要来自后端，先调用只读 MCP（例如 `get_shipment_draft`，工具名以当前会话实际可见的 MCP 工具清单为准）取回 `sender_name`、`remark` 再填进 `data`，不能让 Agent 猜。
- 数据与权限：`bind` 路径必须存在；用户的修改先保存在草稿中，只有带动作的按钮触发预检和确认后才交给 Agent。需要多行备注时写 `multiline: true`，不要把长文本强塞进单行输入。
- 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`（例如 `actionId: "submit"`），并在 `view.actions` 声明 `kind: "agent"`，`read` 只列本次业务需要的路径（例如 `read: ["/sender_name", "/remark"]`）。用户确认后收到 `IUI_AGENT_ACTION/1` 才调用业务 MCP。
- 投影到 MCP 参数的映射（未清空时两个参数都保持字符串）：
  - `projection["/sender_name"]` → 业务工具的 `sender_name` 参数（例如 `submit_shipment` 的 `sender_name`）
  - `projection["/remark"]` → 业务工具的备注参数（例如 `submit_shipment` 的 `packaging_note`），多行备注原样传字符串
  - `request_id` 使用当次 `IUI_AGENT_ACTION/1` 的 `operationId`；不要把 `placeholder`（「例如：张三」）或 `label`（「寄件人姓名」）当业务值传出去。
  - 用户把输入框清空时写回的是 `null`，提交时按业务约定传 `null` 或空字符串，不要传字符串 `"null"`；两个参数都不要转成数字或对象。

## 之后怎么做
使用工具返回的真实结果生成回执；失败或超时只说明不确定，按原请求键查询，不重复写入。

## 渲染自检
- 不要用 TextInput 展示只读说明（用 Text）；不要把值写成数字或对象；不要读取未在页面出现、也未被用户确认的隐藏字段。
- 检查 `projection` 取到的两个值在未清空时都是字符串（清空时为 `null`，按业务约定处理），`sender_name` 非空（`required: true`），`remark` 不超过 `maxLength: 200`；不要把 placeholder 或示例初值当成用户填写的结果。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把两个字段的 `bind` 路径、约束（`required`、`multiline`、`maxLength`）、初值来源和 `projection` 路径到 MCP 参数的映射写清楚；只写“收集自由文本”而没有具体字段和映射，Agent 无法可靠拼装参数。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `TextInput` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要填写自由文本，例如姓名、备注、地址或原因；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `TextInput` 绑定 `bind` 路径，并按需设置 `writable`、`required`、`placeholder`、`multiline`、`rows`、`maxLength` 和 `inputMode`；`data` 初值通常为字符串（未填字段可为 `null`，本页示例为字符串）。业务 Skill 必须列出本场景的具体字段路径与约束（例如 `/sender_name` 必填、`/remark` 多行且 `maxLength: 200`）、`data` 初值，或要求先调用只读 MCP 获取初值；不能让 Agent 猜字段名或把 placeholder 当初值。
4. 数据与权限：`bind` 路径必须存在；用户的修改先保存在草稿中，只有带动作的按钮触发预检和确认后才交给 Agent。需要多行备注时写 `multiline: true`，不要把长文本强塞进单行输入。
5. 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"`，`read` 只列本次业务需要的路径（例如 `/sender_name`、`/remark`）。用户确认后收到 `IUI_AGENT_ACTION/1`，再把 `projection["/sender_name"]` 映射到业务 MCP 的 `sender_name` 参数、`projection["/remark"]` 映射到备注参数（例如 `submit_shipment` 的 `packaging_note`），`request_id` 使用 `operationId`；未清空时两个参数保持字符串，清空时按业务约定传 `null` 或空字符串，不传 `label` 或 placeholder，用户确认前不得调用写入工具。
6. 结果处理：使用工具返回的真实结果生成回执；失败或超时只说明不确定，按原请求键查询，不重复写入。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `TextInput`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要用 TextInput 展示只读说明（用 Text）；不要把值写成数字或对象；不要读取未在页面出现、也未被用户确认的隐藏字段。检查 `projection` 取到的值在未清空时都是字符串（清空时为 `null`，按业务约定处理），必填项非空，长文本不超过 `maxLength`。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；只读查询工具（如 `get_shipment_draft`）与写入工具分开，用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `TextInput` | 必填 | 组件类型，决定渲染成文本框 |
| `label` | 字符串 | 可选，缺省显示「未命名字段」 | 字段名，显示在输入框上方 |
| `bind` | 受限 JSON Pointer，如 `/sender_name` | 必填 | 绑定的数据路径；必须在 `data` 里已经存在 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，缺省 `user` | 谁可以改这个值，见下文「只读与权限」 |
| `description` | 字符串 | 可选 | 字段下方的说明文字 |
| `required` | 布尔 | 可选，缺省 `false` | 标成必填，显示星号并写入原生必填属性 |
| `placeholder` | 字符串 | 可选 | 输入框为空时的占位提示 |
| `maxLength` | 整数 1–10000 | 可选 | 最多可输入的字符数，超出的按键不进入输入框 |
| `minLength` | 整数 0–10000 | 可选 | 最小长度，作为原生校验属性交给浏览器 |
| `inputMode` | `text` / `email` / `url` / `tel` / `search` | 可选，缺省 `text` | 键盘类型提示，邮箱、网址、电话用对应项更快唤起合适的输入法 |
| `multiline` | 布尔 | 可选，缺省 `false` | 渲染成多行文本域 |
| `rows` | 整数 2–20 | 可选；`multiline` 为真且未给时按 3 行渲染 | 多行文本域的可见行数 |
| `status` | `ok` / `warn` / `err` | 可选 | 字段的展示状态，例如标红 |
| `issues` | 数组，元素为 `{ "severity": "error", "message": "…" }` | 可选 | 声明的问题清单，显示在字段下方；`severity` 可取 `error` / `warning` / `info`，省略时按 `error` 处理 |
| `actionId` | 字符串 | 可选 | 引用 `view.actions` 里的动作 id；输入框本身不发动作，这个属性一般留给按钮用 |

## 交互与数据

### 值格式与写回时机

- 写回的是字符串。用户把输入框清空时写回 `null`，不是空字符串；初值也用字符串或 `null`，不要给数字。
- 单行文本框每次按键就写回一次；多行文本域同样每次输入都写回，回车只用来换行。
- 输入框失去焦点时会发出一次失焦意图；字段的「已修改」标记是在一次写入被接受、值确实发生变化之后才打上的。
- `multiline` 为真时 `rows` 决定行数，未给按 3 行；`multiline` 为假时 `rows` 不起作用。
- 写入被拒时（例如卡片出现版本冲突），输入框里的原文会留着并标成「未保存」，不会被自动抹掉；字段右上角出现还原按钮，点它就回到原值。

### 输入法（组合输入）

- 中文、日文等输入法在拼音还没上屏时处于「组合中」：这段时间只更新输入框里的草稿，既不写进卡片数据，也不产生编辑。
- 组合结束后，整段文字作为一次编辑写回。所以拼音中间态（`zhong`）不会留在数据里，用户看到的和 Agent 收到的都是上屏之后的中文。
- 同一路径组字期间，卡片不做还原操作；等组合结束后再生效。

### 只读与权限

- `writable` 缺省是 `user`：用户在卡片里可以直接改。
- `none` 与 `ai` 在卡片里按只读展示：值仍然会出现在动作投影里，但用户改不了。`ai` 是留给 Agent 用 `ui_update` 回写的位置，`none` 表示只展示、不回写。
- `both` 表示用户与 Agent 都能写。
- 只读状态下不渲染输入框，placeholder、字数限制这些交互也一并消失。

### 常见错误

- `bind` 指向 `data` 里没有的路径：建卡被拒绝，报「绑定路径在数据中不存在」。建卡时就把每个绑定路径的初值放进 `data`。
- 初值写成数字：这个绑定路径的声明类型是字符串，协议按现值类型判断后续变更，用户改成文字后会被拒（报「变更值类型不符」）。
- 给 `Text` 这类纯展示组件声明 `writable`：协议拒绝，报「只有可绑定组件才能声明写权限」。写权限只能给 `TextInput`、`NumberInput`、`DateInput`、`Choice` 与 `Form`。
- 动作没被任何组件引用，或按钮引用了没声明的动作 id：建卡失败。`view.actions` 里的每个 id 都要有组件用 `actionId` 指过去。
- `read` 里的路径不是受限 JSON Pointer（不以 `/` 开头、含 `~` 或空段）：协议拒绝。路径要写成 `/sender_name` 这种形式。
- 动作的 `read` 列了卡片里没有的路径：动作照样能触发，但投影里不会有这个键的值，等于白列。
- `rows` 超过 20、`maxLength` 超过 10000、`inputMode` 写成不存在的值：这一项的属性校验不通过，卡片上会落成「无法显示的内容」，连输入框都不渲染。允许范围见上面的属性表。

### 相关组件

- [数字输入](NumberInput.md)：人数、金额、件数这类数值。
- [日期输入](DateInput.md)：出生日期、预约日期这类日期。

动作的种类与 `read` 的语义见 [动作与回执](../actions.md)。
