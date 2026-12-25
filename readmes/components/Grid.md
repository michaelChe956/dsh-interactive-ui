# Grid 栅格布局

把多个概览项排成固定列数，适合指标、状态摘要和并列的选择项。窄屏会自动收敛，避免内容挤压。

## 基础用法

老师想在卡片顶部同时看到本月登记人数和待处理提醒，用两列栅格展示两个指标。

```json
{
  "title": "本月登记概览",
  "summary": "两个合成指标帮助老师快速了解进度。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Grid", "columns": 2, "gap": 12, "children": ["total", "pending"] },
      { "id": "total", "type": "Metric", "label": "已登记", "value": 12, "unit": "人" },
      { "id": "pending", "type": "Metric", "label": "待核对", "value": 3, "unit": "人" }
    ],
    "actions": []
  },
  "data": {}
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `children` | 组件 ID 数组 | 必填 | 栅格项，顺序决定阅读顺序 |
| `columns` | 1–6 的整数 | 可选，默认 2 | 宽屏列数；窄屏折成更少列 |
| `gap` | 数字 0–64 | 可选，默认 12 | 行列间距 |
| `widths` | 正数数组 | 可选 | 各列权重；数组长度必须等于 `columns` 或未设置时的子项长度 |
| `label` | 字符串 | 可选 | 网格标题 |

## 注意事项

- 不要用 Grid 放长段说明或大表格；超出可用宽度的内容会被压缩。需要顺序阅读的长内容用 [Stack](Stack.md)。
- `widths` 只接受正数，传入 0 或字符串会变成「无法显示的内容」。
