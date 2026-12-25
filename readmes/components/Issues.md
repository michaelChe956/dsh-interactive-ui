# Issues 问题清单

集中展示校验错误、警告和提示，可选「定位」按钮把键盘焦点移到对应字段。

## 基础用法

登记卡在提交前显示两个问题：姓名还没填写，以及班级需要确认。

```json
{
  "title": "核对入园登记",
  "summary": "请在提交前处理以下问题。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "issues", "submit"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/name", "writable": "user", "required": true },
      {
        "id": "issues",
        "type": "Issues",
        "label": "待处理",
        "locate": true,
        "items": [
          { "severity": "error", "message": "请填写孩子姓名", "path": "/name" },
          { "severity": "warning", "message": "班级将在提交时再次确认" }
        ]
      },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/name"] }]
  },
  "data": { "name": "" }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `items` | 问题数组 | 可选 | 静态问题；每项有 `severity` 和 `message`，可选 `path` |
| `bind` | 受限 JSON Pointer | 可选 | 绑定数据中的问题数组 |
| `rules` | 规则数组 | 可选 | 按绑定对象的相对路径检查 `empty` / `filled` / `always` |
| `verdict` | 对象 | 可选 | 按错误/警告数量显示 `blocked` / `warn` / `pass` 文案和分数 |
| `locate` | 布尔值 | 可选，默认 `false` | 显示定位按钮；需要问题带 `path` 且同卡有对应控件 |
| `label` | 字符串 | 可选 | 问题清单标题 |

## 注意事项

- 问题清单只负责展示；是否允许提交由宿主预检和按钮状态决定，不要只在文案里写「不能提交」。
- `locate` 只移动焦点，不会修改字段，也不会替用户确认。
