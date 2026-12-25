# Group 内容分组

把一组内容放进带标题和说明的区域，适合在卡片里区分「申请人信息」「材料清单」等段落。

## 基础用法

入托登记卡在基本信息之外，单独标出材料核对区域。

```json
{
  "title": "幼儿园资料核对",
  "summary": "请先核对材料，再继续填写。",
  "view": {
    "modes": ["inline"],
    "root": "group",
    "components": [
      { "id": "group", "type": "Group", "label": "材料清单", "description": "以下内容仅供老师核对。", "children": ["tip", "status"] },
      { "id": "tip", "type": "Text", "text": "入园登记表、出生证明和监护人联系方式。" },
      { "id": "status", "type": "Badge", "text": "待核对", "tone": "warning" }
    ],
    "actions": []
  },
  "data": {}
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `children` | 组件 ID 数组 | 必填 | 分组内容 |
| `label` | 字符串 | 可选 | 分组标题；省略时只显示边框和内容 |
| `description` | 字符串 | 可选 | 标题下的补充说明 |

## 注意事项

- Group 不改变字段值，也不自动校验；表单字段仍由 [Form](Form.md) 或输入组件声明。
- 需要页签切换时使用 [Tabs](Tabs.md)，需要多列对齐时使用 [Grid](Grid.md)。
