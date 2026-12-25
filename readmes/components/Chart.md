# Chart 图表

用柱状图或折线图展示少量结构化数据，并自动附带一份等价数据表，方便读屏和复制数值。

## 基础用法

园务页面展示近三个月的合成入园登记人数，使用柱状图对比两个类别。

```json
{
  "title": "入园登记趋势",
  "summary": "最近三个月的合成统计。",
  "view": {
    "modes": ["inline"],
    "root": "chart",
    "components": [
      {
        "id": "chart",
        "type": "Chart",
        "label": "每月登记人数",
        "chart": {
          "kind": "bar",
          "categories": ["一月", "二月", "三月"],
          "series": [
            { "name": "小班", "values": [8, 10, 12] },
            { "name": "中班", "values": [5, 7, 6] }
          ]
        }
      }
    ],
    "actions": []
  },
  "data": {}
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `chart` | 对象 | 必填或配合 `bind` | 包含 `categories`、`series`，可选 `kind: "bar" \| "line"` |
| `bind` | 受限 JSON Pointer | 可选 | 从 `data` 读取图表对象 |
| `label` | 字符串 | 可选 | 图表标题和等价表标题 |

`categories` 最多 60 个，`series` 最多 12 组；每组 `values` 必须与 `categories` 等长且每个值都是数字。

## 注意事项

- 图表只读，不支持用户改值。需要交互时，用 [Table](Table.md) 展示明细，用 [Choice](Choice.md) 或 [Button](Button.md) 承接操作。
- 折线图请显式写 `"kind": "line"`；省略时默认是柱状图。
