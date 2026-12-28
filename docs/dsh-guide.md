# DSH 原生使用手册：`@cadence-aria/dsh-iu-plugin` + 幼儿园案例

本手册描述在**官方 DSH** `@deepseek-ai/dsh@0.2.2-rc.3` 原生 Web profile 中使用 `@cadence-aria/dsh-iu-plugin`，示例统一使用 [`examples/kindergarten/`](../examples/kindergarten/README.md) 的幼儿园单预设案例：**三阶段入园登记 → 入园登记信息查看（只读）→ 家长通知**。这条流程与 Harness Studio 手册一致，只是换宿主。

> 只使用官方 DSH 的插件、Skills、MCP 和 Profile 机制；不要 fork、修改 DSH 源码、子包或编译产物。需要修改 DSH 本身时，向 DSH 上游提交 issue/PR。DSH 版本可以保持当前版本或跟随官方升级，但插件需重新验证兼容性。

## 1. 安装官方 DSH 与创建 profile

```sh
# 使用官方发布版本
npm install -g @deepseek-ai/dsh@0.2.2-rc.3
dsh --version   # 应显示 0.2.2-rc.3
```

在新目录内创建 Web profile。以下命令在同一个终端执行。**只执行一次**：`--from-default-profile web` 会替换整个同名 profile，包括插件、配置和默认卡片库。已有环境请设置原来的 `DSH_HOME` 并省略初始化。

```sh
umask 077
DSH_HOME=$(mktemp -d)
export DSH_HOME
dsh --profile kindergarten-demo --from-default-profile web --dump-config > "$DSH_HOME/initial.yml"
```

这是可丢弃的测试环境。长期使用请改用持久目录；后续终端须指向同一目录。

## 2. 通过 npm 安装 UI 插件

插件包名是 `@cadence-aria/dsh-iu-plugin`。**正式/测试环境从 npm registry 安装固定版本：**

```sh
dsh plugin --profile kindergarten-demo add @cadence-aria/dsh-iu-plugin@0.1.4
```

只做本地开发时，可**改用**原生专用打包命令。在 DIU 仓库根目录执行以下命令；这是安装快照，不是热更新。每次改动后都要重建、重装并重启该 profile。

```sh
pnpm install --frozen-lockfile
pnpm -r build
(
  cd packages/dsh-plugin
  pnpm run pack:plugin
  dsh plugin --profile kindergarten-demo add "$PWD/dist/cadence-aria-dsh-iu-plugin-0.1.4.tgz"
)
```

此精简包不含 Studio 入口，不能用于 Studio 镜像或作为正式发布物。

检查安装结果：

```sh
# 分别核对已安装的版本与生效的配置行
node -p "require(process.env.DSH_HOME + '/profiles/kindergarten-demo/node_modules/@cadence-aria/dsh-iu-plugin/package.json').version"
dsh --profile kindergarten-demo --dump-config | grep -A1 "^- id: interactive-ui"
```

说明：

- 插件包声明精确的 `engines.dsh: "0.2.2-rc.3"`；不要用 `allow-version --accept-risk` 绕过兼容性检查。
- 原生 Web 运行时使用包内的 `dist/index.js` 与随包通用 UI Skill `skills/dsh-interactive-ui/SKILL.md`；插件启动后自动把通用 UI Skill 登记到 runtime Skill 层。
- 插件还提供 `studio-entry` 导出给 Harness Studio；在官方 DSH 原生 Web 中不需要使用 Studio 入口。

## 3. 放置业务 Skills

三份幼儿园 Skill 来自 DIU 案例目录：

```text
examples/kindergarten/skills/
├── kindergarten-staged-enrollment/SKILL.md
├── kindergarten-enrollment-view/SKILL.md
└── kindergarten-parent-notice/SKILL.md
```

在**目标项目工作目录**放置：

```text
<项目根>/.dsh/skills/kindergarten-staged-enrollment/SKILL.md
<项目根>/.dsh/skills/kindergarten-enrollment-view/SKILL.md
<项目根>/.dsh/skills/kindergarten-parent-notice/SKILL.md
```

`examples/kindergarten/skills/kindergarten-enrollment/SKILL.md` 是历史单步登记 Skill，当前流程不使用，不要放进项目目录。

项目根需要能被 DSH 识别（建议在项目目录执行 `git init`）。通用 UI Skill 不需要再放到项目目录，它由插件 runtime 注册；不要在项目目录放一个同名 `dsh-interactive-ui` Skill 覆盖它。

## 4. 配置真实模型与 MCP

编辑 `$DSH_HOME/profiles/kindergarten-demo/cordis.patch.yml`。先按[案例的 MCP 启动说明](../examples/kindergarten/README.md)运行测试服务。下面假定 DSH 与 MCP 在同一台主机运行；不要把密钥值写进补丁、命令行或日志。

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
        baseURL: https://<gateway-host>/v1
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

