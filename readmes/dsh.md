# 官方 DSH 原生接入

在官方 DSH（`@deepseek-ai/dsh@0.2.2-rc.3`）的原生 Web profile 里接入本插件：先让一张交互卡片在会话中正常显示出来，再把业务 Skills 和业务 MCP 挂到同一个预设上。

本页面向第一次接入的业务 Agent 开发者。所有命令与配置都能在本页内直接完成，不需要另外打开源码仓库对照。如果你的目标是受管的工作台形态，请改看 [Harness Studio 接入](studio.md)；只想先了解卡片协议本身，请看 [卡片结构](anatomy.md) 与 [动作与交互](actions.md)。

```motion bridge
```

## 版本与前提

| 项目 | 取值 | 说明 |
|---|---|---|
| DSH | `@deepseek-ai/dsh@0.2.2-rc.3` | 必须是这个精确版本，见下文兼容性判定 |
| 插件 | `@cadence-aria/dsh-iu-plugin@0.1.4` | 从 npm registry 安装固定版本 |
| 通用 UI Skill | 随插件包发行 | 安装后由插件在运行时登记，不需要复制到项目里 |
| Node.js | 24（仓库 `engines.node >= 24`） | 凭据模板使用 `process.getBuiltinModule` 读取 token 文件 |

插件在 `package.json` 里声明 `engines.dsh: "0.2.2-rc.3"`，是精确字面量。DSH 版本低于或高于它都可能不满足：

| `engines.dsh` 写法 | 在 rc.3 上的结果 |
|---|---|
| `"0.2.2-rc.3"` | 满足，唯一正确的锁版写法 |
| `"^0.2.2"` | 预发布版本不在范围内，不满足 |
| `"~0.2.2-rc.3"`、`">=0.2.0 <0.3.0"` | 会放行 rc.5，不能用 |
| 没有 `engines.dsh` | 不做任何检查，是旧发行物的状态 |

不满足时安装阶段直接退出，stderr 是 `dsh: installation rejected: Plugin … is incompatible with dsh 0.2.2-rc.3`；即使绕过安装，启动时 stderr 会出现 `skipping profile bundle "@cadence-aria/dsh-iu-plugin"`，整层 bundle 被跳过——没有工具、没有 Skill、没有浏览器半侧。不要用 `dsh plugin … allow-version --accept-risk` 绕过。

## 第一步：只装交互卡片，先让它跑起来

这一阶段的目标是：DSH 启动后，会话里能出现一张卡片。此时不涉及任何业务 Skills 与业务 MCP。

### 安装 DSH 并核对版本

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.3
dsh --version
```

`dsh --version` 必须输出 `0.2.2-rc.3`。如果机器上装的是其它版本（例如 rc.5），先按上面的命令覆盖安装，不要靠调整插件的版本约束来迁就。

### 准备 profile

全新环境与已有环境是两条不同的路径，切勿混用。

**全新环境**：用 `--from-default-profile web` 从官方模板建一个 Web profile。这个参数会**整体替换**同名 profile，包括插件、配置与默认卡片库，所以只执行一次。

```sh
umask 077
export DSH_HOME="$HOME/.local/share/dsh-home"
mkdir -p "$DSH_HOME"
dsh --profile kindergarten-demo --from-default-profile web --dump-config > "$DSH_HOME/initial.yml"
```

`DSH_HOME` 指向 DSH 的私有目录：`profiles/<profile>/` 下放 profile 数据与 `cordis.patch.yml`，`sessions/` 下放会话日志。后续每个终端都要先 `export DSH_HOME` 指回同一个目录，否则会以为配置丢了。

**已有环境**：直接把 `DSH_HOME` 指到原来那个目录，**省略** `--from-default-profile`。先看一眼现状再动手：

```sh
export DSH_HOME="$HOME/.local/share/dsh-home"
dsh --profile kindergarten-demo --dump-config | head -40
dsh --profile kindergarten-demo --dump-config | grep -n "^- id: " | head -20
```

默认 Web 模板带的预设是 `standard`（默认）、`ptc`、`minimal`、`cordis`。记下你要用的那个预设 id，后面业务能力要挂在它身上。

### 安装插件并核对结果

```sh
dsh plugin --profile kindergarten-demo add @cadence-aria/dsh-iu-plugin@0.1.4
```

安装后按四项逐一核对，缺一项都不能算装好：

```sh
# 1. profile 的 node_modules 下确实有插件
node -p "require(process.env.DSH_HOME + '/profiles/kindergarten-demo/node_modules/@cadence-aria/dsh-iu-plugin/package.json').version"

