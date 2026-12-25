# Button 按钮

触发一个已声明的动作，适合放在卡片底部、行内或操作栏中。按钮的动作类型由 `view.actions` 决定。

## 基础用法

登记卡上的「确认提交」引用一个 `agent` 动作，只把孩子姓名交给 Agent 继续处理。

```json
{
  "title": "确认孩子信息",
  "summary": "核对后把姓名交给助手。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "submit"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/name", "writable": "user" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit", "variant": "primary", "description": "只发送姓名" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/name"] }]
  },
  "data": { "name": "林小满" }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `label` | 非空字符串 | 必填 | 按钮文字 |
| `actionId` | 字符串 | 必填 | 引用 `view.actions` 中的动作 |
| `variant` | `primary` / `secondary` / `ghost` / `danger` | 可选，默认 `secondary` | 外观风格 |
| `icon` | 字符串 | 可选 | 按钮前的短图标文字 |
| `description` | 字符串 | 可选 | 按钮下方的辅助说明 |
| `disabled` | 布尔值 | 可选，默认 `false` | 手动禁用 |
| `loading` | 布尔值 | 可选，默认 `false` | 显示处理中并阻止重复点击 |
| `payload` | 普通对象 | 可选 | 随动作发送的附加负载；服务端仍要重新校验 |

## 注意事项

- 动作必须已在 `view.actions` 中声明，否则整张卡校验不通过。
- `agent` 动作只会把读到的字段和旧版数据带入后续对话；真正的写操作应由业务 MCP 执行并返回回执。
