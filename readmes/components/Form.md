# Form 表单

用 JSON Schema 一次描述多个字段，适合结构化登记表。字段排版和分组可由 `uiSchema` 与 `fieldMeta` 控制。

## 基础用法

入托登记卡收集孩子姓名、出生日期和监护人。用户填写后，通过卡片底部的按钮把所需字段交给 Agent。

```json
{
  "title": "新生入园登记",
  "summary": "请核对并填写三项信息。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["form", "submit"] },
      {
        "id": "form",
        "type": "Form",
        "bind": "/student",
        "label": "幼儿信息",
        "schema": {
          "type": "object",
          "required": ["name"],
          "properties": {
            "name": { "type": "string", "title": "孩子姓名", "minLength": 2 },
            "birth_date": { "type": "string", "title": "出生日期", "format": "date" },
            "guardian": { "type": "string", "title": "监护人" }
          }
        }
      },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit", "variant": "primary" }
    ],
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/student/name", "/student/birth_date", "/student/guardian"] }
    ]
  },
  "data": {
    "student": { "name": "林小满", "birth_date": "2022-08-20", "guardian": "测试家长" }
  }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `schema` | JSON Schema 子集 | 必填 | 定义字段类型、标题、必填和校验规则；支持对象与对象数组 |
| `bind` | 受限 JSON Pointer 或空字符串 | 可选 | 表单绑定的数据子树；空字符串表示整个 `data` |
| `uiSchema` | UI Schema 对象 | 可选 | 排列字段、分组和自定义展示 |
| `fieldMeta` | 字段元数据数组 | 可选 | 每项的 `path`、`label`、`writable` 等；路径必须在表单绑定子树内 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，默认 `user` | 整张表单的写入权限 |
| `badge` | 字符串 | 可选 | 表单标题旁的提示，支持 `{edited}` 替换为已修改字段数 |
| `hint` | 字符串 | 可选 | 表单说明 |
| `issues` | 问题数组 | 可选 | 表级或字段级错误、警告 |
| `resetTitle` | 字符串 | 可选 | 字段还原按钮的提示文字 |

## 交互与数据

- 字符串字段失焦后写回；数字、布尔、枚举、日期和对象数组使用对应控件。
- 校验问题来自 Schema、预检结果和用户修改；错误会阻止顶部的提交操作，修正后再重新预检。
- 字段路径用受限 JSON Pointer。表单内不支持名称含点的属性，遇到时请改用独立输入组件。