# 2. 生效配置里 interactive-ui 顶层行恰好一个
dsh --profile kindergarten-demo --dump-config | grep -A1 "^- id: interactive-ui"

# 3. 随包通用 UI Skill 的文件摘要
sha256sum "$DSH_HOME/profiles/kindergarten-demo/node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md"

# 4. 去掉 frontmatter 后的正文摘要（宿主登记的 content 与这份正文同规则）
node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,"").trim();console.log(require("crypto").createHash("sha256").update(s).digest("hex"), s.length)' \
  "$DSH_HOME/profiles/kindergarten-demo/node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md"
```

第 1 项应输出 `0.1.4`；第 3 项应为 `158cd35d859199caed8c24ac2afaa0e17a376e41b0df8cc2f89c1c07e21c8f2e`；第 4 项应为 `186ae4f6d46530430d25c1da995daa07579912d6a31eeb96aec5af8dd1219b36 3374`。第 2 项的 `interactive-ui` 行必须位于 `# == @cadence-aria/dsh-iu-plugin` 这一层，不在层内说明插件的 bundle 补丁没有生效。（这两个摘要对应 npm `0.1.4`；按仓库 `main` 自建插件时摘要不同。）

同时看启动 stderr：出现 `skipping profile bundle` 或 `incompatible with dsh` 就是没装成功，不要只看安装日志。

### 配置模型与凭据

插件只负责显示卡片和接续对话，模型由宿主调用。默认路由缺少凭据时，安装成功也调用不了模型，必须显式配置 provider 和默认模型。

编辑 `$DSH_HOME/profiles/kindergarten-demo/cordis.patch.yml`，加入下面两段：

```yaml
- id: llm-pi-ai
  config:
    providers:
      deepseek-flash-gateway:
        apiKeyEnv: DEEPSEEK_FLASH_API_KEY
        displayName: DeepSeek Flash Gateway
        api: openai-completions
        baseURL: https://gateway.example.com/v1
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

`baseURL` 换成实际网关地址，`apiKeyEnv` 换成实际使用的变量名。

模型密钥通过 DSH 的凭据服务提供，二选一：

- 环境变量：启动前 `export DEEPSEEK_FLASH_API_KEY=...`，`apiKeyEnv` 指向这个变量名；
- 凭据文件：在 `$DSH_HOME/.credentials.yaml` 的 `refs` 中登记同名引用，文件权限必须为 `0600`。

密钥值不要写进 `cordis.patch.yml`、命令行历史、Prompt、日志或任何提交物。

### 启动并确认卡片能出来

```sh
dsh --profile kindergarten-demo --host 127.0.0.1 --port 5273 --no-open
```

`5273` 是页面端口，浏览器打开终端打印的带令牌地址即可，不要把这个地址复制到聊天、截图或报告里。

启动日志里会出现一行 JSON 作为插件已激活的证据：

```text
{"plugin":"interactive-ui","event":"native_started","tools":3,"store":"<DSH_HOME>/profiles/kindergarten-demo/interactive-ui/store.sqlite"}
```

看到 `tools: 3` 表示 `ui_present`、`ui_update`、`ui_close` 三个工具已登记。通用 UI Skill 的登记是异步的，可能晚于这一行：刚看到 `native_started` 时 Skill 目录里还没有 `dsh-interactive-ui` 是正常的，稍等重试即可。如果 stderr 出现 `[interactive-ui] 宿主没有 Skill 服务，通用 UI Skill 未登记；三个 UI 工具不受影响`，说明这个宿主组合没有 Skill 服务，后面业务 Skills 也读不到，需要按下文补齐预设里的 `skill-filesystem` 与 `tool-skill`。

此时还没有业务 Skill 和业务 MCP，会话里卡片只能表达通用展示能力。下一阶段把它们接上。

## 第二步：叠加业务层

三类资产在原生 DSH 里的挂载位置不同，这是接入时最容易搞混的地方：

| 资产 | 挂在哪里 | 可见范围 |
|---|---|---|
| UI 插件（三个 UI 工具 + 通用 UI Skill） | profile 顶层 bundle 行 `interactive-ui`（随包补丁自动声明） | 本 profile 全部预设的 Agent |
| 业务 Skills | 目标项目根的 `.dsh/skills/<name>/SKILL.md` | 在该目录工作的每个预设的 Agent |
| 业务 MCP 工具 | **目标预设**的 `config.plugins` | 仅该预设的 Agent |

“同一个预设”是关键：业务 MCP 行放在 profile 顶层会被所有预设继承，业务工具就泄漏给了不该有它的预设；放在预设里则只有这一个 Agent 同时看得到 UI 工具、业务 Skill 和业务 MCP。

### 业务 Skills 放在工作目录

一项业务一个目录，目录名不参与识别，以 frontmatter 的 `name` 为准：

```text
<项目根>/.dsh/skills/kindergarten-staged-enrollment/SKILL.md
<项目根>/.dsh/skills/kindergarten-enrollment-view/SKILL.md
<项目根>/.dsh/skills/kindergarten-parent-notice/SKILL.md
```

frontmatter 要求 `name` 匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`、`description` 为非空字符串。不合法的文件只记一条 `skill file <path> ignored: …` 的 warning 然后**静默跳过**，不会出现在目录里，模型因此永远读不到它。

