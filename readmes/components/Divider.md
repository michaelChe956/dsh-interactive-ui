# Divider 分隔线

把卡片内容隔开，强调阅读段落边界；可带一行居中标题。

## 基础用法

登记卡先说明孩子的信息，再用分隔线引出「家长联系方式」部分。

```json
{
  "title": "入园登记",
  "summary": "分两部分核对幼儿资料。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["child", "line", "parent"] },
      { "id": "child", "type": "Text", "text": "幼儿信息：林小满，2022-08-20。" },
      { "id": "line", "type": "Divider", "label": "家长联系方式" },
      { "id": "parent", "type": "Text", "text": "监护人：测试家长。" }
    ],
    "actions": []
  },
  "data": {}
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `label` | 字符串 | 可选 | 显示在分隔线中间的标题；省略时是一条细线 |

## 注意事项

- 分隔线没有数据绑定，也不会触发动作。
- 优先用于内容分段，不要用它模拟表单校验或阻断提交。
