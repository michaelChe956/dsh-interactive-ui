# 让 Agent 的回答可以操作

用户选时间、改字段、核对后再提交。Agent 收到确认过的值，按业务 Skill 调用 MCP 工具，把真实结果显示在对话里。

[从第一张卡片开始](quickstart.md) · [查看组件](components/Choice.md)

## 先试一次

选择一种领取方式，再点「继续」。在这个页面里，你能看到哪些值会传回 Agent；这里不会发送消息或创建业务记录。

```json
{
  "title": "领取入园资料",
  "summary": "请选择资料领取方式。",
  "view": {
    "modes": ["inline"],
    "root": "card",
    "components": [
      { "id": "card", "type": "Stack", "children": ["prompt", "delivery", "go"] },
      { "id": "prompt", "type": "Text", "text": "您希望怎样领取入园资料？" },
      { "id": "delivery", "type": "Choice", "label": "领取方式", "bind": "/method", "writable": "user",
        "options": [{ "value": "pickup", "label": "到园领取" }, { "value": "digital", "label": "电子版" }] },
      { "id": "go", "type": "Button", "label": "继续", "actionId": "continue", "variant": "primary" }
    ],
    "actions": [{ "id": "continue", "kind": "agent", "read": ["/method"] }]
  },
  "data": { "method": "pickup" }
}
```

## 选择你的接入方式

- [官方 DSH](dsh.md) 在原生 Web 界面里安装 npm 插件，让一个预设能读取业务 Skill 并调用 MCP 工具。
- [Harness Studio](studio.md) 在工作台中配置运行时、前端渲染包、技能目录、MCP 连接器和租户预设。

## 把卡片接到自己的业务

1. [学会描述卡片](anatomy.md)：用组件 ID 组织视图，给可编辑的字段绑定数据。
2. [决定按钮做什么](actions.md)：只把下一步需要的字段交给 Agent，区分确认、投递和业务成功。
3. [写业务 Skill](skills.md)：告诉 Agent 何时生成卡片、何时调用工具、什么时候应该停下来；每个组件页都提供 JSON、业务 Skill 片段和 Coding Agent 指令三种示例。
4. [接入 MCP](mcp.md)：让已有后端负责校验权限、保存记录、查询结果，避免重复写入。
5. [跑通幼儿园案例](kindergarten.md)：在同一会话中完成新生登记、只读查看和家长通知。
6. [使用高级功能](advanced.md)：用业务 MCP 驱动分阶段表单，每一阶段拿到新 schema 后再建卡，并了解 Form 初值类型的严格校验。

## 按任务找组件

| 你想做什么 | 从这里开始 |
| --- | --- |
| 把内容分成几个区域 | [Stack](components/Stack.md)、[Grid](components/Grid.md)、[Group](components/Group.md)、[Tabs](components/Tabs.md)、[Divider](components/Divider.md) |
| 展示状态、统计或趋势 | [Text](components/Text.md)、[Badge](components/Badge.md)、[Alert](components/Alert.md)、[Metric](components/Metric.md)、[Table](components/Table.md)、[Chart](components/Chart.md) |
| 采集用户输入 | [Choice](components/Choice.md)、[TextInput](components/TextInput.md)、[NumberInput](components/NumberInput.md)、[DateInput](components/DateInput.md)、[Form](components/Form.md) |
| 处理附件引用 | [FileList](components/FileList.md)、[FileUpload](components/FileUpload.md) |
| 展示问题、执行操作、反馈结果 | [Issues](components/Issues.md)、[ActionBar](components/ActionBar.md)、[Button](components/Button.md)、[Receipt](components/Receipt.md) |
| 编排多阶段确认与动态字段 | [高级功能：分阶段动态表单](advanced.md) |

这份手册对应 [npm 0.1.4](https://www.npmjs.com/package/@cadence-aria/dsh-iu-plugin/v/0.1.4) 和官方 DSH `0.2.2-rc.3`。本版变更：原生 DSH Web 同一会话的卡片共享一条事件流；不再为每张卡单独占用连接，最后一张正常退订时释放。「Form 初值类型建卡前校验」自 npm `0.1.2` 起随包提供。示例使用合成数据。请勿在示例中填写真实个人信息、密码或令牌。
