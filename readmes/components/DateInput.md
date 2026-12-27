# DateInput 日期输入

需要用户给出一个日期或日期时间时使用：出生日期、预约日期、到访时间。同一组件有两种形态：`date` 选日期，`date-time` 填带时区的完整时刻。

## 基础用法

入园助手请家长核对孩子的姓名与出生日期。用户在卡片里改完，点「确认提交」后，姓名与出生日期随动作投影回到 Agent，Agent 再据此调用登记服务。

```json
{
  "title": "新生入园信息登记",
  "summary": "请核对孩子姓名与出生日期，确认后再提交登记。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "children": ["child_name", "birth_date", "submit"] },
      { "id": "child_name", "type": "TextInput", "label": "孩子姓名", "bind": "/child_name", "writable": "user", "required": true },
      { "id": "birth_date", "type": "DateInput", "label": "出生日期", "bind": "/birth_date", "writable": "user", "min": "2015-01-01", "max": "2026-12-31", "description": "按出生证明填写" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/child_name", "/birth_date"] }
    ]
  },
  "data": { "child_name": "林小满", "birth_date": "2022-08-20" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `DateInput`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：新生入园信息登记

## 何时使用
当用户需要选择日期或填写日期时间，例如出生日期、预约日期或到访时间时，调用 `ui_present` 用 `DateInput` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `DateInput` 绑定 `bind` 路径；`format` 默认 `date`（值如 `2022-08-20`），要收时间时写 `format: "date-time"`，值必须含秒和时区偏移（如 `2022-08-20T09:30:00+08:00`）；`min`/`max` 用 `YYYY-MM-DD`，仅对 `date` 生效。
- 本页示例的具体取值：日期字段固定为 `label: "出生日期"`、`bind: "/birth_date"`、`writable: "user"`、`description: "按出生证明填写"`、`min: "2015-01-01"`、`max: "2026-12-31"`，`data` 初值 `"2022-08-20"`；同卡片里的姓名字段为 `TextInput` 的 `label: "孩子姓名"`、`bind: "/child_name"`、`writable: "user"`、`required: true`，初值 `"林小满"`（示例值，实际按你们业务替换）。动作声明固定为 `{"id": "submit", "kind": "agent", "read": ["/child_name", "/birth_date"]}`。建卡时原样写进 `ui_present`；换业务字段时 `bind` 路径与 `read` 列表要一起改。
- 数据与权限：`data` 初值应为日期字符串（未填字段可为 `null`，本页示例为日期字符串），不要写时间戳数字；用户清空时写回 `null`。`date-time` 在失焦时写回，协议不校验其时间形状，业务侧需要再校验时可在 `Form` 的 schema 写 `format: "date-time"`。
- 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"` 与需要的 `read` 路径（例如 `/child_name`、`/birth_date`）。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才调用业务 MCP。
- 参数映射（必须写死具体参数名和格式）：把 `projection["/child_name"]` 作为 `student_enroll` 的 `child_name` 参数，把 `projection["/birth_date"]` 作为 `student_enroll` 的 `birth_date` 参数；日期按原样字符串传（`YYYY-MM-DD`，如 `"2022-08-20"`），不要转成时间戳数字，不要改成 `2022/08/20`，也不要换成带时区的本地化格式；用户清空导致 `projection["/birth_date"]` 为 `null` 时，先按业务规则提示补填，不要传空值给登记工具。`request_id` 使用这条 `IUI_AGENT_ACTION/1` 的 `operationId`。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具。`student_enroll` 只是示例业务名，工具名以当前会话实际可见的 MCP 工具清单为准。

## 之后怎么做
以工具返回为准；如日期格式或范围不合业务规则，显示可操作的错误，不要把无效值包装成登记成功，也不要伪造登记编号。

