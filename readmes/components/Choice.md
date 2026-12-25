# Choice 选择

让用户从一组选项里单选或多选。值是业务选项的稳定值，而不是显示标签；适合选择领取方式、班级或通知渠道。

## 基础用法

入园助手请家长选择资料领取方式。用户选好后点击「确认继续」，选中的值会传给 Agent。

```json
{
  "title": "领取入园资料",
  "summary": "请选择资料领取方式。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["method", "submit"] },
      {
        "id": "method",
        "type": "Choice",
        "label": "领取方式",
        "bind": "/method",
        "writable": "user",
        "options": [
          { "value": "pickup", "label": "到园领取" },
          { "value": "digital", "label": "电子版" }
        ]
      },
      { "id": "submit", "type": "Button", "label": "确认继续", "actionId": "continue", "variant": "primary" }
    ],
    "actions": [{ "id": "continue", "kind": "agent", "read": ["/method"] }]
  },
  "data": { "method": "pickup" }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `options` | `{value,label}[]` | 必填 | 可选项；`value` 是写回数据的值 |
| `bind` | 受限 JSON Pointer | 必填 | 绑定的数据路径，必须在 `data` 中存在 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，默认 `user` | 谁可以修改该值 |
| `multi` | 布尔值 | 可选，默认 `false` | 为 true 时多选，值为数组 |
| `inline` | 布尔值 | 可选，默认 `false` | 选项横向排布 |
| `display` | `radio` / `select` | 可选，默认 `radio` | 展示为单选/复选框或下拉选择 |
| `required` | 布尔值 | 可选，默认 `false` | 标为必填并显示星号 |
| `description` | 字符串 | 可选 | 字段说明 |
| `status` | `ok` / `warn` / `err` | 可选 | 字段状态样式 |
| `issues` | 问题数组 | 可选 | 字段旁的错误或警告 |

## 交互与数据

- 单选缺省值为选项值字符串；多选为选项值数组。清空单选时写回 `null`。
- 用户修改会保存为草稿；只有带动作的按钮触发 `prepare` 和确认后才交给 Agent。
- `writable: "none"` 或 `"ai"` 时用户看到只读文本，不能在卡片里修改；`ai` 留给后续 `ui_update` 回写。
