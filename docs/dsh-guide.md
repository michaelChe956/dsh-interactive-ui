# DSH 原生使用手册：`@cadence-aria/dsh-iu-plugin` + 幼儿园案例

本手册描述在**官方 DSH** `@deepseek-ai/dsh@0.2.2-rc.3` 原生 Web profile 中使用 `@cadence-aria/dsh-iu-plugin`，示例统一使用 [`examples/kindergarten/`](../examples/kindergarten/README.md) 的三功能幼儿园案例。

> 只使用官方 DSH 的插件、Skills、MCP 和 Profile 机制；不要 fork、修改 DSH 源码、子包或编译产物。需要修改 DSH 本身时，向 DSH 上游提交 issue/PR。DSH 版本可以保持当前版本或跟随官方升级，但插件需重新验证兼容性。

## 1. 安装官方 DSH 与创建 profile

```sh
# 使用官方发布版本
npm install -g @deepseek-ai/dsh@0.2.2-rc.3
dsh --version   # 应显示 0.2.2-rc.3
```

为独立的测试环境创建 Web profile：

```sh
export DSH_HOME=/tmp/dsh-kindergarten-demo

dsh --profile kindergarten-demo --from-default-profile web --dump-config
```

`--from-default-profile web` 会生成一个 disposable profile；不要操作真实用户的 `~/.dsh`，除非你明确要在个人 profile 中使用。

## 2. 通过 npm 安装 UI 插件

插件包名是 `@cadence-aria/dsh-iu-plugin`。**正式/测试环境从 npm registry 安装固定版本：**

```sh
dsh plugin --profile kindergarten-demo add @cadence-aria/dsh-iu-plugin@0.1.0
```

本地开发、HMR 迭代或验证尚未发布的版本时，可以打包本地 tarball 安装（仅用于本地开发，不要把该路径写进正式/测试环境配置）：

```sh
cd dsh-interactive-ui
pnpm install --frozen-lockfile
pnpm -r build
cd packages/dsh-plugin
npm pack --pack-destination /tmp/iui-npm
dsh plugin --profile kindergarten-demo add /绝对路径/cadence-aria-dsh-iu-plugin-0.1.0.tgz
```

检查安装结果：

```sh
# 应看到 @cadence-aria/dsh-iu-plugin 0.1.0，且没有 incompatible / skipping profile bundle
dsh --profile kindergarten-demo --dump-config | grep -n -A2 'id: interactive-ui'
```

说明：

- 插件包声明精确的 `engines.dsh: "0.2.2-rc.3"`；不要用 `allow-version --accept-risk` 绕过兼容性检查。
- 原生 Web 运行时使用包内的 `dist/index.js` 与随包通用 UI Skill `skills/dsh-interactive-ui/SKILL.md`；插件启动后自动把通用 UI Skill 登记到 runtime Skill 层。
- 插件还提供 `studio-entry` 导出给 Harness Studio；在官方 DSH 原生 Web 中不需要使用 Studio 入口。

## 3. 放置业务 Skills

三份幼儿园 Skill 来自 DIU 案例目录：

```text
examples/kindergarten/skills/
├── kindergarten-enrollment/SKILL.md
├── kindergarten-enrollment-view/SKILL.md
└── kindergarten-parent-notice/SKILL.md
```

在**目标项目工作目录**放置：

```text
<项目根>/.dsh/skills/kindergarten-enrollment/SKILL.md
<项目根>/.dsh/skills/kindergarten-enrollment-view/SKILL.md
<项目根>/.dsh/skills/kindergarten-parent-notice/SKILL.md
```

项目根需要能被 DSH 识别（建议在项目目录执行 `git init`）。通用 UI Skill 不需要再放到项目目录，它由插件 runtime 注册；不要在项目目录放一个同名 `dsh-interactive-ui` Skill 覆盖它。

## 4. 配置真实模型与 MCP

编辑 disposable profile 的 `cordis.patch.yml`。不要将真实密钥写进配置文件、命令行参数或日志。

### 4.1 模型 provider

使用真实 DeepSeek Flash 网关时，可以在 patch 层配置 `llm-pi-ai`：