## 渲染自检
- 不要写 `format: "datetime"` 或 `2022/08/20`；不要给 `date-time` 设置 `min`/`max` 并期待范围校验；不要在用户尚未失焦写入时读取旧值当作新值。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把日期字段路径（如 `/birth_date`）、日期格式（如 `YYYY-MM-DD`）和 `projection["/birth_date"]` → `student_enroll` 的 `birth_date` 这类参数映射写清楚；只写“调用业务 MCP”而没有具体格式与映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `DateInput` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要选择日期或填写日期时间，例如出生日期、预约日期或到访时间；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `DateInput` 绑定 `bind` 路径；`format` 默认 `date`（值如 `2022-08-20`），要收时间时写 `format: "date-time"`，值必须含秒和时区偏移（如 `2022-08-20T09:30:00+08:00`）；`min`/`max` 用 `YYYY-MM-DD`，仅对 `date` 生效。Skill 必须列出本场景的具体字段路径、日期格式与范围限制（例如 `bind: "/birth_date"`、`min`/`max` 的具体日期）；初值需要从后端取时，写明先调用哪个只读 MCP 工具的哪个返回字段，不能让 Agent 猜。
4. 数据与权限：`data` 初值应为日期字符串（未填字段可为 `null`，本页示例为日期字符串），不要写时间戳数字；用户清空时写回 `null`。`date-time` 在失焦时写回，协议不校验其时间形状，业务侧需要再校验时可在 `Form` 的 schema 写 `format: "date-time"`。日期值只能来自用户输入或只读 MCP 返回，不要由 Agent 推算或填写占位日期。
5. 动作与确认：在卡片中放 `Button` 或 `ActionBar` 引用 `actionId`，并在 `view.actions` 声明 `kind: "agent"` 与需要的 `read` 路径（例如 `/child_name`、`/birth_date`）。用户确认并收到 `IUI_AGENT_ACTION/1` 后，才调用业务 MCP。必须写出 `projection[...]` → 业务 MCP 参数的具体映射（例如 `projection["/child_name"]` → `student_enroll` 的 `child_name`、`projection["/birth_date"]` → `student_enroll` 的 `birth_date`），并写明 `request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`、日期按 `YYYY-MM-DD` 原样传；不把 `label` 展示文案当业务值，用户确认前不调用写入工具。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。
6. 结果处理：以工具返回为准；如日期格式或范围不合业务规则，显示可操作的错误，不要把无效值包装成登记成功，也不要伪造登记编号。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `DateInput`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要写 `format: "datetime"` 或 `2022/08/20`；不要给 `date-time` 设置 `min`/`max` 并期待范围校验；不要在用户尚未失焦写入时读取旧值当作新值。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀（示例里的 `student_enroll` 只是占位业务名，实际以会话可见清单为准）；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `DateInput` | 必填 | 组件类型，决定渲染成日期输入 |
| `label` | 字符串 | 可选，缺省显示「未命名字段」 | 字段名，显示在输入框上方 |
| `bind` | 受限 JSON Pointer，如 `/birth_date` | 必填 | 绑定的数据路径；必须在 `data` 里已经存在 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，缺省 `user` | 谁可以改这个值，见下文「只读与权限」 |
| `description` | 字符串 | 可选 | 字段下方的说明文字 |
| `required` | 布尔 | 可选，缺省 `false` | 标成必填，显示星号并写入原生必填属性 |
| `format` | `date` / `date-time` | 可选，缺省 `date` | `date` 是日历选择，`date-time` 是带时区的时刻文本 |
| `min` | 字符串，`YYYY-MM-DD` | 可选；`format` 为 `date-time` 时不生效 | 可选日期的最早一天 |
| `max` | 字符串，`YYYY-MM-DD` | 可选；`format` 为 `date-time` 时不生效 | 可选日期的最晚一天 |
| `status` | `ok` / `warn` / `err` | 可选 | 字段的展示状态，例如标红 |
| `issues` | 数组，元素为 `{ "severity": "error", "message": "…" }` | 可选 | 声明的问题清单，显示在字段下方；`severity` 可取 `error` / `warning` / `info`，省略时按 `error` 处理 |
| `actionId` | 字符串 | 可选 | 引用 `view.actions` 里的动作 id；输入框本身不发动作，这个属性一般留给按钮用 |

## 交互与数据

