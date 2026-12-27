# FileUpload 文件上传

当用户需要往卡片里补一份文件（上传发票、补充截图），而真正的文件搬运要交给宿主时，用 FileUpload。它本身**不做上传**：它只提供一份"选好了哪些文件"的清单和一个选择入口（选择入口只在声明 `actionId` 且宿主实现授权选择动作时出现；官方宿主的本地动作白名单不含 `pick`，不要承诺卡片内可直接补传），字节传输、存储与解析都在宿主和你的后端。

## 基础用法

场景：用户先前已经在对话里发过两张发票，宿主把文件引用写进 `/files`。卡片用 FileUpload 绑定到这条路径，用户看到标题、提示行"支持：application/pdf、image/*；单张不超过 10 MB"，以及清单里的两张发票；`/files` 为空时清单区显示"暂无附件"。

```json
{
  "title": "补充报销发票",
  "summary": "已收到两张发票；如需补充，请通过会话的附件入口上传",
  "view": {
    "modes": ["inline"],
    "root": "invoice",
    "components": [
      {
        "id": "invoice",
        "type": "FileUpload",
        "label": "发票",
        "bind": "/files",
        "accept": ["application/pdf", "image/*"],
        "description": "单张不超过 10 MB"
      }
    ],
    "actions": []
  },
  "data": {
    "files": [
      { "id": "inv-hotel", "name": "酒店发票.pdf", "mimeType": "application/pdf", "size": 189440 },
      { "id": "inv-meal", "name": "餐饮小票.png", "mimeType": "image/png", "size": 88210 }
    ]
  }
}
```

清单区与 [文件清单](FileList.md) 是同一套渲染：扩展名标签、名称、大小与类型，空清单显示"暂无附件"。没有声明动作时，这个组件就是一个纯展示的附件区。

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `FileUpload`；字段与 JSON 配置保持和上面的基础示例一致。示例中的两张发票是合成数据，实际业务必须由宿主或只读业务 MCP 返回的真实文件引用替换。

