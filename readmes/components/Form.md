# Form 表单

用 JSON Schema 一次描述多个字段，适合结构化登记表。字段排版和分组可由 `uiSchema` 与 `fieldMeta` 控制。需要把多张表单按阶段串起来、由业务 MCP 返回下一阶段字段时，见[高级功能：分阶段动态表单](../advanced.md)。

## 基础用法

入托登记卡收集孩子姓名、出生日期和监护人。用户填写后，通过卡片底部的按钮把所需字段交给 Agent。

```json
{
  "title": "新生入园登记",
  "summary": "请核对并填写三项信息。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["form", "submit"] },
      {
        "id": "form",
        "type": "Form",
        "bind": "/student",
        "label": "幼儿信息",
        "schema": {
          "type": "object",
          "required": ["name"],
          "properties": {
            "name": { "type": "string", "title": "孩子姓名", "minLength": 2 },
            "birth_date": { "type": "string", "title": "出生日期", "format": "date" },
            "guardian": { "type": "string", "title": "监护人" }
          }
        }
      },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit", "variant": "primary" }
    ],
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/student/name", "/student/birth_date", "/student/guardian"] }
    ]
  },
  "data": {
    "student": { "name": "林小满", "birth_date": "2022-08-20", "guardian": "测试家长" }
  }
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Form`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：新生入园登记

