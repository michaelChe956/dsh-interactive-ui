# 卡片结构与数据绑定

一张卡片的用户可见内容来自一次 `ui_present` 调用的参数。你可以把它理解成三层：卡片说明、组件树、以路径绑定的数据。

## 1. 顶层字段

| 字段 | 含义 |
| --- | --- |
| `title` | 卡片标题，最多 120 个字符 |
| `summary` | 标题下的简短说明，最多 500 个字符 |
| `view` | 卡片视图；内联视图由 `modes`、`root`、`components`、`actions` 组成 |
| `data` | 与组件绑定的数据对象；示例通常放合成初值 |

`view.modes` 决定卡片能使用的显示模式，例如 `["inline"]` 或 `["inline", "fullscreen"]`。`view.root` 是组件树的根 ID；只有从根可达的组件会显示。

## 2. 组件树

`components` 是一个组件数组。每个组件至少有：

```json
{ "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/child_name" }
```

- `id` 在同一张卡内唯一，供 `root`、`children` 和 `actionId` 引用。
- `children` 是子组件 ID 数组。一个子组件只能有一个父节点，组件树不能有环。
- 常见容器包括 [Stack](components/Stack.md)、[Grid](components/Grid.md)、[Group](components/Group.md) 和 [Tabs](components/Tabs.md)。
- 每个组件可选的通用属性见各组件页。输入组件共同说明见 [Choice](components/Choice.md)、[TextInput](components/TextInput.md)、[NumberInput](components/NumberInput.md)、[DateInput](components/DateInput.md) 和 [Form](components/Form.md)。

## 3. 绑定和写权限

输入组件通过 `bind` 指向 `data` 里的路径，使用受限 JSON Pointer：

```json
{
  "data": { "child_name": "林小满", "class_name": "小班" },
  "components": [
    { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/child_name", "writable": "user" },
    { "id": "class", "type": "TextInput", "label": "班级", "bind": "/class_name", "writable": "ai" }
  ]
}
```

| `writable` | 用户能否改 | 常见用途 |
| --- | --- | --- |
| `user` | 可以 | 用户填写或更正 |
| `ai` | 不能 | Agent 通过 `ui_update` 回写 |
| `both` | 可以 | 用户和 Agent 都可修改 |
| `none` | 不能 | 只展示 |

绑定路径对应的数据必须在 `ui_present` 的 `data` 中预先存在；缺失会被协议拒绝。日期输入在清空时写回 `null`；数字输入写入数字；选择组件写入选项的值。

## 4. 动作和确认

`view.actions` 声明卡片可以触发什么。真实业务写入要由业务 MCP 处理，不要在卡片里直接声明一个不存在的外部系统动作。

```json
{
  "view": {
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/child_name", "/birth_date"] }
    ]
  }
}
```

`kind: "agent"` 表示把确认后的字段送回 Agent；`kind: "tool"` 通常由获准模板展开；`kind: "local"` 只用于宿主定义的本地操作。详细流程见 [动作与确认](actions.md)。

## 常见错误

- 忘记写 `view.actions`，组件却引用了 `actionId`。
- 用字符串 `"1"` 填数字输入，或把日期时间写成 `2022-08-20 09:30`。
- 把所有内容放进一个长文本组件；用户无法编辑时应使用输入组件并声明清楚的可写路径。
- 把 HTML、脚本或宿主内部属性塞进组件；协议不会把未知字段当成安全能力（HTML/脚本不会执行，渲染器可能忽略或降级显示），不要把未声明的字段当成有效配置。