```skill
# 业务 Skill 片段：补充报销发票

## 何时使用
当用户需要补充或选择文件，例如发票、截图或额外材料时，调用 `ui_present` 用 `FileUpload` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `FileUpload` 绑定 `bind` 路径（本场景固定为 `/files`），`label` 固定为 `"发票"`，`accept` 固定为 `["application/pdf","image/*"]`（数组里每项一个 MIME 字符串，不要写成逗号分隔字符串），`description` 固定为 `"单张不超过 10 MB"`；可选 `multiple`、`maxFiles`、`busy`。需要选择入口时声明 `actionId` 指向宿主本地动作。
- 数据与权限：`data.files` 放已有文件引用数组，每项至少有 `name`；组件不接受 `writable`。用户选完后由宿主把新引用写回绑定路径，组件本身不上传文件，也不读取文件字节。
- 数据来源：`/files` 里的每一项是宿主已经存好的文件引用，不是 Agent 编的：先调用只读工具 `get_reimbursement_files`（工具名以当前会话实际可见的 MCP 工具清单为准），再把返回字段映射进 `/files`——`file_id` → `id`、`file_name` → `name`、`mime_type` → `mimeType`、`size_bytes` → `size`。示例里的 `inv-hotel`、`酒店发票.pdf`、`189440` 是合成数据，实际业务一律用真实返回值替换；没有真实附件时 `/files` 留空数组，不要虚构文件名、文件 ID 或大小。
- 上传由宿主管理：字节传输、存储与解析都在宿主和后端，组件只发意图。宿主把新引用写回 `/files` 之后清单才会更新；不要声称组件自己完成了上传或存储。
- 动作与确认：需要选择入口时，`view.actions` 只能声明当前宿主支持的 `local` 动作（例如 `id: "pick"`）；如果宿主没有文件选择能力（例如官方 DSH 0.2.2-rc.3 未实现本地 `pickFile`，Studio 工作台当前也不会把 `pick` 自动接到 `pickFile`），不要承诺按钮可用；可省略 `actionId` 作为纯展示附件区。不要用 `agent` 写入工具冒充文件上传。
- 提交附件：`FileUpload` 自己没有提交动作。要把附件提交到报销单时，另放一个 `Button` 或 `ActionBar`，在 `view.actions` 声明 `kind: "agent"` 的动作（例如 `id: "submit"`）并把 `read` 设为 `["/files"]`；用户确认并收到 `IUI_AGENT_ACTION/1` 后，才把 `projection["/files"]` 作为附件列表传给业务 MCP（例如 `submit_reimbursement` 的 `attachments` 参数，`request_id` 使用这次 `operationId`），每项只取 `id`、`name`、`mimeType`、`size`，不要把展示文案当业务值，也不要在用户确认前调用写入工具。

## 之后怎么做
只有宿主把文件引用写回后，清单才会更新；随后根据业务需要再走确认/提交，并区分“文件已选”和“业务已保存”。

## 渲染自检
- 不要把 `accept` 写成逗号分隔字符串；不要写 `writable`；不要依赖 `maxFiles` 自动裁剪已有列表；不要声称 FileUpload 自己完成了上传或存储。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

实际业务必须把 `label`、`accept`、`description` 的具体取值写清，并说明 `/files` 的真实来源以及提交时 `projection["/files"]` → 业务 MCP 参数的映射；只写“调用业务 MCP 上传文件”而不写清 `accept` 与投影映射，Agent 无法可靠执行。

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `FileUpload` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要补充或选择文件，例如发票、截图或额外材料；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `FileUpload` 绑定 `bind` 路径（本场景固定为 `/files`），`label` 固定为 `"发票"`，`accept` 固定为 `["application/pdf","image/*"]`（每项一个允许的 MIME 字符串数组，不要写成逗号分隔字符串），`description` 固定为 `"单张不超过 10 MB"`；可选 `multiple`、`maxFiles`、`busy`；需要选择入口时声明 `actionId` 指向宿主本地动作。
4. 数据与权限：`data.files` 放已有文件引用数组，每项至少有 `name`；组件不接受 `writable`。用户选完后由宿主把新引用写回绑定路径，组件本身不上传文件，也不读取文件字节。
5. 数据来源：必须写明 `/files` 的真实来源——调用哪个只读业务 MCP 工具（工具名以当前会话实际可见的 MCP 工具清单为准）、它返回哪些文件字段、这些字段分别映射到 `/files` 项的哪个键（例如 `file_id` → `id`、`file_name` → `name`、`mime_type` → `mimeType`、`size_bytes` → `size`）；不许让 Agent 硬编码示例里的文件名与 ID，也不许虚构文件引用。
6. 上传边界：明确上传由宿主管理——字节传输、存储与解析都在宿主和后端，组件只发意图；只有宿主把引用写回 `/files` 之后清单才更新，不要声称组件自己完成了上传。
7. 动作与确认：需要选择入口时，`view.actions` 只能声明当前宿主支持的 `local` 动作（例如 `id: "pick"`）；如果宿主没有文件选择能力（例如官方 DSH 0.2.2-rc.3 未实现本地 `pickFile`，Studio 工作台当前也不会把 `pick` 自动接到 `pickFile`），不要承诺按钮可用；可省略 `actionId` 作为纯展示附件区。不要用 `agent` 写入工具冒充文件上传。
8. 提交附件：`FileUpload` 没有提交动作。需要提交时另放 `Button` 或 `ActionBar`，在 `view.actions` 声明 `kind: "agent"` 动作并 `read: ["/files"]`；必须写出 `projection["/files"]` → 业务 MCP 参数的映射（例如 `submit_reimbursement` 的 `attachments`），`request_id` 使用 `IUI_AGENT_ACTION/1` 的 `operationId`，不传展示文案，用户确认前不得调用写入工具。
9. 结果处理：只有宿主把文件引用写回后，清单才会更新；随后根据业务需要再走确认/提交，并区分“文件已选”和“业务已保存”。
10. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `FileUpload`；本页基础示例中出现的字段路径、权限和动作必须一并保留，没有的不要为了凑项而编造。
11. 自检：不要把 `accept` 写成逗号分隔字符串；不要写 `writable`；不要依赖 `maxFiles` 自动裁剪已有列表；不要声称 FileUpload 自己完成了上传或存储。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
12. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
13. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `FileUpload` | 必填 | 组件类型，决定渲染成选择入口加清单 |
| `label` | 字符串 | 可选，缺省不显示标题 | 选择入口上方的一行标题文字 |
| `buttonText` | 字符串 | 可选，缺省「选择文件」 | 选择按钮上的文字 |
| `description` | 字符串 | 可选，缺省不显示 | 追加在提示行末尾的说明文字，与类型提示之间用分号隔开 |
| `accept` | 字符串数组 | 可选，缺省不限制类型 | 文件类型过滤提示；每项 1 到 64 个字符，只能用字母、数字和 `!` `#` `&` `.` `*` `_` `+` `/` `-` |
| `multiple` | 布尔 | 可选，缺省按单文件处理 | 是否允许多选，作为提示随载荷交给宿主 |
| `maxFiles` | 整数 | 可选，缺省不限数量 | 已选数量达到它时，选择按钮变灰不可点 |
| `busy` | 布尔 | 可选，缺省 `false` | 处理中：按钮显示加载态并禁用 |
| `bind` | 受限 JSON Pointer，如 `/files` | 可选，缺省不绑定 | 绑定到已选文件引用数组；建卡时该路径必须存在于 `data`，否则会被协议拒绝（渲染层的空清单回落只在快照缺少该路径时生效） |
| `files` | 数组 | 可选，缺省为空清单 | 静态文件引用列表，形状与 [文件清单](FileList.md) 相同；与 `bind` 同时给出时以绑定处的取值为准 |
| `actionId` | 字符串 | 可选，缺省不出现选择入口 | 引用 `view.actions` 里的动作 id；声明后才渲染「选择文件」按钮 |
| `showIn` | 数组，元素为 `inline` / `fullscreen` | 可选，缺省所有模式都显示 | 只在指定视图模式下出现 |

