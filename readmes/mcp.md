# 从后端 API 到 MCP

交互卡片本身不访问你的后端。业务数据由 Agent 通过 MCP 工具访问，MCP 服务再把请求转发给你的后端 API、数据库或内部服务。这样卡片只负责收集用户确认过的信息，权限和持久写入留在服务端。

## 1. 最小工具集

一个业务通常至少需要三个工具：

```text
submit_stage          写入登记（分阶段时按阶段提交）
request_status        用 request_id 查询登记/通知结果
parent_notice_send    写入通知
```

工具名可以使用业务自己的名称，但 Skill 必须引用真实可用的工具。以下结构是示意，不是某个 SDK 的完整实现：

```json
{
  "name": "submit_stage",
  "description": "提交一个登记阶段，返回下一阶段字段或最终回执。",
  "inputSchema": {
    "type": "object",
    "required": ["request_id", "stage", "fields"],
    "properties": {
      "request_id": { "type": "string" },
      "stage": { "type": "integer" },
      "flow_id": { "type": "string" },
      "fields": { "type": "object" }
    }
  }
}
```

`fields` 的键集合必须与当前阶段的规格完全一致，值保持 JSON 类型；`flow_id` 在阶段 2、3 必填，阶段 1 必须省略。

## 2. 幂等和凭据

- 写入工具必须接收 `request_id`，并按「可信租户/主体 + 工具名 + request_id」做幂等；同一请求键收到相同参数返回原结果，收到不同参数或不同工具要拒绝。
- 查询工具 `request_status` 必须只读，并返回原登记或通知记录。卡片超时或结果不确定时，Agent 应查询而不是重新创建请求键。
- 分阶段流程里，每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`；待核期间只查不写，不重发、不换键。
- 凭据通过宿主凭据或 0600 权限凭据文件传给 DSH；不要把 bearer token、API key 放进 Skill、Prompt、日志、URL 查询串或 Git。
- MCP 服务端仍要验证租户、操作者和收件人范围，不要相信模型自报身份或卡片字段。

## 3. 接到官方 DSH

把 MCP 客户端行追加到目标预设的插件列表末尾（不要覆盖预设行里的原有 Skill 工具）：

```yaml
- id: mcp-kindergarten
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    transport: streamable-http
    serverName: kindergarten
    url: http://127.0.0.1:18080/mcp
    headers:
      Authorization: !!js '`Bearer ${process.getBuiltinModule("node:fs").readFileSync(process.env.KGMCP_TOKEN_FILE, "utf8").trim()}`'
    expandTemplates: false
    toolCallTimeoutMs: 20000
    closeTimeoutMs: 5000
    failOnStartupError: true
```

启动前设置 `KGMCP_TOKEN_FILE`，并确认 token 文件存在且不可被他人读取。完整配置与预设提取见[官方 DSH 接入](dsh.md)。

## 4. 接到 Harness Studio

在 Studio 的 MCP 连接器管理中配置：

- `transport`: `streamable_http`
- `endpoint_url`: 例如 `http://kindergarten-mcp:8080/mcp`，要使用 Studio 运行时能访问的地址；
- `auth_mode`: `static_bearer`，令牌通过凭据管理配置；
- `tool_policy.allowlist`: 只列允许模型使用的三个工具。分阶段案例为 `submit_stage`、`request_status`、`parent_notice_send`。

然后创建/发布预设，引用连接器并放行租户。只放行真正需要这些工具的主体，不要暴露部署、凭据或其他租户的工具。

## 5. 本地幼儿园 MCP 示例

在 DIU 仓库根目录直接运行案例服务：

```sh
(
  set -eu
  umask 077
  dir="$HOME/.local/share/diu-kindergarten"
  mkdir -p "$dir"
  test -s "$dir/token" || openssl rand -hex 32 > "$dir/token"
  cd examples/kindergarten/mcp
  KGMCP_TOKEN_FILE="$dir/token" \
  KGMCP_STORE_PATH="$dir/state.json" \
  KGMCP_LISTEN_ADDR=127.0.0.1:18080 \
    go run .
)
```

服务地址为 `http://127.0.0.1:18080/mcp`。使用真实后端替换它时，保持工具名、参数和错误格式不变，再把 `url` 改成你的服务地址。数据只写入合成 `state.json`，不会向真实家长发送通知。