```yaml
- id: llm-pi-ai
  config:
    providers:
      deepseek-flash-gateway:
        apiKeyEnv: DEEPSEEK_FLASH_API_KEY
        displayName: DeepSeek Flash Gateway
        api: openai-completions
        baseURL: http://<gateway-host>/v1
        models:
          - id: deepseek-flash
            name: deepseek-flash
            contextWindow: 128000
            maxTokens: 8192
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: deepseek-flash-gateway
    model: deepseek-flash
```

`DEEPSEEK_FLASH_API_KEY` 通过 DSH 的 credentials-local（`$DSH_HOME/.credentials.yaml` 的 `refs`）或环境变量提供，文件权限必须为 `0600`，不要把值放进 YAML。

### 4.2 幼儿园 MCP

在**目标 preset**（通常为 `preset-standard`）的 `config.plugins` 中加入 `@deepseek-ai/dsh-mcp-client` 行。rc.3 拒绝对 preset 行做局部 `insert`，应重述该 preset 的完整配置，并在末尾加入：

```yaml
      - id: mcp-kindergarten
        name: '@deepseek-ai/dsh-mcp-client'
        config:
          transport: streamable-http
          serverName: kindergarten
          url: http://kindergarten-mcp:8080/mcp
          headers:
            Authorization: !!js '`Bearer ${process.getBuiltinModule("node:fs").readFileSync("/run/secrets/kg-mcp-token", "utf8").trim()}`'
          expandTemplates: false
          toolCallTimeoutMs: 20000
          closeTimeoutMs: 5000
          failOnStartupError: true
```

这是 rc.3 实测可用的配置形式：

- 测试环境中 preset scope 使用 `${credential:...}` + `expandTemplates: true` 会报 `MCP credential templates require a credentials provider`；因此这里使用 `expandTemplates: false`，并让运行时从 0600 token 文件读取 Authorization。
- `/run/secrets/kg-mcp-token` 换成你的实际只读 secret 文件路径；不要把 token 写入 `cordis.patch.yml`、报告或仓库。
- 如果目标部署提供 preset scope 可见的 credentials provider，可以改用 `${credential:...}` + `expandTemplates: true`，但仍不要把值写进配置。
- 本案例 MCP 服务代码和启动说明见 `examples/kindergarten/mcp/`；工具白名单应包含 `student_enroll`、`request_status`、`parent_notice_send`。

## 5. 启动并验证原生会话

在目标项目工作目录启动（DSH 拒绝 wildcard bind，需指定具体本机 IP）：

```sh
cd <项目根>
dsh --profile kindergarten-demo web --host 127.0.0.1 --port 5273 --no-open
```

打开终端打印的带 token URL，选择项目工作目录作为 workspace。检查会话工具清单应包含：

- `ui_present`、`ui_update`、`ui_close`
- `skill`
- `mcp__kindergarten__student_enroll`
- `mcp__kindergarten__request_status`
- `mcp__kindergarten__parent_notice_send`

如果端口/宿主名不同，按实际地址使用；不要在生产网络暴露无 token 的 Web 端口。

## 6. 幼儿园三功能验收

在同一个原生会话按顺序发送：

```text
你好，我想登记一名新生入园小朋友的信息
```

确认卡片后检查真实登记回执；然后继续：

```text
请查看刚才的入园登记信息
```

确认只读查看卡，执行轨迹应使用原登记 `request_id` 调用 `mcp__kindergarten__request_status`；然后：

```text
给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。
```

检查通知确认卡并确认后，执行轨迹应调用 `mcp__kindergarten__parent_notice_send`，并出现通知回执。

预期：

- 全组件登记卡包含 41 个组件、全部 22 类组件，支持 inline + fullscreen；
- 登记卡和回执卡保留在同一会话；
- `request_status` 是只读查询，不重新登记；
- 通知确认前不调用发送工具；
- 所有字段/ID 来自真实 MCP 返回，测试只用合成数据。

## 7. 原生 Web 中的交互与接口边界

DSH 原生模式不使用 Harness Studio 的 REST API，而是由插件包内的浏览器半侧和 DSH Host 完成交互：