在**目标预设**（通常为 `preset-standard`）的 `config.plugins` 中增加 `@deepseek-ai/dsh-mcp-client`。先按 [README §2.5](../README.md#25-把业务-mcp-挂到目标预设) 导出并保留预设原有配置和插件行。rc.3 不能对预设行直接做 `insert`；以下是追加到插件列表末尾的片段，不能单独替换整份补丁：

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

本机示例在下方启动命令中传入凭据文件**路径**。容器实测使用相同的文件读取方式，地址与路径按部署环境调整：

- 测试环境中 preset scope 使用 `${credential:...}` + `expandTemplates: true` 会报 `MCP credential templates require a credentials provider`；因此这里使用 `expandTemplates: false`，并让运行时从 0600 token 文件读取 Authorization。
- DSH 和 MCP 分属不同容器时，`127.0.0.1` 指向 DSH 自己。改用共享网络上的服务地址（实测为 `http://kindergarten-mcp:8080/mcp`），让 DSH 以只读方式访问相同凭据，`KGMCP_TOKEN_FILE` 指向容器内的实际路径。
- 如果目标部署提供 preset scope 可见的 credentials provider，可以改用 `${credential:...}` + `expandTemplates: true`，但仍不要把值写进配置。
- 在目标会话确认发现了 `submit_stage`、`request_status`、`parent_notice_send`。Studio 的连接器白名单不是原生预设配置项。

## 5. 启动并验证原生会话

进入第 3 节已放置业务 Skills 的项目根，确保 5273 空闲。若本机已有 Studio 在 5273 运行，不要同时启动两个宿主。以下命令与本机 MCP 示例使用同一凭据文件；如果你改了示例目录，须同步修改该路径。

```sh
export KGMCP_TOKEN_FILE="$HOME/.local/share/diu-kindergarten/token"
test -s "$KGMCP_TOKEN_FILE" && dsh --profile kindergarten-demo --host 127.0.0.1 --port 5273 --no-open
```

打开终端打印的带 token URL，选择项目工作目录作为 workspace。检查会话工具清单应包含：

- `ui_present`、`ui_update`、`ui_close`
- `skill`
- `mcp__kindergarten__submit_stage`
- `mcp__kindergarten__request_status`
- `mcp__kindergarten__parent_notice_send`

只在本机使用终端打印的登录地址，不要把含令牌的地址复制到聊天、截图或报告。

## 6. 幼儿园案例验收

只使用合成数据，例如「测试小沐、2022-08-20、小班、测试家长」。在同一个原生会话按顺序发送。

### 6.1 三阶段登记

```text
你好，我想登记一名新生入园小朋友的信息
```

1. 只出现阶段 1 卡，卡上只有阶段 1 的四个字段；确认前轨迹里**没有** `submit_stage`。
2. 填写阶段 1 字段、点击提交，在确认面板核对字段并勾选适用警告后确认执行 → 出现阶段 2 卡，字段来自返回的 `next_stage.fields[]`。
3. 确认阶段 2 → 出现阶段 3 卡。
4. 确认阶段 3 → 出现回执卡，含真实 `enrollment_id` / `recipient_id`。

三次 `submit_stage` 的 `request_id` 分别等于对应动作消息的 `operationId`；全程没有 `student_enroll` 调用。

### 6.2 只读查看

```text
请查看刚才的入园登记信息
```

查看卡只读，无需点击确认。核对轨迹是否用**阶段 3 的 `request_id`** 调用了 `mcp__kindergarten__request_status`；登记与通知记录数不变。

### 6.3 家长通知

```text
给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。
```

检查通知确认卡并确认后，执行轨迹应调用 `mcp__kindergarten__parent_notice_send`，并出现通知回执；通知使用独立于登记和三个阶段的请求键。

预期：

- 三张阶段卡 + 回执卡的组件类型并集等于协议 22 类，每张阶段卡支持 inline + fullscreen；
- 阶段 2、阶段 3 卡只在上一阶段返回 `next_stage` 后创建，旧卡保留未关闭；
- `request_status` 是只读查询，不重新登记；
- 通知确认前不调用发送工具；
- 登记输入来自合成数据；业务编号与写入结果必须来自真实 MCP 回执。UI 操作成功只说明续接消息已投递。

## 7. 原生 Web 中的交互与接口边界

DSH 原生模式不使用 Harness Studio 的 REST API，而是由插件包内的浏览器半侧和 DSH Host 完成交互：

- `package.json` 的 `dsh.client` 声明把 UI 客户端注入 `@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-chat`、`@deepseek-ai/dsh-client-ui-tool`；插件随包注册 `ui_present`、`ui_update`、`ui_close` 三个 Agent 工具与 `dsh-interactive-ui` 通用 Skill；
- 模型调用 `ui_present` 后，插件 Host 在 profile 下持久化卡片（`$DSH_HOME/profiles/<profile>/interactive-ui/store.sqlite`）并把卡片锚定到当前会话；
- 前端由 DSH 原生 Web UI 渲染卡片视图：`expand`/`collapse` 等本地动作只在浏览器内切换 inline/fullscreen，不创建新回合；
- 用户点击 `agent` 类动作时，DSH Host 弹出确认面板显示动作摘要和获准字段投影；确认后把 `IUI_AGENT_ACTION/1` 文本作为同一会话的后续回合交给同一 Agent；
- Agent 在后续回合读取适用业务 Skill，调用当前 preset 中的 MCP 工具（模型看到 `mcp__<serverName>__<原始工具名>`），再用 `ui_present` 展示回执；卡片确认本身不是 MCP 授权，授权在 MCP 服务端/连接器执行。

用户可见效果：登记请求先生成「阶段 1/3 · 幼儿基本信息」卡（inline + fullscreen），确认前不调用登记写工具，也不提前展示后续阶段；查看请求只生成只读详情卡；通知请求先生成确认卡，确认后才写入本地测试 inbox 并出现回执卡。

## 8. 实测结果（2026-12-25，历史）

官方 `@deepseek-ai/dsh@0.2.2-rc.3` 的隔离 Web profile 曾通过 npm 安装 `@cadence-aria/dsh-iu-plugin@0.1.1`。默认 DeepSeek 路由缺少凭据时，安装成功也不能调用模型。按 §4.1 配好实际网关与凭据后再创建会话。当时使用真实 DeepSeek Flash 和幼儿园 MCP。

以下结论属于**旧单步登记**案例，是历史记录：

- 同一会话读取通用 UI Skill 和三份业务 Skill，5 个回合完成。用户确认后才调用写工具；`student_enroll`、`request_status` 和 `parent_notice_send` 各调用一次。
- 登记卡包含 41 个组件、22 类组件。全屏按 Esc 返回仍可编辑；超限后缩短内容能重新预检。查看不增加记录，通知只写入本地收件箱。
- 模型在通知后额外尝试改写用户字段 `/body`，插件按权限拒绝；随后正常建回执卡，未重复发通知。刷新页面和重启 DSH 后，5 张卡片仍在。

当前三阶段流程已于 2026-12-28 在原生 DSH 复跑：三阶段登记、只读查看与家长通知通过，确认前无写入，动作键与登记编号来自真实 MCP。该次复跑用的是 `0.1.3`，当时记录的「原生 Web 会话里卡片达到 5 张后无法继续对话」是 `0.1.3` 的实测旧问题：每张卡片各开一条事件流，占满了浏览器对同一主机的连接。「五卡」是旧版的复现条件，不是产品上限；`0.1.4` 不引入新的卡数限制，也不自动关闭旧卡。`0.1.4` 的契约是：同一个插件实例内，同一会话的卡片共用一条 `/events` 流，正常取消时最后一个订阅解除后释放，切换会话互不影响。升级到 `0.1.4` 后请刷新页面，在同一页保留至少五张卡片再发送，确认仍可继续对话；核对连接时看的是同会话插件的 events 流数量，不要把宿主自己那条流一起数进去。旧版试验结果与该发现的原文见报告「卡片事件流占满浏览器连接上限」（[`kindergarten-case-test-report.md`](kindergarten-case-test-report.md)）。

## 9. 注意事项与排障

1. **不要修改 DSH 源码**。插件兼容性优先通过 `engines.dsh` 和官方 profile 机制验证；DSH 需要改动时走上游 issue/PR。
2. **版本升级**：可以保持当前锁版或跟随官方版本，但必须重新验证插件与业务案例；不要用放宽 `engines.dsh` 的方式掩盖兼容问题。
3. **`ui_present` JSON 严格解析**：模型偶发生成非法 JSON、字段层级错误或无写权限组件绑定/声明时，DSH 会拒绝且不建卡；让模型按 Skill、工具描述和错误反馈重试。不要在客户端截断/修补 JSON、放宽解析或修改 DSH 源码。
4. **凭据**：token/API key 只能由 0600 凭据文件、credentials provider 或受控环境注入；禁止进入 `cordis.patch.yml`、Prompt、日志、报告和仓库。
5. **MCP 工具名**：模型实际看到的是 `mcp__<serverName>__<原始工具名>`；如果启动后看不到 MCP 工具，检查 preset 的 `dsh-mcp-client` 行是否在正确的目标 preset 内、MCP 是否可达以及 `failOnStartupError` 的启动日志。
6. **DSH 原生与 Studio 的接口差异**：Studio 使用 `/api/v1/conversations/.../ui/surfaces/...` REST API 与 SSE；DSH 原生依赖插件客户端与 DSH Host 内部协议，不要把 Studio 的服务端 API 或 `.dsh/skills-run` 物化机制套到 DSH 原生 profile。
7. **卡片数量与事件流**：「原生 Web 会话里卡片达到 5 张后无法继续对话」是 `0.1.3` 的实测旧问题：原生 Web 中每张卡片各开一条事件流，浏览器对同一主机最多 6 条连接，DSH 自身已占 1 条，于是会话内卡片达到 5 张后新的请求在浏览器内排队，界面表现为一直「发送中」而服务端没有请求。「五卡」是旧版的复现条件，不是产品上限；`0.1.4` 不引入新的卡数限制，也不自动关闭旧卡。`0.1.4` 在同一个插件实例内让同会话的卡片共用一条 `/events` 流，正常取消时最后一个订阅解除后释放，切换会话互不影响。排查时看同会话插件的 events 流数量，不要统计宿主自己那条流，也不要先怀疑 MCP 或模型。
