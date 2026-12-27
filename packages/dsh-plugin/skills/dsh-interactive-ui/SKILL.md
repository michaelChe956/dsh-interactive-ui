---
name: dsh-interactive-ui
description: 用 ui_present、ui_update、ui_close 在会话里创建、更新、关闭交互卡片，并接续用户在卡片上的操作；适用于任何业务，不含业务流程、字段或业务工具。
---

# 交互卡片（通用 UI）

本 Skill 只讲插件自带的三个通用 UI 工具。它不包含任何业务的流程、字段、动作名或业务工具，也不涉及宿主的连接配置；这些由当前 Agent 加载的业务 Skill 和本轮实际可用的工具清单提供。

## 何时用卡片

- 用户需要选择、确认、填写或核对内容时，直接调用 `ui_present` 建卡；不要用文字罗列选项让用户回复，也不要自己写界面代码。
- 简短的字段或选择用内联组件直接表达；字段多、需要分组的长表单按协议用 `Form` 和分组组件（`Group`、`Tabs`、`Grid`）组织。
- 卡片只描述展示意图。不要假设存在某个业务模板；动作 id、权限和字段类型由宿主控制。

## ui_present：新建卡片

参数：`title`、`summary`、`view`（`{ modes, root, components, actions }`，是 JSON 对象而不是字符串）、`data`（可选的初始数据）。

- 每次调用只提交一个 JSON 对象，不使用代码围栏。`view` 和 `data`（如提供）直接传对象，不要字符串化；最外层对象闭合后不追加任何字符。
- `components` 里的组件用 `id` 互相引用，`root` 指向根组件；`modes` 取 `inline`、`fullscreen` 或两者。
- 可写字段组件是 `Choice`、`TextInput`、`NumberInput`、`DateInput` 和 `Form`：简单输入用 `bind` 绑定数据路径，`Form` 用 `fieldMeta` 声明字段；`writable` 说明谁能改这个值（`user`、`ai`、`both`、`none`）。`bind` 绑定的路径要在 `data` 里给出初值。
- 使用 `Form` 时，`data` 中字段初值必须与 `schema.properties` 的显式 JSON `type` 一致：文本用字符串（账号、编号等纯数字文本也要加引号），数字/整数用 JSON 数值，布尔用 `true` / `false`，未填写可省略或设为 `null`。类型不符会在建卡前被拒绝；按错误路径核对原始数据后重新调用 `ui_present`，不要依赖自动类型转换。
- 需要用户把卡片里的输入交回给你时，声明 `kind: "agent"` 的动作，用 `read` 列出要带回的字段路径，只列下一步需要的最少字段。`local` 动作只有宿主白名单内的 id 可执行，由卡片自己处理，不会回到你这里；`tool` 类业务动作不能在模型内联里声明。
- 需要由你回写的值，建卡时就把对应字段的 `writable` 设为 `ai` 或 `both`，给结果留出位置。
- 回执里有 `surfaceId` 和 `revision`，之后的 `ui_update`、`ui_close` 都要用。

示例（仅演示通用组件；代码围栏只用于文档展示，不属于工具参数）：

```json
{
  "title": "确认处理方式",
  "summary": "选择后继续。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "children": ["intro", "option", "go", "result"] },
      { "id": "intro", "type": "Text", "bind": "/intro" },
      { "id": "option", "type": "Choice", "label": "处理方式", "bind": "/option", "writable": "user",
        "options": [{ "value": "a", "label": "方式 A" }, { "value": "b", "label": "方式 B" }] },
      { "id": "go", "type": "Button", "label": "继续", "actionId": "proceed" },
      { "id": "result", "type": "TextInput", "label": "处理结果", "bind": "/result", "writable": "ai" }
    ],
    "actions": [{ "id": "proceed", "kind": "agent", "read": ["/option"] }]
  },
  "data": { "intro": "两种方式均先给出预计耗时。", "option": "a", "result": "" }
}
```

## 用户操作卡片之后

- 用户在卡片上的操作由宿主转成动作信封，续接同一个 Agent；用户不需要手打 JSON。
- 续接文本以 `IUI_AGENT_ACTION/1` 开头，恰好包含 `actionId`、`baseRevision`、`operationId`、`projection`、`surfaceId` 五个键：`projection` 是用户确认后交回的字段值，`operationId` 标识这一次操作，`surfaceId` 与 `baseRevision` 指向原卡片及其版本。
- 按 `actionId` 对应的业务 Skill 继续。业务调用使用当前 Agent 本轮可用的业务工具（MCP）：从实际工具清单里选名称，不把 `actionId` 当作工具名，也不从卡片动作直达连接器。
- 卡片确认只同意这一回合继续，不是对业务操作的授权。
- 用户操作卡片并继续对话时保留原卡片，不要关闭。

## ui_update：更新已有卡片

参数：`surfaceId`、`baseRevision`（最近一次创建或更新回执里的版本）、`changes`。

- `changes` 是非空数组：`[{ op: "set", path, value }]`、`[{ op: "reset", path }]`，或单独出现的 `[{ op: "resetAll" }]`。路径必须是视图里声明过的数据路径。
- 只能改 `writable` 为 `ai` 或 `both` 的值。动作、权限、字段类型和用户改过的值不能改。
- 先拿到用户操作的结果或业务调用的明确结果，再更新卡片；结果未知时不要写成成功。
- 版本冲突时按错误里给出的当前版本重试，不要反复猜版本。要换布局就用 `ui_present` 另建一张卡。

示例（把结果写进上面示例预留的位置；`baseRevision` 取最近一次回执）：

```json
{ "surfaceId": "<回执里的卡片 ID>", "baseRevision": 2, "changes": [{ "op": "set", "path": "/result", "value": "已按方式 A 处理。" }] }
```

## ui_close：关闭卡片

参数：`surfaceId`、`baseRevision`、`reason`。

- 只有用户明确要求关闭，或这张卡片已被新卡替代时才调用。
- 关闭只是让展示卡变为只读，不表示任何业务操作已撤销或已成功。
- 卡片上有用户改过的值，或含业务写动作时，宿主会拒绝关闭。

## 回复用户

- 业务调用结果或用户的选择都要回复用户。需要时用 `ui_update` 写进卡片里预留的结果位置，或用 `ui_present` 新建一张只读结果卡。
- 业务工具是否存在、叫什么、参数与返回值是什么含义，以本轮实际可用的工具清单和业务 Skill 为准；工具缺失或有歧义时停止写入并说明原因，不要猜工具名。