项目根要被识别为项目根，在项目目录执行 `git init` 即可。通用 UI Skill 由插件运行时登记，不要在项目里再放一份同名的 `dsh-interactive-ui`——同名项会被更近的 scope 覆盖，目标 scope 里它的 `source` 会从 `runtime` 变成 `project-dsh`。

### 业务 MCP 挂到目标预设

rc.3 **不允许**对预设行做 `insert`，会直接拒绝：

```text
patch insert: entry "preset-standard" is not a group
```

可行做法是按 id **整体重述**目标预设行的 `config`：保留原有全部配置和插件行（尤其是 `skill-filesystem` 与 `tool-skill`，它们决定模型能不能看到 Skill 目录并真正读取 Skill），再把 MCP 行追加到 `plugins` 列表末尾。

第一步，从当前 profile 里提取出完整的预设段落：

```sh
dsh --profile kindergarten-demo --dump-config |
  awk '/^- id: preset-standard$/ {found=1} found && /^(- id: |# ==)/ && !/^- id: preset-standard$/ {found=0} found' > "$DSH_HOME/preset-standard.yml"
test -s "$DSH_HOME/preset-standard.yml"
```

第二步，把提取出的整段搬进 `cordis.patch.yml`，在 `plugins` 末尾追加下面这行：

