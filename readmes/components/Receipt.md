# Receipt 回执

展示一次操作的结果，支持成功、部分生效、失败、处理中和结果待核对五种状态。回执正文应来自真实业务工具，不要用静态文案假装写入成功。

## 基础用法

Agent 调用登记工具成功后，把真实返回的登记编号、孩子姓名和写入位置放进回执卡。

```json
{
  "title": "新生入园登记回执",
  "summary": "登记已写入本地测试服务。",
  "view": {
    "modes": ["inline"],
    "root": "receipt",
    "components": [
      {
        "id": "receipt",
        "type": "Receipt",
        "label": "入园登记回执",
        "status": "succeeded",
        "summary": "林小满的入园登记已保存。",
        "meta": "来源：本地幼儿园测试 MCP",
        "items": [
          { "label": "登记编号", "value": "enr_demo_001", "highlight": true },
          { "label": "班级", "value": "小班" },
          { "label": "监护人", "value": "测试家长" }
        ]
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
| `status` | `pending` / `succeeded` / `partial` / `failed` / `unknown` | 可选，默认 `succeeded` | 回执状态和图标、文字 |
| `label` | 字符串 | 可选，默认「处理回执」 | 回执标题 |
| `summary` | 字符串 | 可选 | 结果摘要 |
| `items` | `{label,value}` 数组 | 可选 | 明细；`highlight: true` 可强调关键字段，值可为字符串、数字或布尔值 |
| `meta` | 字符串 | 可选 | 时间、来源等补充信息 |
| `actionId` | 字符串 | 可选 | 回执底部的继续查看动作 |
| `actionLabel` | 字符串 | 可选，默认「查看详情」 | 底部分按钮文字 |

## 注意事项

- `succeeded` 只代表你写入回执时的判断。只有工具真实返回成功并给出持久化依据，才能把状态写成 `succeeded`。
- 结果不确定时使用 `unknown` 并提示用户用原请求键查询，不要重新提交一次。