- `package.json` 的 `dsh.client` 声明把 UI 客户端注入 `@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-chat`、`@deepseek-ai/dsh-client-ui-tool`；插件随包注册 `ui_present`、`ui_update`、`ui_close` 三个 Agent 工具与 `dsh-interactive-ui` 通用 Skill；
- 模型调用 `ui_present` 后，插件 Host 在 profile 下持久化卡片（`$DSH_HOME/profiles/<profile>/interactive-ui/store.sqlite`）并把卡片锚定到当前会话；
- 前端由 DSH 原生 Web UI 渲染卡片视图：`expand`/`collapse` 等本地动作只在浏览器内切换 inline/fullscreen，不创建新回合；
- 用户点击 `agent` 类动作时，DSH Host 弹出确认面板显示动作摘要和获准字段投影；确认后把 `IUI_AGENT_ACTION/1` 文本作为同一会话的后续回合交给同一 Agent；
- Agent 在后续回合读取适用业务 Skill，调用当前 preset 中的 MCP 工具（模型看到 `mcp__<serverName>__<原始工具名>`），再用 `ui_present` 展示回执；卡片确认本身不是 MCP 授权，授权在 MCP 服务端/连接器执行。

用户可见效果：登记请求先生成「全组件登记卡」（inline + fullscreen），确认前不调用登记写工具；查看请求只生成只读详情卡；通知请求先生成确认卡，确认后才写入本地测试 inbox 并出现回执卡。

## 8. 实测结果（2026-12-25）

2026-12-25 使用官方 `@deepseek-ai/dsh@0.2.2-rc.3` 和隔离 profile 实测本手册流程：

- 通过 `dsh plugin --profile npm-e2e add @cadence-aria/dsh-iu-plugin@0.1.0` 从 npm registry 安装；profile bundle 与 `interactive-ui` 配置生效，插件启动日志 `native_started`、`tools: 3`；
- 真实模型 DeepSeek Flash（`deepseek-flash-gateway`，`openai-completions`）；真实 MCP 服务 `http://kindergarten-mcp:8080/mcp`（`serverName: kindergarten`）；
- 同一会话 5 个 turn 全部 `completed`：模型通过 `skill` 读取 `kindergarten-enrollment`、`dsh-interactive-ui`、`kindergarten-enrollment-view`、`kindergarten-parent-notice`，依次真实调用 `mcp__kindergarten__student_enroll`、`mcp__kindergarten__request_status`、`mcp__kindergarten__parent_notice_send`；
- 会话生成 5 张卡片：全组件登记卡（41 个组件、22 类组件、`inline+fullscreen`）、登记回执（3/3）、只读查看卡（13/10）、通知确认卡（11/8）、通知回执（4/4）；
- 查看操作前后 MCP 状态计数不变；登记与通知各写入 1 次，状态计数最终为 `requests=18`、`enrollments=10`、`inbox=8`；
- 测试中模型有一次 `ui_present` 因给不可绑定 `Text` 声明写权限被严格拒绝，收到错误后重试成功，未产生业务写入；DSH 源码未做任何修改。

完整环境、卡片结构、工具轨迹与 Studio 对照见 [`kindergarten-case-test-report.md`](kindergarten-case-test-report.md)。

## 9. 注意事项与排障

1. **不要修改 DSH 源码**。插件兼容性优先通过 `engines.dsh` 和官方 profile 机制验证；DSH 需要改动时走上游 issue/PR。
2. **版本升级**：可以保持当前锁版或跟随官方版本，但必须重新验证插件与业务案例；不要用放宽 `engines.dsh` 的方式掩盖兼容问题。
3. **`ui_present` JSON 严格解析**：模型偶发生成非法 JSON、字段层级错误或无写权限组件绑定/声明时，DSH 会拒绝且不建卡；让模型按 Skill、工具描述和错误反馈重试。不要在客户端截断/修补 JSON、放宽解析或修改 DSH 源码。
4. **凭据**：token/API key 只能由 0600 凭据文件、credentials provider 或受控环境注入；禁止进入 `cordis.patch.yml`、Prompt、日志、报告和仓库。
5. **MCP 工具名**：模型实际看到的是 `mcp__<serverName>__<原始工具名>`；如果启动后看不到 MCP 工具，检查 preset 的 `dsh-mcp-client` 行是否在正确的目标 preset 内、MCP 是否可达以及 `failOnStartupError` 的启动日志。
6. **DSH 原生与 Studio 的接口差异**：Studio 使用 `/api/v1/conversations/.../ui/surfaces/...` REST API 与 SSE；DSH 原生依赖插件客户端与 DSH Host 内部协议，不要把 Studio 的服务端 API 或 `.dsh/skills-run` 物化机制套到 DSH 原生 profile。
