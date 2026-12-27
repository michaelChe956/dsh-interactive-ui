# Table 表格

展示一组结构化记录，例如登记名单、申请记录或审批结果。可以声明列、表头、行键、每页行数和排序列。

## 基础用法

幼儿园老师查看一批合成的入园登记记录，按姓名和班级显示，并允许翻页查看。

```json
{
  "title": "入园登记记录",
  "summary": "请核对当前页的登记名单。",
  "view": {
    "modes": ["inline"],
    "root": "table",
    "components": [
      {
        "id": "table",
        "type": "Table",
        "label": "登记名单",
        "columns": ["name", "class", "state"],
        "headers": { "name": "幼儿姓名", "class": "班级", "state": "状态" },
        "rowKey": "id",
        "rows": [
          { "id": "s1", "name": "林小满", "class": "小班", "state": "已登记" },
          { "id": "s2", "name": "测试小禾", "class": "中班", "state": "待核对" }
        ],
        "pageSize": 5,
        "sortable": ["name", "class"],
        "emptyText": "暂无登记记录"
      }
    ],
    "actions": []
  },
  "data": {}
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Table`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：入园登记记录列表

## 何时使用
当用户需要展示一批结构化记录，例如登记名单、申请记录或审批结果时，调用 `ui_present` 用 `Table` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Table` 指定非空且不重复的 `columns`（最多 50 列），数据放在 `rows` 或通过 `bind` 读取；可选 `headers` 写中文表头、`rowKey` 写稳定键、`pageSize` 控制每页行数（1 到 100，默认 5）、`sortable` 和 `emptyText`。
- 本场景的具体列与表头：列固定为 `name`、`class`、`state`，表头写 `{"name":"幼儿姓名","class":"班级","state":"状态"}`；行键写 `rowKey: "id"`，每页行数写 `pageSize: 5`，可排序列写 `sortable: ["name","class"]`，空表文案写 `emptyText: "暂无登记记录"`。
- 行数据来源（只读 MCP）：表格行不写死在 Skill 里。先调用只读业务 MCP（示例为 `list_enrollments`，工具名以当前会话实际可见的 MCP 工具清单为准）取回真实行，例如返回 `{"items":[{"student_id":"s1","child_name":"…","class_name":"…","status":"…"}],"total":12}`，再把每一项原样映射成表格行，不伪造 ID、姓名、班级或状态：
  - 列 `name` ← `items[].child_name`
  - 列 `class` ← `items[].class_name`
  - 列 `state` ← `items[].status`（后端返回什么就显示什么，不要自己改写成「已登记」这类文案）
  - 行键 `id` ← `items[].student_id`（必须来自后端且稳定唯一，不能用数组下标）
- 分页与排序：`pageSize: 5` 同时作为只读 MCP 的 `page_size` 参数传给 `list_enrollments`；表格自带的排序和翻页只改变本地展示，不会重新取数，要新数据时由 Agent 再次调用只读 MCP。
- 数据与权限：`rows` 最多 1000 行，每行对象包含列名；展示只读 MCP 返回的记录时，把记录映射到静态 `rows`，不要用 `bind` 指向行数组：当前渲染器不会从 `data` 的绑定数组生成行，声明 `bind` 后行恒为空，`rows` 也不再生效。`Table` 只读，不提供编辑或 `writable`。
- 动作与确认：表格本身没有 `actionId`，不产生投影，也不会调用任何工具；需要选择或修改某一行时，在表格下方放 `Choice` 或 `Button`（例如 `actionId: "review_row"`），`view.actions` 只声明需要回传的路径（例如 `read: ["/selected"]`）。用户确认后收到 `IUI_AGENT_ACTION/1`，再把 `projection["/selected"]` 作为写入工具的具体参数调用（例如 `review_enrollment` 的 `student_id`），`request_id` 使用 `operationId`，不要把表头或显示文案当业务值。

## 之后怎么做
用户查看、排序或翻页后继续对话；翻页和排序只改变本地展示，不修改数据，也不要声称修改了记录。

## 渲染自检
- 不要用 Table 当输入表单，也不要期望前端翻页自动加载新数据；只有宿主交付的可信页才会提供绑定行（当前实现尚未提供），声明 `bind` 时表格会显示为空；列名与对象键必须对应。
- 不要把本页示例里的两行登记记录当作真实数据放进卡片；每一行都要有后端返回的 `student_id`、`child_name`、`class_name`、`status`，缺字段时先补查只读 MCP，不要编造。只读查询返回空列表时用 `emptyText`，不要用示例行补位。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把列名与只读 MCP 返回字段的对应关系、`rowKey` 的来源字段和 `pageSize` 与查询参数的对应写清楚；只写“展示一批记录”而没有具体字段映射，Agent 无法可靠取数，也容易把示例行当成真实数据。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Table` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要展示一批结构化记录，例如登记名单、申请记录或审批结果；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Table` 指定非空且不重复的 `columns`（最多 50 列），数据放在 `rows` 或通过 `bind` 读取；可选 `headers` 写中文表头、`rowKey` 写稳定键、`pageSize` 控制每页行数（1 到 100，默认 5）、`sortable` 和 `emptyText`。业务 Skill 必须列出本场景的具体列名与表头（例如 `name`/`class`/`state` 与对应中文表头）、`rowKey` 取自哪个稳定字段、`pageSize` 与只读 MCP 分页参数的对应关系，并写清每个列对应只读 MCP（如 `list_enrollments`）返回里的哪个字段；不能只写“展示一批记录”，也不能把示例行当真实数据。
4. 数据与权限：`rows` 最多 1000 行，每行对象包含列名；展示只读 MCP 返回的记录时，把记录映射到静态 `rows`，不要用 `bind` 指向行数组：当前渲染器不会从 `data` 的绑定数组生成行，声明 `bind` 后行恒为空，`rows` 也不再生效。`Table` 只读，不提供编辑或 `writable`。
5. 动作与确认：表格本身没有 `actionId`，不产生投影；需要选择或修改时，在表格下方放 `Choice`、输入框或 `Button`，并只把修改所需的路径放进 `view.actions[].read`（例如 `read: ["/selected"]`）。用户确认后收到 `IUI_AGENT_ACTION/1`，再把 `projection["/selected"]` 映射到写入工具的具体参数（例如 `review_enrollment` 的 `student_id`），`request_id` 使用 `operationId`，不要传表头或显示文案。
6. 结果处理：用户查看、排序或翻页后继续对话；翻页和排序只改变本地展示，不修改数据，也不要声称修改了记录。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Table`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要用 Table 当输入表单，也不要期望前端翻页自动加载新数据；只有宿主交付的可信页才会提供绑定行（当前实现尚未提供），声明 `bind` 时表格会显示为空；列名与对象键必须对应。检查每一行都有只读 MCP 返回的行键、名称、班级和状态字段，不要伪造 ID、状态或成功结果。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；只读查询工具（如 `list_enrollments`）与写入工具分开，用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `columns` | 非空字符串数组 | 必填 | 声明要显示的列；最多 50 列且不可重复 |
| `rows` | 对象数组 | 可选 | 静态行；最多 1000 行，每页最多 100 行 |
| `bind` | 受限 JSON Pointer | 可选 | 声明绑定路径；当前实现不会从 `data` 生成行，绑定后表格为空且 `rows` 不生效 |
| `headers` | 列名到标题的对象 | 可选 | 覆盖列名显示文字 |
| `rowKey` | 字符串 | 可选 | 行的稳定键字段；缺失或重复时自动补后缀 |
| `pageSize` | 1–100 的整数 | 可选，默认 5 | 每页显示行数 |
| `sortable` | 布尔值或列名数组 | 可选，默认不可排序 | 可点击表头切换排序；`true` 表示全部列 |
| `emptyText` | 字符串 | 可选，默认「暂无数据」 | 空表提示 |
| `label` | 字符串 | 可选 | 表格标题 |

## 注意事项

- 需要展示记录时用静态 `rows`；绑定表格当前不会显示任何行（宿主可信页来源尚未实现），组件自己的排序和翻页也不会凭空生成数据。
- 表格不提供编辑和提交能力。需要修改时，在表格下方放输入组件，并在 `actions.read` 中声明要读取的列或输入字段。
