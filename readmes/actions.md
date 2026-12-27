# 动作、确认与回执

交互卡片的按钮不是直接执行数据库写入的按钮。它触发一个已声明的动作，宿主会把经过校验和用户确认的值送回 Agent，Agent 再调用业务 MCP。

## 动作的三种类别

| 类别 | 谁执行 | 用途 |
| --- | --- | --- |
| `agent` | Agent 继续对话 | 请求下一步处理，例如「提交登记」；Agent 收到字段后调用业务工具 |
| `tool` | 宿主获准模板展开 | 由业务平台预先审批的工具调用；不建议模型内联声明 |
| `local` | 宿主本地处理 | 只有宿主白名单内的本地视图操作可执行；官方 DSH 仅 `expand`/`collapse`/`sort`/`locate`/`page`/`reset`，文件打开与选择需要宿主另行接线 |

## 一个完整的 agent 动作

```json
{
  "title": "确认入园登记",
  "summary": "请核对后提交。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["name", "submit"] },
      { "id": "name", "type": "TextInput", "label": "孩子姓名", "bind": "/child_name", "writable": "user" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [{ "id": "submit", "kind": "agent", "read": ["/child_name"] }]
  },
  "data": { "child_name": "林小满" }
}
```

点击「确认提交」后发生：

1. 页面保存尚未落盘的草稿；
2. 宿主对动作做预检，列出将发送的字段、问题与警告；
3. 用户确认后，ActionClient 生成新的 `operationId` 并派发；
4. 卡片收到 `ui_receipt`；
5. Agent 的同一会话收到 `IUI_AGENT_ACTION/1` 消息，调用 `submit_stage` 等业务工具；
6. 业务工具返回真实结果后，Agent 用 [Receipt](components/Receipt.md) 创建回执卡。

## 用户确认前需要知道什么

- 确认面板上的字段必须与真正发送的内容一致；不要把未展示的字段偷偷写进 `read`。
- 有警告时，用户需要勾选适用警告。默认按钮在未确认、未保存或被校验阻断时可能禁用。
- 预检失败后，用户修正字段可以再次预检；不要在卡片外重试同一个旧确认面板。

## UI 回执不等于业务成功

`ui_receipt.status = "succeeded"` 只说明这一次动作消息已投递或已处理。只有业务工具返回记录编号、查询结果或持久写入证据，才能把业务回执标为成功。

> 如果网络中断或超时，使用原来的业务 `request_id` 查询状态；不要生成新的请求键再次提交。

分阶段流程里还有一条更强的约束：**每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`**。用户在同一张卡上再次点击提交时，新消息里的 `operationId` 不作为新的请求键——否则阶段 1 会新建一条流程与一条登记。待核期间只查不写：只用原键调只读查询工具，不重发、不换键、不跳步。

## 本地动作

`local` 动作由宿主决定行为（官方 DSH 只执行 `expand`、`collapse`、`sort`、`locate`、`page`、`reset` 六个白名单动作）。[FileList](components/FileList.md) 和 [FileUpload](components/FileUpload.md) 的打开与选择入口只有在宿主另行接入 `openFile` / `pickFile` 能力时才可用，不应直接承诺写入了外部系统。
