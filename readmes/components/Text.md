# Text 文本

展示说明文字、状态描述或数据摘要。所有内容按纯文本输出，不会执行 HTML 或脚本。

## 基础用法

卡片先展示一条合成的孩子信息，再展示由宿主数据绑定的状态；用户不需要编辑时可以只读查看。

```json
{
  "title": "入园资料",
  "summary": "孩子的登记状态。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["intro", "status"] },
      { "id": "intro", "type": "Text", "text": "请核对以下登记信息。" },
      { "id": "status", "type": "Text", "bind": "/status", "tone": "muted" }
    ],
    "actions": []
  },
  "data": { "status": "资料已保存，等待老师核对。" }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `text` | 字符串 | 可选 | 静态文本内容 |
| `segments` | 字符串或富文本片段数组 | 可选 | 需要强调、代码样式或换行时使用 |
| `bind` | 受限 JSON Pointer | 可选 | 从 `data` 读取只读值；支持对象/数组的展示 |
| `tone` | `default` / `muted` / `strong` / `mono` | 可选，默认 `default` | 文本展示语气 |

富文本片段可以写 `{ "text": "重点", "strong": true }`、`{ "text": "编号", "code": true }` 或 `{ "br": true }`。

## 注意事项

- `text` 与 `segments` 同时提供时，以 `segments` 为准。空值显示为占位符「—」。
- 不要把令牌、密码或个人敏感信息写入 `text`、示例数据或日志。
