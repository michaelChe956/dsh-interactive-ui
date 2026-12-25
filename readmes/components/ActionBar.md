# ActionBar 操作栏

把说明文字、未保存提示和主要操作放在卡片底部。可以让主按钮在草稿未保存或校验未通过时禁用。

## 基础用法

登记卡填写姓名后，底部显示「确认提交」；如果还有未保存修改，操作栏会提示并禁用主按钮。

```json
{
  "title": "填写入园信息",
  "summary": "请填写姓名后提交。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "bar"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/name", "writable": "user", "required": true },
      { "id": "bar", "type": "ActionBar", "label": "确认无误后继续", "actionId": "submit", "actionLabel": "确认提交" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/name"] }]
  },
  "data": { "name": "" }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `label` | 字符串 | 可选 | 操作栏左侧的说明 |
| `actionId` | 动作 ID | 可选 | 主按钮引用的动作；未设置时只显示说明 |
| `actionLabel` | 字符串 | 可选，默认「继续」 | 主按钮文字 |
| `requireSubmittable` | 布尔值 | 可选，默认 `true` | 草稿未保存、存在阻断问题或被拒输入时禁用主按钮 |
| `children` | 组件 ID 数组 | 可选 | 放在同一行的附加按钮；每个子组件只能有一个父节点 |

## 注意事项

- 只读的 `actionId` 仍要做预检和确认，不能把它当成本地无副作用按钮。
- 有被拒输入时操作栏会显示「有未保存的输入」；请让用户修正或还原后再提交。
