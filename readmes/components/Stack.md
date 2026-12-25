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