## 交互与数据

**值格式**：绑定路径上的值是文件引用数组，每项至少有 `name`，还可以带 `id`、`mimeType`、`size`。形状不合要求时整块清单退化成一行「无法显示的附件」。

**何时更新**：组件自己不写数据，也不接受写权限声明（在 FileUpload 上写 `writable` 会被协议拒绝）。用户选完文件后，宿主把新的文件引用写回绑定路径，卡片才显示出新条目——如果宿主没有写回，清单不会自己长出来。

**选择入口**：声明 `actionId` 后，组件在标题下方渲染一个「选择文件」按钮（图标是向上箭头），点击时把 `{ accept, multiple }` 作为载荷发给自己声明的那个动作，由宿主弹出选择器。对应的声明形如：

```text
{ "id": "invoice", "type": "FileUpload", "label": "发票", "bind": "/files", "accept": ["application/pdf", "image/*"], "multiple": true, "actionId": "pick" }
```

动作清单里要有一项 `{"id": "pick", "kind": "local"}`。选择文件必须走宿主的授权入口，所以用本地动作，不要绕回模型。

**宿主不支持时的表现**，按三种情况区分：

- 不声明 `actionId`：不渲染任何按钮，只有标题、提示行和已有的清单。这是所有宿主里样子一致、最稳的写法，附件由别的渠道（比如对话里发文件）进入。
- 声明了 `actionId`，但宿主没有实现文件选择：按钮仍然渲染出来，处于禁用态，按钮下方给出原因文字。官方 DSH 宿主可执行的本地动作只有 expand、collapse、sort、locate、page、reset 六个，文件选择不在其中，所以按钮会显示「动作当前不可执行」；只有宿主在页面上自行把 `pick` 动作接到 `pickFile` 能力时，按钮才可用，点击后才会真的取回文件引用（Studio 适配器提供 `pickFile` 端口方法，但当前 Studio 工作台不会自动接线）。
- 宿主根本不支持 FileUpload 这个组件类型：纯展示的附件区（没有 `bind`、没有 `actionId`）会被整块丢弃；带 `bind` 或 `actionId` 的会让这次建卡被协议拒绝，不会降级成一段文字说明。

**限制与常见错误**：

- `accept` 里写逗号分隔的多个类型（`"application/pdf, image/png"`）或带参数的类型（`"text/plain;charset=utf-8"`）都不合法：逗号、空格、分号都不在允许字符里，整个组件会显示成「无法显示的内容」。一个字符串只写一个类型，需要多个就写进数组。
- `accept` 只是提示和交给宿主的过滤条件，组件不会用它裁剪绑定路径上已有的文件；真正的类型校验在宿主侧做。
- `maxFiles` 只影响按钮能不能点，不会替你裁掉已超额的清单，也不会随载荷传给宿主；数量上限要在宿主选完之后判断。
- `multiple` 同样只是随载荷给出的提示，宿主可以按单文件处理；实际行为以宿主为准。
- `busy: true` 时按钮显示加载态并禁用，适合放在「宿主正在解析上一批文件」的那段时间。
- 把本机路径当文件引用塞进 `name`：卡片只显示字符串，不会去读那个路径。
- 期望组件自己把文件传上去：它只发意图。文件字节必须由宿主接收，再由宿主把文件引用写回绑定路径。
- 选择入口只在声明 `actionId` 且宿主实现授权选择动作时出现；官方宿主白名单不含 `pick`，所以不要在示例里承诺卡片内可直接补传。

### 相关组件

- [文件清单](FileList.md)：只展示已有的文件引用，没有选择入口，适合放在只读的核对环节。
- 动作的种类与载荷语义见 [动作与回执](../actions.md)。
