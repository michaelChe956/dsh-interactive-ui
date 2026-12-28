# 第一张交互卡

先不接业务 MCP，只让 Agent 生成一张能在页面里改值、点击的卡片。完成后你会看到：用户的选择回到对话，Agent 继续处理；页面不会自动执行后端写入。

```motion pipeline
```

## 1. 安装插件

### 官方 DSH

需要官方 DSH `0.2.2-rc.3`、Node 24 和 npm。新环境运行：

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.3
umask 077
export DSH_HOME="$(mktemp -d)"
dsh --profile iui-demo --from-default-profile web --dump-config > "$DSH_HOME/initial.yml"
dsh plugin --profile iui-demo add @cadence-aria/dsh-iu-plugin@0.1.4
dsh --profile iui-demo --dump-config | grep -A1 '^- id: interactive-ui'
```

### Harness Studio

在已有 Studio 的镜像构建中从 npm 安装固定版本：

```sh
docker build --build-arg IUI_PLUGIN_PACKAGE=@cadence-aria/dsh-iu-plugin@0.1.4 \
  -f server/Dockerfile.all-in-one -t harness-studio:iui .
```

然后把模型、通用 UI Skill、租户和预设配置好（含 `runtime.dsh.iui.preset_ids` 白名单，见 [Harness Studio](studio.md)）。白名单是**追加**语义：新增业务预设时保留原有的通用助手预设。Studio 的服务端镜像负责安装插件；工作台前端的渲染包由 Studio 镜像的 `web/vendor/iui` 提供，两者独立版本，按兼容性升级；0.1.3 升到 0.1.4 不需要更新前端供应包。

## 2. 让 Agent 生成卡片

新建一个会话，发送：

> 请用交互卡片给我做一个领取资料方式的选择。提供「到园领取」和「电子版」两个选项，选完后再告诉我下一步。不要真的提交任何业务数据。

Agent 读取通用 UI Skill 后调用 `ui_present`，页面出现类似下面的卡片。下面这段 JSON 是你可以自己复制到业务 Skill 中的最小参数：

```json
{
  "title": "领取入园资料",
  "summary": "请选择资料领取方式。",
  "view": {
    "modes": ["inline"],
    "root": "root",
    "components": [
      { "id": "root", "type": "Stack", "children": ["prompt", "method", "go"] },
      { "id": "prompt", "type": "Text", "text": "您希望怎样领取入园资料？" },
      { "id": "method", "type": "Choice", "label": "领取方式", "bind": "/method", "writable": "user",
        "options": [{ "value": "pickup", "label": "到园领取" }, { "value": "digital", "label": "电子版" }] },
      { "id": "go", "type": "Button", "label": "继续", "actionId": "continue", "variant": "primary" }
    ],
    "actions": [{ "id": "continue", "kind": "agent", "read": ["/method"] }]
  },
  "data": { "method": "pickup" }
}
```

## 3. 在页面里操作

1. 选择「电子版」；
2. 点击「继续」；
3. 如果是 `agent` 动作，宿主先展示确认面板，列出将发送的字段和警告；
4. 勾选必要的确认项并点击 **确认并执行**；
5. 页面向同一会话追加一条动作消息，Agent 收到 `IUI_AGENT_ACTION/1`（`projection["/method"]` 为 `"digital"`）后继续回复。

> 卡片上显示「已发送」或「已受理」只说明动作消息进入了会话。要判断业务是否完成，看业务工具结果和持久记录。

## 下一步

- [理解卡片结构](anatomy.md)
- [写业务 Skill](skills.md)
- [接入真实 MCP](mcp.md)
- [查看 22 类组件](README.md#按任务找组件)