## 何时使用
当用户需要用一份结构化表单一次收集多个相关字段，例如姓名、出生日期和监护人时，调用 `ui_present` 用 `Form` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Form` 绑定一个对象路径（本场景固定为 `/student`），`label` 固定为 `"幼儿信息"`，在 `schema` 中用 JSON Schema 声明 `properties` 与 `required`；必要时用 `uiSchema` 调整顺序或控件、用 `fieldMeta` 标注标签、分组、来源与写权限（`fieldMeta` 只接受 `path`/`label`/`group`/`origin`/`writable`/`materialized`，不要往里放说明或问题）；字段说明写进 `schema` 的 `description`，字段问题写进 `Form` 的 `issues` 并用 `path` 指向字段。
- 具体字段：本场景固定三个字段，建卡时原样写进 `ui_present`：`name`（`"type": "string"`、`"title": "孩子姓名"`、`"minLength": 2`）、`birth_date`（`"type": "string"`、`"title": "出生日期"`、`"format": "date"`）、`guardian`（`"type": "string"`、`"title": "监护人"`），`required` 为 `["name"]`。字段名与类型不要改名或改类型；初始 `data.student` 必须提供这三个字段的初值（示例初值 `"林小满"`、`"2022-08-20"`、`"测试家长"` 可直接沿用，实际业务替换为本会话读到的值）。
- 字段类型：三个字段的初值都必须是 JSON 字符串（`"2022-08-20"` 是日期字符串，不是数值）；未填写的字段省略或设为 `null`，不要用空字符串代替数字或布尔的未填。初值类型与 `schema.properties` 的 `type` 不一致时，建卡会被协议拒绝并返回 `INVALID_FIELD`，不会自动转换类型。
- 数据与权限：`bind` 指向 `data` 中的对象，表单字段的相对路径从该对象读取；不要把多个不相关业务硬塞进一个 Form。`writable` 控制用户能否修改，Agent 若要回写需使用 `ai` 或 `both` 的预留值。
- 动作与确认：把提交按钮放在 `Form` 外部的 `Stack` 中（本场景 `Button` 的 `id` 为 `"submit"`、`label` 为 `"确认提交"`、`actionId` 为 `"submit"`），并在 `view.actions` 声明 `kind: "agent"`，`read` 只列 `["/student/name","/student/birth_date","/student/guardian"]`。确认后收到 `IUI_AGENT_ACTION/1`，再调用业务 MCP；不要把整个表单对象不加筛选地发给所有工具。
- 投影到业务参数：逐字段映射到业务工具参数——`projection["/student/name"]` → `student_enroll` 的 `child_name`，`projection["/student/birth_date"]` → `birth_date`，`projection["/student/guardian"]` → `guardian_name`；`request_id` 使用这次 `IUI_AGENT_ACTION/1` 的 `operationId`。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。如果业务工具还要求表单没有的必填参数（例如 `class_name`），先调用只读 MCP（仓库示例 MCP 没有班级查询工具，只有 `student_enroll`、`parent_notice_send`、`request_status`；缺项时先补录并让用户确认）获取并在 Skill 里写明来源，不要让 Agent 猜班级，也不要把 `label` 之类的展示文案当业务值。

## 之后怎么做
工具返回后才展示真实回执；字段校验失败或工具失败时说明具体原因，未知结果用原请求键查询。

## 渲染自检
- 不要让 `schema.required` 与 `data` 初值、`read` 路径互相矛盾；不要用 Form 代替真实业务鉴权，也不要把确认表单当成用户已经同意全部后台操作。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把表单字段名、schema 类型与 `required` 写清，并写出 `projection["/student/..."]` → 业务 MCP 参数的对应关系；只写“使用稳定 value”或“调用业务 MCP”而不给具体字段与映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Form` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要用一份结构化表单一次收集多个相关字段，例如姓名、出生日期和监护人；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Form` 绑定一个对象路径（本场景固定为 `/student`），`label` 固定为 `"幼儿信息"`，在 `schema` 中用 JSON Schema 声明 `properties` 与 `required`；必要时用 `uiSchema` 调整顺序或控件、用 `fieldMeta` 标注标签、分组、来源与写权限（`fieldMeta` 只接受 `path`/`label`/`group`/`origin`/`writable`/`materialized`，不要往里放说明或问题）；字段说明写进 `schema` 的 `description`，字段问题写进 `Form` 的 `issues` 并用 `path` 指向字段。初始 `data.student` 必须提供字段初值。
4. 具体字段与类型：必须列出本场景表单的每个字段名、`schema` 里的 `type`/`title`/校验规则和 `required` 列表（本场景是 `name`（string，minLength 2）、`birth_date`（string，format date）、`guardian`（string），`required` 为 `["name"]`），并写清初值必须与 `type` 一致（文本用字符串、日期用 `"2022-08-20"` 这样的字符串、未填写省略或 `null`）；不能让 Agent 猜字段名或改类型。
5. 数据与权限：`bind` 指向 `data` 中的对象，表单字段的相对路径从该对象读取；不要把多个不相关业务硬塞进一个 Form。`writable` 控制用户能否修改，Agent 若要回写需使用 `ai` 或 `both` 的预留值。
6. 动作与确认：把提交按钮放在 `Form` 外部的 `Stack` 中，并在 `view.actions` 声明 `kind: "agent"`，`read` 只列 `/student/name` 等必要字段。确认后收到 `IUI_AGENT_ACTION/1`，再调用业务 MCP；不要把整个表单对象不加筛选地发给所有工具。
7. 投影映射：必须写出 `projection["/student/name"]` → `student_enroll` 的 `child_name`、`projection["/student/birth_date"]` → `birth_date`、`projection["/student/guardian"]` → `guardian_name`，并写明 `request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`；不把 `label` 等展示文案当业务值；表单没有的必填参数（如 `class_name`）先调用只读 MCP 获取并写明来源，不猜；用户确认前不得调用写入工具。本页只演示字段投影映射，不构成完整登记请求：仓库示例 `student_enroll` 还要求 `birth_date`、`class_name`、`guardian_name`（`request_id` 必填），缺任一项时先补录并让用户确认，再调用工具；工具名与参数以当前会话实际可见的 MCP 工具清单为准。
8. 结果处理：工具返回后才展示真实回执；字段校验失败或工具失败时说明具体原因，未知结果用原请求键查询。
9. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Form`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
10. 自检：不要让 `schema.required` 与 `data` 初值、`read` 路径互相矛盾；不要用 Form 代替真实业务鉴权，也不要把确认表单当成用户已经同意全部后台操作。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
11. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
12. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `schema` | JSON Schema 子集 | 必填 | 定义字段类型、标题、必填和校验规则；支持对象与对象数组 |
| `bind` | 受限 JSON Pointer | 可选 | 表单绑定的数据子树；省略表示整份 `data`（不能传空字符串，建卡会被 `INVALID_FIELD` 拒绝） |
| `uiSchema` | UI Schema 对象 | 可选 | 排列字段、分组和自定义展示 |
| `fieldMeta` | 字段元数据数组 | 可选 | 每项的 `path`、`label`、`writable` 等；路径必须在表单绑定子树内 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，默认 `user` | 整张表单的写入权限 |
| `badge` | 字符串 | 可选 | 表单标题旁的提示，支持 `{edited}` 替换为已修改字段数 |
| `hint` | 字符串 | 可选 | 表单说明 |
| `issues` | 问题数组 | 可选 | 表级或字段级错误、警告 |
| `resetTitle` | 字符串 | 可选 | 字段还原按钮的提示文字 |