```yaml
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
    plugins:
      # ……原有各行原样保留，含 skill-filesystem 与 tool-skill……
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

不要用上面这段覆盖整份预设配置，也不要把它单独追加成另一个顶层条目——预设行是按 id 覆盖的，缺了原有行就把 `skill-filesystem`、`tool-skill` 弄丢了。

第三步，核对组合结果，只看 id 不要输出凭据：

```sh
dsh --profile kindergarten-demo --dump-config | grep -n "id: mcp-kindergarten"
```

### 凭据引用

MCP 的 bearer 令牌来自 `$HOME/.local/share/diu-kindergarten/token`，这是业务 MCP 服务自己读取的那一份，权限为 `0600`，不要提交到 Git。启动 DSH 前把路径告诉运行时：

```sh
export KGMCP_TOKEN_FILE="$HOME/.local/share/diu-kindergarten/token"
test -s "$KGMCP_TOKEN_FILE"
```

补丁里 `Authorization` 用的 `!!js` 模板在加载时求值，从这个文件读出令牌拼成 `Bearer <token>`；`expandTemplates: false` 只保证宿主不再展开 `${credential:...}`，令牌此时已经是配置值本身——`--dump-config` 会打印它，核对时只 `grep` `id`，不要整份 dump 配置。

另一种写法是 `${credential:MCP_BIZ_TOKEN}` 配合 `expandTemplates: true`，由宿主凭据服务在运行时解析。但它要求目标预设的作用域里可见凭据服务，缺少时会报 `MCP credential templates require a credentials provider`，连接直接失败。本仓库的实测组合用的是上面那种从 0600 文件读取的写法。

业务 MCP 服务本身的启动与健康检查见 [业务 MCP](mcp.md)，那里使用的 token 路径与本节一致。

## 配置速查

### `llm-pi-ai` 与 `agent-default-model`

| 字段 | 类型 / 取值 | 默认 | 含义 |
|---|---|---|---|
| `providers.<名称>.apiKeyEnv` | 字符串 | 无 | 读取密钥的环境变量名；凭据服务方案下改用引用名 |
| `providers.<名称>.api` | `openai-completions` | 无 | 网关协议 |
| `providers.<名称>.baseURL` | URL | 无 | 网关根地址，末尾带 `/v1` |
| `providers.<名称>.models[].id` | 字符串 | 无 | 模型标识，与默认模型里的 `model` 对应 |
| `providers.<名称>.models[].contextWindow` | 整数 | 无 | 上下文长度 |
| `providers.<名称>.models[].maxTokens` | 整数 | 无 | 单次最大输出 |
| `providers.<名称>.models[].reasoningEfforts` | 布尔 | 无 | 是否暴露推理强度档位 |
| `agent-default-model.provider` | 字符串 | 无 | 选中的 provider 名 |
| `agent-default-model.model` | 字符串 | 无 | 选中的模型 id |

### 预设行

| 字段 | 说明 |
|---|---|
| `id` | 预设标识，例如 `preset-standard`；整份 `config` 按这个 id 覆盖 |
| `config.id` | 预设自身的名字，例如 `standard` |
| `config.plugins` | 插件行列表；原有行必须保留，新行追加到末尾 |

### `@deepseek-ai/dsh-mcp-client` 行

| 字段 | 类型 / 取值 | 默认 | 含义 |
|---|---|---|---|
| `transport` | `streamable-http` 或 `stdio` | 无 | 与服务端一致的传输方式 |
| `serverName` | `[A-Za-z0-9_-]{1,32}` | 无 | 服务别名，同作用域唯一；模型看到的工具名是 `mcp__<serverName>__<原始工具名>` |
| `url` / `command` + `args` | URL 或命令 | 无 | 远程地址，或本地进程的启动方式 |
| `headers` | 对象 | 无 | 请求头；令牌用模板表达式注入 |
| `expandTemplates` | 布尔 | 无 | 是否由宿主展开 `${credential:...}` 模板 |
| `toolCallTimeoutMs` | 整数 | 无 | 单次工具调用超时 |
| `closeTimeoutMs` | 整数 | 无 | 关闭连接超时 |
| `failOnStartupError` | 布尔 | 无 | 启动时连不上是否直接失败 |

## 启动与现场核对

```sh
export KGMCP_TOKEN_FILE="$HOME/.local/share/diu-kindergarten/token"
test -s "$KGMCP_TOKEN_FILE" && dsh --profile kindergarten-demo --host 127.0.0.1 --port 5273 --no-open
```

在浏览器里选择项目工作目录作为 workspace（工作目录就是放 `.dsh/skills` 的那个项目根），会话的工具清单应当同时包含：

```text
ui_present
ui_update
ui_close
skill
mcp__kindergarten__submit_stage
mcp__kindergarten__request_status
mcp__kindergarten__parent_notice_send
```

`skill` 工具在，模型才看得到 Skill 目录；三个 `mcp__kindergarten__*` 在，业务工具才真的挂上了。清单里少了哪一类，就回到对应章节查挂载位置。

## 实际输入与输出

以幼儿园三功能为例，全部使用合成数据。同一会话里按下面的顺序操作，每一步之后观察卡片与工具调用：

| 顺序 | 你的操作 | 实际发生的事 | 你看到的结果 |
|---|---|---|---|
| 1 | 你好，我想登记一名新生入园小朋友的信息 | 模型读通用 UI Skill 与三阶段登记业务 Skill，调用 `ui_present` | 一张阶段 1 卡，可内联显示也可全屏核对；此时还没有任何写入，也没有后续阶段的卡 |
| 2 | 在阶段 1 卡里填好四个字段，点提交并确认 | 宿主弹出确认面板显示动作摘要与获准字段；确认后以 `IUI_AGENT_ACTION/1` 续接同一 Agent，Agent 调用 `mcp__kindergarten__submit_stage` | 阶段 2 卡，字段来自 MCP 返回的下一阶段 |
| 3 | 依次确认阶段 2、阶段 3 | 每次确认各调用一次 `submit_stage`，阶段 2、3 带上同一个 `flow_id` | 阶段 3 卡，随后是回执卡，编号来自 MCP 的真实返回 |
| 4 | 请查看刚才的入园登记信息 | Agent 读查看业务 Skill，用**阶段 3 的** `request_id` 调用 `mcp__kindergarten__request_status` | 一张只读详情卡，不新增任何记录 |
| 5 | 给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。 | Agent 只建卡，不调用发送工具 | 通知确认卡，正文与收件人来自登记结果 |
| 6 | 在通知确认卡上点确认 | 续接后 Agent 调用 `mcp__kindergarten__parent_notice_send`，用独立请求键 | 通知回执卡 |

几个容易误判的点：

- 卡片确认只表示“继续这一回合”，不是对业务操作的授权。授权发生在 MCP 服务端。
- UI 操作成功只说明续接消息已投递；业务是否真的写入，要看 MCP 返回值和服务端持久状态。
- 登记分三次提交，每次只提交本阶段字段；跳过阶段或重复提交同一阶段都会被服务端拒绝。
- 每张阶段卡的请求键固定为该卡第一次提交动作的 `operationId`；结果未知时只按原键查询，不重发、不换键。
- 查看是只读查询，用阶段 3 的 `request_id`，不会重新登记；不要拿阶段 1、阶段 2 的键、登记编号或通知请求键代替。
- 通知确认之前不会调用发送工具；确认之后也不会重复调用。

会话日志在 `<DSH_HOME>/sessions/<cwd>/<sessionId>/session.v4.jsonl.zstd`（zstd 分帧）。落盘晚于续接调用返回，核对日志要等本轮空闲之后再读。卡片本身持久化在 `<DSH_HOME>/profiles/<profile>/interactive-ui/store.sqlite`，刷新页面或重启 DSH 后同一会话的卡片仍在。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 安装退出，stderr 有 `is incompatible with dsh` | 插件声明 `engines.dsh: "0.2.2-rc.3"`，当前 DSH 不是这个版本 | 装 `@deepseek-ai/dsh@0.2.2-rc.3`；不要放宽版本约束 |
| 启动 stderr 有 `skipping profile bundle` | 兼容性检查没过，整层 bundle 被跳过 | 同上；此时没有任何工具与 Skill |
| 已有 profile 的配置被清空 | 对已存在的 profile 用了 `--from-default-profile` | 该参数会整体替换 profile；复用环境时只 `export DSH_HOME` 并省略它 |
| `patch insert: entry "preset-standard" is not a group` | 对预设行做了 `insert` | 按 id 整体重述预设的 `config` |
| 工具清单里有 UI 工具但没有 `skill` | 预设缺 `skill-filesystem` / `tool-skill`，或顶层 `skill` 注册表被禁用 | 重述预设时把这两行原样带回；两者都缺时预设会变成 `broken`，新建会话直接报错 |
| 工具清单里没有 `mcp__kindergarten__*` | MCP 行没放在目标预设里，或服务不可达 | 确认行在目标预设的 `config.plugins` 内；看 `failOnStartupError` 的启动日志 |
| `MCP credential templates require a credentials provider` | 用了 `${credential:...}` + `expandTemplates: true` 但作用域内没有凭据服务 | 改用 `expandTemplates: false` 并从 0600 文件读取令牌 |
| 改了 `127.0.0.1:18080` 后连不上 | DSH 与 MCP 不在同一主机/容器，`127.0.0.1` 指向的是 DSH 自己 | 改成共享网络上的服务地址，令牌路径指向容器内实际路径 |
| 看到 `native_started` 但 Skill 目录是空的 | Skill 登记是异步的，晚了就绪信号 | 稍候重试；确认不是项目里同名 Skill 遮蔽（`source` 变成 `project-dsh`） |
| 业务 Skill 始终不出现 | frontmatter 不合法被静默跳过；或项目根未被识别 | 检查 `name` / `description`；在项目目录 `git init` |
| 卡片创建被拒、stderr 提示字段层级或写权限错误 | 模型生成了非法 JSON，或在不可绑定组件上声明写权限 | 让模型按错误反馈重试；不要在客户端截断修补 JSON、放宽解析 |
| 会话里卡片到 5 张后一直「发送中」，服务端没有对应请求 | `0.1.3` 的实测旧问题：每张卡片各开一条事件流，浏览器对同一主机最多 6 条连接，DSH 自身已占 1 条 | 五卡是旧版的复现条件，不是产品上限；`0.1.4` 不引入新的卡数限制，也不自动关闭旧卡。同会话卡片共用一条 `/events` 流，正常取消时最后一个订阅解除后释放，切换会话互不影响。刷新页面后保持至少五张卡片再发送，确认仍可继续对话。看同会话插件的 events 流数量，不要统计宿主自己那条流 |
| 端口 5273 被占用 | 本机已有一个宿主在跑 | 先停掉旧进程；同一台机器不要同时起 Studio 与原生 DSH |
| 模型调用失败但安装正常 | 默认路由缺少凭据 | 按上文配置 provider 与密钥后重开会话 |

## 注意事项

1. 不要修改 DSH 源码、子包或编译产物。需要改 DSH 本身时走上游 issue/PR；插件兼容性用 `engines.dsh` 与官方 profile 机制验证。
2. 可以保持当前锁版，也可以跟随官方升级，但升级后必须重新验证插件与业务案例，并重新核对 `engines.dsh`。
3. 令牌、密钥只能由 0600 凭据文件、凭据服务或受控环境注入，禁止进入 `cordis.patch.yml`、Prompt、日志、报告和仓库。
4. 模型看到的是 `mcp__<serverName>__<原始工具名>`。不要把卡片动作的 `actionId` 当成工具名，也不要从卡片动作直接跳到连接器。
5. 续接没有消息级幂等：同一消息重复投递会产生第二个完整回合并再次调用业务 MCP。业务写必须由 MCP 服务端按 `request_id` 幂等。
6. 原生 DSH 与 Studio 的接口形态不同：Studio 走 REST API 与 SSE，原生依赖插件客户端与 DSH Host 的内部协议，不要把 Studio 的服务端 API 或 `.dsh/skills-run` 物化机制套到原生 profile 上。
7. 原生 Web 会话里卡片达到 5 张后无法继续对话，是 `0.1.3` 的实测旧问题；「五卡」是旧版的复现条件，不是产品上限，`0.1.4` 不引入新的卡数限制，也不自动关闭旧卡。`0.1.4` 中同一个插件实例内、同会话的卡片共用一条 `/events` 流，正常取消时最后一个订阅解除后释放，切换会话互不影响。排查时看同会话插件的 events 流数量，不要统计宿主自己那条流；也不要先怀疑 MCP 或模型。

## 相关页面

- [快速开始](quickstart.md)：三种形态的入口与最短路径
- [卡片结构](anatomy.md)：组件树、数据路径与写权限
- [动作与交互](actions.md)：agent / local 动作与续接机制
- [Skills 接入](skills.md)：通用 UI Skill 与业务 Skill 的编写规范
- [业务 MCP](mcp.md)：MCP 服务的启动、鉴权与健康检查
- [幼儿园案例](kindergarten.md)：三份业务 Skill 与验收步骤
- [Harness Studio 接入](studio.md)：受管工作台形态的装配方式
- [排错索引](troubleshooting.md)：跨形态的常见问题

源码参考：[官方 DSH 原生手册](https://github.com/michaelChe956/dsh-interactive-ui/blob/main/docs/dsh-guide.md)、[仓库 README 第 2 节](https://github.com/michaelChe956/dsh-interactive-ui/blob/main/README.md)、[随包通用 UI Skill](https://github.com/michaelChe956/dsh-interactive-ui/blob/main/packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md)。