### 日期与日期时间的差异

| | `format: "date"`（缺省） | `format: "date-time"` |
| --- | --- | --- |
| 控件 | 原生日期控件，用户从日历里选 | 一段可编辑文本，直接键入完整时刻 |
| 值格式 | `2022-08-20` | `2022-08-20T09:30:00+08:00` |
| 写回时机 | 选中或清空就写回 | 失去焦点才写回；单行里按回车会失焦，等于提交 |
| `min` / `max` | 约束日历里可选的范围 | 不生效，不做范围校验 |
| 清空 | 写回 `null` | 写回 `null` |

- 原生日期控件给不出秒与时区偏移，所以 `date-time` 改用可编辑文本：内容原样写回，不裁剪、不改写，前后多余的空格也会一起存进去。
- `date-time` 的占位提示是 `YYYY-MM-DDTHH:mm:ss±HH:mm`：秒要写，末尾的 `Z` 或 `±HH:mm` 也要写，缺一不可。用东八区就写 `+08:00`。
- `date-time` 的文本不能换行；粘贴进来的富文本只取其中的文字。
- 写入被拒时，`date-time` 的原文同样留在控件里并标成「未保存」，不会被自动抹掉；字段右上角出现还原按钮，点它就回到原值。

要收「日期 + 时间」，把 `format` 写成 `date-time` 即可，其余属性与 `date` 形态一样：

```text
{ "id": "visit_at", "type": "DateInput", "label": "到访时间", "bind": "/visit_at", "writable": "user", "format": "date-time" }
```

### 值格式与写回时机

- 写回的是字符串：`"2022-08-20"`、`"2022-08-20T09:30:00+08:00"`。初值也要给字符串，不要给数字或时间戳。
- 用户清空控件时写回 `null`，不是空字符串。
- 协议对这条绑定路径按字符串类型接收，`date-time` 的文本形状（秒、时区偏移）不会在这里校验；要让宿主强制形状，可以在同一张卡里用 `Form` 绑到同一条路径，并在它的 schema 上写 `format: "date-time"`，协议的取值格式校验只作用在表单的绑定子树上。

### 只读与权限

- `writable` 缺省是 `user`：用户在卡片里可以直接改。
- `none` 与 `ai` 在卡片里按只读展示：值仍然会出现在动作投影里，但用户改不了。`ai` 是留给 Agent 用 `ui_update` 回写的位置，`none` 表示只展示、不回写。
- 只读时按原样文字展示：日期仍是 `2022-08-20`，日期时间仍是带偏移的完整串。

### 常见错误

- 要收「日期 + 时间」却忘了写 `format: "date-time"`：用户只能选到日期，时间丢失，收到的值里没有时刻。
- `date-time` 写成 `2022-08-20 09:30`：少了秒、少了时区偏移。规范写法是 `2022-08-20T09:30:00+08:00`，中间的 `T` 是大写。
- 给 `date-time` 设 `min` / `max` 期待它限范围：这一形态不读这两个属性，范围约束不会生效；需要范围就用 `date` 形态，或者在业务侧校验。
- `min` / `max` 写成 `2022/08/20` 这种斜杠格式：原生日期控件只认 `YYYY-MM-DD`，认不出的值会被控件忽略。
- 初值写成数字：这个绑定路径的声明类型是字符串，协议按现值类型判断后续变更，用户改成日期字符串后会被拒（报「变更值类型不符」）。
- `date-time` 里刚敲完就点确认：这段文本是失焦时才写回的。点确认按钮会让输入框先失焦再触发动作，正常不会丢；要用回车提交时，按回车同样会失焦写回。
- `format` 写成 `datetime` 之类的名字：只认 `date` 与 `date-time`，写错时这一项的属性校验不通过，卡片上落成「无法显示的内容」。

### 相关组件

- [文本输入](TextInput.md)：身份证号、单号这类固定格式的编号。
- [数字输入](NumberInput.md)：与日期一起出现的数量，如预约人数。

动作的种类与 `read` 的语义见 [动作与回执](../actions.md)。