## 交互与数据

- 字符串字段失焦后写回；数字、布尔、枚举、日期和对象数组使用对应控件。
- 字段级校验（Schema 的 `required`/`format`、声明的 `issues`）只提供输入反馈。是否阻断动作由宿主的预检问题决定：内联卡没有模板预检规则，宿主只带来源问题，所以在卡片上声明 `issues` 或 Schema 并不能挡住写入——写入前必须由业务 Skill 复核，或由宿主登记的模板预检规则产生 `error` 级问题。`ActionBar` 默认在卡片不可提交时禁用按钮（`requireSubmittable`），普通 `Button` 不会自动禁用。
- 字段路径用受限 JSON Pointer。表单内不支持名称含点的属性，遇到时请改用独立输入组件。

## 高级功能：初值类型与常见错误

版本说明：该校验（`validatePresentFormTypes`）自 npm `0.1.2` 起随包提供；`0.1.1` 及更早版本不包含它——用旧版本时类型错误的 Form 初值不会被建卡拒绝，需要升级到 `0.1.2` 或更高版本，或按仓库 `main` 自建插件。

该规则属于[高级功能](../advanced.md)中的建卡前严格校验，对所有 Form 建卡生效，无需额外开关。Form 的字段初值必须使用与 `schema.properties` 中显式 `type` 一致的 JSON 类型：

- 文本用字符串；即使内容全是数字，账号、编号、证件号等也要写成字符串，例如 `"bank_account": "000123"`。
- 数字用 JSON 数值，例如 `"count": 5`，不要写成 `"5"`；`integer` 同样使用数值。
- 布尔值用 `true` / `false`，不要写成 `"true"`、`1` 或 `0`。
- 未填写的字段可以省略或设为 `null`；不要用空字符串代替数字或布尔的未填。
- 字段有 `enum`、范围、长度等规则时仍按原有机制校验；本规则只检查初值的 JSON 类型。

错误示例（建卡前会返回 `INVALID_FIELD`，错误路径指向实际字段）：

```json
{
  "title": "核对收款账号",
  "summary": "请核对收款账号。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["form"] },
      {
        "id": "form",
        "type": "Form",
        "bind": "/form",
        "schema": {
          "type": "object",
          "properties": { "bank_account": { "type": "string" } }
        }
      }
    ],
    "actions": []
  },
  "data": { "form": { "bank_account": 6222000000000000 } }
}
```

正确示例：

```json
{
  "title": "核对收款账号",
  "summary": "请核对收款账号。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["form"] },
      {
        "id": "form",
        "type": "Form",
        "bind": "/form",
        "schema": {
          "type": "object",
          "properties": { "bank_account": { "type": "string" } }
        }
      }
    ],
    "actions": []
  },
  "data": { "form": { "bank_account": "6222000000000000" } }
}
```

出现 `表单初值类型不符` 时，按错误路径核对原始数据，修正 JSON 类型后重新调用 `ui_present` 建卡；插件不会自动把数字转成字符串，也不会把字符串转成数字。已经创建的旧卡片读取与编辑规则不变，不能依赖本校验自动恢复历史错误卡片。
