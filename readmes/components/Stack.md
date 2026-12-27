# Stack 堆叠布局

把一组组件按纵向或横向排布。适合表单、确认说明和多个步骤组成的卡片主体。

## 基础用法

入园助手把提示、孩子的姓名和下一步按钮放在同一张卡里，按阅读顺序从上到下排列。

```json
{
  "title": "确认入园资料",
  "summary": "请先核对姓名，再继续。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["tip", "name"] },
      { "id": "tip", "type": "Text", "text": "请确认孩子姓名，确认后才会提交给老师。" },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/child_name", "writable": "user" }
    ],
    "actions": []
  },
  "data": { "child_name": "林小满" }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Stack`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：入园资料确认

## 何时使用
当用户需要把几块内容按阅读顺序放在同一张卡片里，例如说明、字段和确认按钮时，调用 `ui_present` 用 `Stack` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Stack` 作为 `view.root`（或放在某个容器里），通过 `children` 按从上到下的顺序引用子组件；每个子组件只能有一个父节点，并且必须从根可达。表单和说明用纵向，短标签或按钮用横向；横向内容较长时使用 `wrap`。
- 本页示例的具体布局与输入（直接照抄，保持 `children` 顺序与 `data` 一致）：
  - `view.root` 是 `id: "root"` 的纵向 `Stack`，`children: ["tip", "name"]`；`tip` 是 `Text`，`text: "请确认孩子姓名，确认后才会提交给老师。"`；`name` 是 `TextInput`，`label: "孩子姓名"`、`bind: "/child_name"`、`writable: "user"`；`data.child_name` 初值 `"林小满"`。
  - 实际业务换成自己的字段时，同步改 `children` 引用的组件 id、`bind` 路径和 `data` 初值；`children` 里的每个 id 必须真实存在。
- 数据与权限：`Stack` 不绑定 `data`，也不声明 `writable`；字段的值、权限和校验交给子组件，例如让 `TextInput` 绑定 `/child_name`。
- 动作与确认：`Stack` 自身不声明 `actionId`。需要提交时，在 `children` 的末尾放 `Button` 或 `ActionBar`，并在 `view.actions` 里声明对应动作。
- 子组件路径到业务 MCP 参数的映射：本页示例只有输入路径 `/child_name`，提交时在 `children` 末尾追加 `Button`（`actionId: "submit"`），`view.actions` 声明 `{"id":"submit","kind":"agent","read":["/child_name"]}`；用户确认并收到 `IUI_AGENT_ACTION/1` 后，用 `projection["/child_name"]` 作为写入工具 `student_enroll` 的 `child_name` 参数，`request_id` 使用该动作的 `operationId`。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具。有多个输入时逐个列出，例如 `projection["/child_name"]` → `child_name`、`projection["/birth_date"]` → `birth_date`；不要把 `Text` 的提示文案当业务值传。工具名以当前会话实际可见的 MCP 工具清单为准。

## 之后怎么做
用户操作子组件后，按那个子组件的动作经过预检和确认，再续接到业务 Skill；不要把布局容器当作输入字段。`/child_name` 这类输入路径的值来自查询或用户填写，需要默认值时先调用只读 MCP（如 `get_enrollment_draft`）取真实值，不要把示例里的“林小满”当成已核实的姓名。

## 渲染自检
- 不要写没有从 `root` 可达的孤儿节点、循环的 `children` 或重复 `id`；不要把很长的内容硬塞进横向 Stack，长内容应使用纵向排布。
- 不要漏写 `children` 里的某个组件 id，也不要把子组件的 `bind` 路径写进 `Stack` 自己；提交前把每个子组件的 `bind` 路径与其对应的业务 MCP 参数名逐一对齐。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须写清 `children` 里每个子组件的 `bind` 路径，以及这些路径在动作投影中对应哪个业务 MCP 参数（例如 `projection["/child_name"]` → `student_enroll` 的 `child_name`）；只写“把组件排在一起”而不给路径到参数的映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Stack` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要把几块内容按阅读顺序放在同一张卡片里，例如说明、字段和确认按钮；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Stack` 作为 `view.root`（或放在某个容器里），通过 `children` 按从上到下的顺序引用子组件；每个子组件只能有一个父节点，并且必须从根可达。表单和说明用纵向，短标签或按钮用横向；横向内容较长时使用 `wrap`。业务 Skill 必须写出本页 `children` 的具体组件 id、顺序，以及每个子组件的 `bind` 路径和用户要在哪些路径上输入，不能让 Agent 猜字段。
4. 数据与权限：`Stack` 不绑定 `data`，也不声明 `writable`；字段的值、权限和校验交给子组件，例如让 `TextInput` 绑定 `/child_name`。`data` 里这些路径要有初值，默认值必须来自只读 MCP 查询或用户填写，不能编造姓名等业务数据。
5. 动作与确认：`Stack` 自身不声明 `actionId`。需要提交时，在 `children` 的末尾放 `Button` 或 `ActionBar`，并在 `view.actions` 里声明对应动作。必须写出子组件路径到业务 MCP 参数的映射（例如 `projection["/child_name"]` → `student_enroll` 的 `child_name`），`request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`，不要把 `Text` 的提示文案当业务值，也不要在用户确认前调用写入工具。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。
6. 结果处理：用户操作子组件后，按那个子组件的动作经过预检和确认，再续接到业务 Skill；不要把布局容器当作输入字段。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Stack`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
8. 自检：不要写没有从 `root` 可达的孤儿节点、循环的 `children` 或重复 `id`；不要把很长的内容硬塞进横向 Stack，长内容应使用纵向排布。 不要漏写 `children` 中的组件 id，也不要把子组件的 `bind` 路径写进 `Stack` 自己。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `children` | 组件 ID 数组 | 必填 | 子组件按数组顺序排列，每个子组件只能有一个父节点 |
| `direction` | `vertical` / `horizontal` | 可选，默认 `vertical` | 纵向排列适合正文；横向排列适合标签和按钮 |
| `gap` | 数字 0–64 | 可选，默认 8 | 子项间距，取最近的 0、4、8、12、16、24 档 |
| `wrap` | 布尔值 | 可选，默认 `true` | 横向排列时是否允许折到下一行 |
| `label` | 字符串 | 可选 | 在子项上方显示的分组标题 |

## 注意事项

- 组件树只渲染从 `root` 可达的节点；每个子组件只能被一个父节点引用。
- 卡片有宽高限制时，横向排列的较长内容使用 `wrap` 折行，不要依赖横向滚动。
- [Grid](Grid.md) 适合固定列数的概览，[Group](Group.md) 适合带标题和边框的分组。
