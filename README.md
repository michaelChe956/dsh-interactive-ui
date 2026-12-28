# DSH Interactive UI：业务 Agent 双宿主装配指南

本仓库提供通用交互卡片插件（`ui_present` / `ui_update` / `ui_close`）与随包发行的通用 UI Skill `dsh-interactive-ui`。本指南说明怎样把**通用 UI Skill、业务 Skills、业务 MCP 工具**装到**同一个 Agent**，以及怎样证明模型在本轮确实读取、调用了它们。

第一次使用？先选下面对应宿主的手册。插件负责显示卡片和接续对话，业务逻辑由你提供的 Skills 与 MCP 实现。示例文件仅在[源码仓库](examples/kindergarten/README.md)中，不随 npm 包安装。
- [在线使用手册（GitBook）](https://michaelche956.github.io/dsh-interactive-ui/)：组件用法与交互示例、官方 DSH / Harness Studio 接入、幼儿园单预设案例与排错。手册源文件在 [`readmes/`](readmes/README.md)。
- [高级功能：分阶段动态表单](readmes/advanced.md)：用业务 MCP 驱动分阶段表单，包含 Form 初值类型的建卡前严格校验、JSON/Skill/Prompt 分工、MCP 调后端 API 与验收清单。
- [幼儿园单预设三阶段案例](examples/kindergarten/README.md)：可部署的业务案例，一个预设 `kindergarten_collector` 走完**三阶段登记 → 只读查看 → 家长通知**；另有 [Node 教学示例](examples/kindergarten-staged/README.md) 演示同一机制，两者字段契约不同、不要混用。
- [贡献指南](CONTRIBUTING.md)：新增或修改组件必须同步编写使用文档、示例和目录登记，与组件实现同一个 PR 交付。

**版本说明**：以下命令使用 npm `0.1.4` 与 DSH `0.2.2-rc.3`。本版变更：原生 DSH Web 同一会话的卡片共享一条事件流；不再为每张卡单独占用连接，最后一张正常退订时释放。自 `0.1.2` 起，Studio 与原生两条建卡入口支持 Form 初值类型建卡前校验：初值类型与 `schema.properties` 的显式 `type` 不符时返回 `INVALID_FIELD` 与实际字段路径，不做自动类型转换；随包通用 UI Skill 同步补充该约束。`0.1.1` 的会话恢复投递核对与超限后重新预检修复保持不变。Studio 的提交按钮使用独立的 Web 渲染包，升级时核对前后端兼容性，无须对齐版本号；从 0.1.3 升到 0.1.4 不需要更新前端供应包。

- [Harness Studio 标准使用手册](docs/harness-studio-guide.md)：通过 npm 安装 `@cadence-aria/dsh-iu-plugin`，装配幼儿园单预设案例，包含前端交互、后端 API、MCP 对接与 Skills 编排说明。
- [官方 DSH 原生使用手册](docs/dsh-guide.md)：在 DSH `0.2.2-rc.3` Web profile 中安装 npm 插件并运行同一幼儿园案例。
- [幼儿园案例双宿主测试报告](docs/kindergarten-case-test-report.md)：2026-12-25 使用 npm 发布包在 Harness Studio 与官方 DSH 原生 Web 的实测结果与证据摘要（**旧单步登记**结论，属历史记录）。

| 标记 | 含义 |
|---|---|
| **[实测]** | 已在指定版本上实际运行；环境和覆盖边界见 §7 |
| **[源码]** | 键名、字段与校验规则取自对应源码，未做运行验证 |
| **[契约]** | 接入方须遵守的行为约定，不代表所有业务都会自动满足 |

## 0. 三条前提

1. **安装、注册、导入、勾选都不等于模型已经读取。** 证据分三段，缺一段不算装配完成：
   ① 资产已配置；② 在**目标 Agent 的 scope** 里能看到实际的 Skill 名与工具名；③ 本轮轨迹里有对该 Skill 的实际读取和对工具的实际调用。
2. **两个宿主不是一回事。** DSH 原生是 Web profile（插件 bundle 层 + 预设）。Harness Studio 是受管 ACP 进程池 + 每轮物化 + relay，**不安装 Web profile**，工作台也不加载原生 Web client。
3. **没有服务端语义路由。** 两个宿主都只负责把资产放进 Agent 的 scope；读哪份 Skill、调哪个工具，由模型在当轮可见的目录与工具清单里选择。预设指引、系统提示和"推荐"只是指引。

## 1. 三类资产如何汇入同一个 Agent

| 资产 | DSH 原生挂载点 | Harness Studio 挂载点 | 可见范围 |
|---|---|---|---|
| UI 插件（三个 UI 工具） | profile 顶层 bundle 行 `interactive-ui`（随包 `cordis.patch.yml`） | 受管运行时里的固定 `studio-entry`，由 `runtime.dsh.iui.*` 放行 | 原生：本 profile 全部预设的 Agent；Studio：租户/预设白名单命中且 run 获准的回合 |
| 通用 UI Skill | 插件启动时 `ctx.get('skills').register()`（全局层，`source: 'runtime'`） | Skills 目录导入单文件 `SKILL.md`，由预设 `required_skills` 引用 | 原生：按层被全部预设继承；Studio：引用它的预设 |
| 业务 Skills | 目标 Agent 工作目录的项目根 `.dsh/skills/<name>/SKILL.md`，由预设内的 `skill-filesystem` 发现 | 逐个导入 Skills 目录，由**同一个**预设的 `required_skills` 引用 | 原生：在该目录工作的每个预设的 Agent；Studio：引用它的预设 |
| 业务 MCP 工具 | `@deepseek-ai/dsh-mcp-client` 行放在**目标预设**的 `config.plugins` | MCP 连接器，由**同一个**预设的 `default_mcp_ids` 引用，每轮经 relay 装配 | 原生：仅该预设的 Agent；Studio：引用它的预设 |

主链固定为 `DispatchIntent → 同一 Agent → 业务 Skill → MCP`。UIProvider 直达只保留既有固定绑定，不作主链兜底（见 §5）。

非核心端到端案例见 [`examples/kindergarten/`](examples/kindergarten/README.md)：它是一个单预设幼儿园案例，包含三阶段登记、登记信息查看、家长通知三份业务 Skills 和一个本地合成测试 MCP，用于演示上述装配方式，不属于核心包。

## 2. DSH 原生（`0.2.2-rc.3`）

原生有三层配置，不要混称为"profile 插件已启用"：profile 顶层的 `interactive-ui` 行提供 Web 宿主、三个 UI 工具与通用 UI Skill；业务 Skill 由目标 Agent 的 Skill scope 提供；业务 MCP 行放在目标预设。**UI 插件装在 profile 层，不等于业务 Skill 与 MCP 已挂到目标 Agent。**

### 2.1 新建 Web profile

```sh
# 只在首次创建时运行；后续命令在同一个终端使用该目录
umask 077
DSH_HOME=$(mktemp -d)
export DSH_HOME
dsh --version
dsh --profile kindergarten-demo --from-default-profile web --dump-config > "$DSH_HOME/initial.yml"
```

- **不要对已有配置的 profile 使用 `--from-default-profile`。** rc.3 对该参数的说明是 "replace a custom profile with a fresh copy of a shipped profile template"，执行即用模板覆盖整个 profile。profile 已存在时省略它。
- 只跑 `dsh plugin` 创建的是以 base 为底的组合，不等于已经有 Web 应用；先按上面建 Web profile 再安装。
- 默认 Web 模板的预设为 `standard`（默认）、`ptc`、`minimal`、`cordis`。记下目标预设的 id，后面要用。**[实测]**

### 2.2 安装 UI 插件

在刚创建的 profile 内从 registry 安装，不需要克隆插件源码。

```sh
dsh plugin --profile kindergarten-demo add @cadence-aria/dsh-iu-plugin@0.1.4
dsh --profile kindergarten-demo --dump-config | grep -A1 "^- id: interactive-ui"
```

本地开发可以另用 `pnpm run pack:plugin`，它生成的是原生 Web 专用精简包，不包含 Studio 入口。不要把该包当作正式 npm 发行物；本地构建步骤见[原生手册](docs/dsh-guide.md)。

安装后的判据 **[实测]**：

- 安装成功，且 profile 的 `node_modules` 下有 `@cadence-aria/dsh-iu-plugin`。不要只根据安装日志判断插件是否加载。
- stderr 没有 `skipping profile bundle` / `incompatible with dsh`；`--dump-config` 里 `interactive-ui` 顶层行恰好 1 个，且位于 `# == @cadence-aria/dsh-iu-plugin` 层。
- 已安装目录 `$DSH_HOME/profiles/kindergarten-demo/node_modules/@cadence-aria/dsh-iu-plugin/` 下有 `skills/dsh-interactive-ui/SKILL.md`，其 SHA-256 为 `158cd35d859199caed8c24ac2afaa0e17a376e41b0df8cc2f89c1c07e21c8f2e`。

`engines.dsh` 必须是精确字面量 `"0.2.2-rc.3"`（包内已如此声明）。rc.3 的兼容性判定 **[实测]**：

| 写法 | 结果 |
|---|---|
| `"0.2.2-rc.3"` | rc.3 满足，rc.5 与 `0.2.2` 不满足：唯一正确的锁版写法 |
| `"^0.2.2"` | 预发布运行时不在范围内，rc.3 **不满足** |
| `"~0.2.2-rc.3"`、`">=0.2.0 <0.3.0"` | 会放行 rc.5，不能用 |
| 无 `engines.dsh`、无 peer | 不做任何检查（旧发行物的状态） |

不满足时：安装阶段 `exit=1`，stderr 为 `dsh: installation rejected: Plugin … is incompatible with dsh 0.2.2-rc.3: requirements {"engines.dsh":"…"}`；启动阶段 stderr 为 `skipping profile bundle "@cadence-aria/dsh-iu-plugin"`，**整个 bundle 层被跳过**（没有工具、没有 Skill、没有客户端），其余照常启动。不要用 `dsh plugin … allow-version --accept-risk` 例外。

### 2.3 确认通用 UI Skill 已进入目标 Agent

插件自己完成登记，不需要额外配置 **[实测]**：

- 插件的静态依赖只有 `tools`（`export const inject = ['tools']`）；Skill 服务用 `ctx.get('skills')` 可选读取。
- 启动时以 `dist/index.js` 为基准读取包内 `skills/dsh-interactive-ui/SKILL.md`，登记项为 `{ name, description, content, source: 'runtime', path }`，卸载时撤销。登记发生在全局层，被全部预设的 Agent 继承。
- 宿主没有 Skill 服务时，插件与三个 UI 工具照常工作，只在 stderr 留一行：`[interactive-ui] 宿主没有 Skill 服务，通用 UI Skill 未登记；三个 UI 工具不受影响`。
- **登记是异步的，晚于就绪信号。** 插件先登记三个 UI 工具、打印 `native_started`、启动恢复，然后才独立挂载 Skill，不阻塞前两者。看到 `native_started` 时 `skills.get('dsh-interactive-ui')` 可能仍返回 `undefined`；观察插件要等待或重试，直到 `get` 返回（或 `list` 里出现该名）再核对。插件在挂载途中被释放时，读取一完成登记就会被撤销。

启动与定位：

```sh
# 在启动前核对已安装文件；业务配置完成后按原生手册 §5 启动
F="$DSH_HOME/profiles/kindergarten-demo/node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md"
sha256sum "$F"                      # 158cd35d…（原始字节，6298 字节）
# 正文 = 去掉 frontmatter 后 trim()，与宿主登记的 content 同规则
node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,"").trim();console.log(require("crypto").createHash("sha256").update(s).digest("hex"), s.length)' "$F"
# 186ae4f6d46530430d25c1da995daa07579912d6a31eeb96aec5af8dd1219b36 3374
```

一般接入只需按 §2.6 查看实际轨迹。开发宿主扩展时，可选用只读观察插件核对目标 Agent 的 scope：等待 `skills.get` 返回非 `undefined` 后再比较正文。

| 检查 | 期望 |
|---|---|
| `skills.get('dsh-interactive-ui', { scope: agent })` | `source === 'runtime'`、`provider === 'runtime'`，`path` 指向已安装包内文件 |
| 返回的 `content` 的 SHA-256 | `186ae4f6…`，与上面算出的正文哈希相同 |
| 工具清单 | 含 `ui_present`、`ui_update`、`ui_close` 与 `skill` |

`source` 若是 `project-dsh`，说明被项目根同名 Skill 遮蔽（见 §2.7）。

### 2.4 放置业务 Skills

```text
<项目根>/.dsh/skills/<business-skill>/SKILL.md      # 一项业务一个目录
```

```markdown
---
name: <kebab-case-name>
description: <一句话说明意图与适用场景>
---
# <业务流程>

- 意图与反例、需要追问的信息
- 卡片字段路径、允许回传的最小字段集合（对应 `ui_present` 动作的 `read`）、按钮 `actionId`
- 确认的含义；目标 MCP 服务器与原始工具的用途、入参、返回值解释
- 失败 / 结果未知时的处理；何时用 `ui_update` 更新卡片
```

规则 **[实测]**：

- 文件系统 provider 以 frontmatter 的 `name` 为准，目录名不参与。`name` 必须匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`，`description` 必须是非空字符串；不合法的文件只记一条 warning（`skill file <path> ignored: …`）后**静默跳过**，不会出现在目录里。
- 项目根要能被识别为项目根（示例使用 `git init`）。其他可用根与同层优先级（源码阅读，未逐项实测）：`.dsh/skills` 100 < `.agents/skills` 200 < 运行时登记 250 < `customSkillDirs` 300 < `<DSH_HOME>/skills` 400 < `~/.agents/skills` 500 < 随发行 600。读取时先合并全局层与 scope 链，**更近 scope 的同名项直接覆盖**。
- 项目根里的 Skill 对**每个**在该目录工作的预设 Agent 都可见（目标预设之外的预设同样看得到）。项目根不是权限边界；私有业务用专用项目根，或改用 Studio。不要靠同名覆盖做隔离。

### 2.5 把业务 MCP 挂到目标预设

业务 MCP 行必须放在**目标预设**的 `config.plugins` 里，工具才只对该预设的 Agent 可见。

**不要对预设行用 `insert`。** rc.3 会拒绝：`patch insert: entry "preset-standard" is not a group`。**[实测]**

可行做法有两种：按 id **整体重述目标预设行的 `config`**（保留原有全部行，再追加 MCP 行；Web 编辑器保存预设编辑时就是这样写的），或另声明一个独立的业务预设（同样要带上 `skill-filesystem`、`tool-skill` 等必要行；此变体未实测）。

第一步：从新建的 Web profile 中提取完整预设，保留原来的 Skill 和工具加载行。以下以 `preset-standard` 为例。

```sh
dsh --profile kindergarten-demo --dump-config |
  awk '/^- id: preset-standard$/ {found=1} found && /^(- id: |# ==)/ && !/^- id: preset-standard$/ {found=0} found' > "$DSH_HOME/preset-standard.yml"
test -s "$DSH_HOME/preset-standard.yml"
```

第二步：编辑 `$DSH_HOME/profiles/kindergarten-demo/cordis.patch.yml`，按 id 重述该预设。保留原有 `config` 和 `plugins`，把下面选定的一行 MCP 插件及其配置附加到 `plugins` 的末尾。不要直接用片段覆盖整份配置。

本机受信服务器（stdio，实测）：

```yaml
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
    plugins:
      # …原有各行原样保留（含 skill-filesystem 与 tool-skill）…
      - id: mcp-<biz>
        name: '@deepseek-ai/dsh-mcp-client'
        config:
          transport: stdio
          serverName: <biz>
          command: node
          args: ['/绝对路径/server.mjs']
          env: {}
          toolCallTimeoutMs: 20000
          closeTimeoutMs: 5000
          expandTemplates: false
          failOnStartupError: true
```

远程服务器（`streamable-http`，需要该预设能访问凭据服务）。**幼儿园案例**的实测预设不具备此服务，使用[原生手册 §4.2](docs/dsh-guide.md) 的只读凭据文件配置。

```yaml
      - id: mcp-<biz>
        name: '@deepseek-ai/dsh-mcp-client'
        config:
          transport: streamable-http
          serverName: <biz>
          url: https://<host>/mcp
          headers:
            Authorization: Bearer ${credential:MCP_BIZ_TOKEN}
          expandTemplates: true
          toolCallTimeoutMs: 20000
          closeTimeoutMs: 5000
          failOnStartupError: true
```

- `serverName` 须匹配 `/^[A-Za-z0-9_-]{1,32}$/`，在同一作用域内唯一。模型看到的工具名是 `mcp__<serverName>__<原始工具名>`。其中干净原始名下的 `mcp__<serverName>__<原始工具名>` 为 **[实测]**；`serverName` 正则，以及"原始名含 `[A-Za-z0-9_-]` 以外的字符或超过 64 字符时归一化并追加 12 位十六进制摘要"的规则来自 rc.3 `dsh-mcp-client` 源码，为 **[源码]**、未实测。
- 凭据不写进 Skill，也不以明文写进补丁：仅当当前预设有凭据服务时用 `${credential:引用名}` 代替（引用名匹配 `[A-Za-z_][A-Za-z0-9_]*`），并开启 `expandTemplates: true`，由宿主的凭据服务在运行时解析；缺少凭据服务或引用未配置时连接失败。
- **不要把业务 MCP 行放到 profile 顶层，也不要放进 UI 插件自己的 `cordis.patch.yml`。** 顶层登记会被本 profile 全部预设的 Agent 继承，业务工具就泄漏给了不该有它的预设，也不再是"同一个 Agent"的作用域。
- 预设内若有专属服务行，按架构文档为该服务设置 `isolate` realm；供消费的 `tools`、`skills` 注册表不要隔离。

第三步，核对组合结果：

```sh
# 把 mcp-kindergarten 替换为实际 MCP 配置的 id。不输出凭据。
dsh --profile kindergarten-demo --dump-config | grep -n "id: mcp-kindergarten"
```

### 2.6 核验：同一个 Agent 看到全部三类资产

按[原生手册](docs/dsh-guide.md)启动，从项目工作目录创建会话。先要求登记，检查卡片并明确确认，再查看只读结果。每一步都要区分模型已看到的工具、实际调用的工具和真正的业务回执。

| 检查 | 期望 |
|---|---|
| Agent 的预设 **[实测]** | `composedPreset` 为目标预设；点击确认后的续接仍在同一 Agent、同一根会话 |
| 目标 Agent 的工具清单 **[实测]** | `ui_present`、`ui_update`、`ui_close`、`skill` 与 `mcp__<biz>__<tool>` |
| 目标 Agent 的 Skill 目录 **[实测]** | `dsh-interactive-ui`（runtime/runtime）与业务 Skill（project-dsh/filesystem）；目录只含 `name` 与 `description` |
| 另一预设的 Agent（同一工作目录）**[实测]** | 有 UI 工具与 Skill，**没有**业务 MCP 工具 |
| 会话轨迹 **[实测]** | 有通用 UI 与对应业务 Skill 的实际读取，`ui_present` 创建登记卡；用户确认后才调用业务写工具，检查对应的 `tool/result` |
| `skill` 工具返回的正文 **[实测]** | 两份 Skill 的内嵌正文哈希分别等于登记正文与项目文件正文（通用 UI Skill 为 `186ae4f6…`） |
| 卡片点击续接 **[契约]** | 在同一会话追加 §4 的 `IUI_AGENT_ACTION/1` 回合。业务 `request_id` 的生成和复用服从业务 Skill 约定，不由宿主自动填入 |

切换模式、移除业务工具、更换同名 Skill 后，再检查拒绝与隔离。不要只凭 `--dump-config` 一项判通过。

会话日志在 `<DSH_HOME>/sessions/<cwd>/<sessionId>/session.v4.jsonl.zstd`（zstd 分帧）。写探针时注意：`agents.create()` 不带 `setup` 不会加入预设组合，需要预设组合请走 `ctx.get('sessionController').create({ cwd, agentPreset })`。**[实测]**

### 2.7 rc.3 实测注意事项

1. **`--from-default-profile` 会重置 profile**，只用于新建或确认可丢弃的 profile。
2. **`engines.dsh` 用精确的 `"0.2.2-rc.3"`**；不满足时安装被拒或启动时整层跳过，见 §2.2。
3. **预设行不能 `insert`**：按 id 整体重述 `config`，或另声明业务预设，见 §2.5。
4. **业务 MCP 不放全局 UI 补丁**：放目标预设的 `config.plugins`，见 §2.5。
5. **目标预设必须有读取 Skills 与登记工具的消费者。** 读取 Skill 依赖顶层 `skill` 注册表（`@deepseek-ai/dsh-skill`）与预设内的 `skill-filesystem`、`tool-skill` 两行；自定义业务预设要把这些行带上，否则模型看不到目录、读不了 Skill。
6. **项目根同名 Skill 会遮蔽 profile 层的通用 UI Skill。** 实测：目标 scope 里 `dsh-interactive-ui` 变成 `source: project-dsh`、`provider: filesystem`，正文是项目那份。在目标 scope 核对 `source === 'runtime'`、名称与正文哈希；不要用同名覆盖做隔离。
7. **Skill provider 缺失时 UI 插件照常，但默认预设会挂起。** 只禁用顶层 `skill` 行时，插件输出 `native_started tools:3`、三个 UI 工具仍在；但 `standard`、`ptc`、`cordis` 三个预设因 `skill-filesystem` / `tool-skill` 等待 `skills` 服务而 `broken`，在其中新建会话报错。要运行"无 Skill 服务"的组合，必须同时按 id 重述目标预设 `config`、去掉这两行（保留 MCP 行），或只用 `minimal` 预设。此时有 UI 工具与 MCP 工具，没有 `skill` 工具与目录。
8. **自己登记运行时 Skill 必须给全字段。** `register()` 对缺 `source` / `content`、或 `description` 非字符串的登记**不报错**，但之后 `get()` 与 `skill` 工具会失败。必须给出 kebab-case 的 `name`（无规范化，非法即抛 `invalid skill name`）、非空字符串 `description`、字符串 `content`、`source: 'runtime'`。`register()` 返回撤销句柄，卸载时调用；同层重复登记同名项不报错但返回空句柄，先登记者胜出。与随包插件相同的写法（类型声明见 [`packages/dsh-plugin/src/dsh-types.d.ts`](packages/dsh-plugin/src/dsh-types.d.ts)）：

   ```ts
   const skills = ctx.get('skills') as SkillRegistry | undefined;   // 可选服务，不要加进静态 inject
   if (skills !== undefined) {
     const registration: SkillRegistration = { name, description, content, source: 'runtime', path: file };
     const unregister = skills.register(registration);                // 卸载时调用
   }
   ```

9. **运行时登记是进程内的**，每次启动重新登记；重装或升级插件后要重新核对 §2.3。
10. **续接没有消息级幂等。** 运行时不按消息 ID 去重，同一消息重复 `followup()` 会产生第二个完整回合并再次调用业务 MCP；业务写必须由 MCP 服务端按 `request_id` 幂等。会话日志的落盘晚于 `followup()` 返回，核对日志要等 `agent.whenIdle()` 之后。

## 3. Harness Studio

Studio 不安装 Web profile。先部署带插件的镜像，再导入 Skills、登记 MCP 连接器、创建预设，最后用实际预设 ID 放行运行时。在工作台中按 §3.6 核对读取和调用。

### 3.1 通过 npm 安装插件产物（平台管理员）

- 插件发布为 npm 包 `@cadence-aria/dsh-iu-plugin`；构建产物包含 `dist/studio-entry.mjs`（包内导出名 `./studio-entry`；同字节的另一份输出为 `dist/studio/bridge.mjs`）与 `dist/studio-entry.manifest.json`（含 `name`、`version`、`artifact`、`bytes`、`sha256`）。
- 平台管理员在镜像构建时通过 npm 安装固定版本，例如 `IUI_PLUGIN_PACKAGE=@cadence-aria/dsh-iu-plugin@0.1.4`；`server/Dockerfile.all-in-one` 与 `server/Dockerfile.runtime` 的 `iui-plugin` 阶段会把包内 `studio-entry.mjs` 安装到 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`，把清单安装到同目录。只有管理员可部署，租户不能上传 Node 可执行插件。工作台使用同版协议、共享渲染器与 Studio 适配包，不加载原生 Web client。
- 测试和正式环境都从 registry 安装固定版本。本地开发才可挂载本地构建结果。`.podman-dev` 是验收工作区的辅助脚本，不是克隆本仓库的前提。见 [Studio 手册](docs/harness-studio-guide.md)。

### 3.2 导入通用 UI Skill 与业务 Skills

`POST /api/v1/admin/skills/import`（JSON）的请求字段：

| 字段 | 说明 |
|---|---|
| `scope_type` | `system` 或 `tenant`，缺省 `tenant`。系统级预设只能引用 `system` 的 Skill；租户预设两者都可引用 |
| `code` | `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`；缺省取 frontmatter `name` |
| `content_version` | 不可变版本，`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$` 且不含 `..`；本案例的四份文件均无 `version`，导入时须显式传入 |
| `content` | `SKILL.md` 全文 |
| `name`、`description`、`tags` | 可选，缺省取 frontmatter |

带参考资料时改用 multipart 上传 `file`（ZIP 不超过 4 MiB，`SKILL.md` 位于包根）。导入响应里的 `content_hash` 是源内容哈希，记下它。

1. 通用 UI Skill：把 [`packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md`](packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md) 作为**单文件**导入，选 `tenant` 或有权管理的 `system`，指定 `code` 与 `content_version`。
2. 业务 Skills：业务开发者逐个导入自己的 `SKILL.md`，frontmatter 规则同 §2.4。
3. 启用：`PUT /api/v1/admin/skills/{scope}/{code}/{version}/status`。复查：`GET /api/v1/skills`、`GET /api/v1/skills/{scope}/{code}/{version}/content`。
4. 对每一项登记 `scope_type / code / content_version / content_hash`。

**桥接工具的注册不会自动导入这些资产。** `runtime.dsh.iui.*` 只放行 IUI bridge 与工具，Skills 必须单独导入目录。

### 3.3 登记业务 MCP 连接器

`POST /api/v1/admin/mcp-connectors` 创建、`PUT /api/v1/admin/mcp-connectors/{id}` 更新（须带 `expected_revision`）、`POST /api/v1/admin/mcp-connectors/{id}/probe` 探活。

| 字段 | 说明 |
|---|---|
| `scope_type`、`code`、`name` | 作用域、编码（影响模型可见的工具别名）、名称 |
| `transport` | 仅 `streamable_http` 或 `sse`；Studio 不支持 `stdio` |
| `endpoint_url` | 受控远程服务器地址 |
| `auth_mode` | `none`、`static_bearer`、`api_key`、`oauth2_client_credentials` |
| `auth_config` | 按模式白名单：`api_key` 只允许 `header_name`；`oauth2_client_credentials` 只允许 `token_url`、`scopes`；其余模式必须为空 |
| `secret` | 凭据：`token` / `api_key` / `client_id` + `client_secret`。服务端加密保管，只经 relay 与 egress 使用，不下发给 Skill、模型、浏览器或 DSH 子进程 |
| `tool_policy` | `allowlist` / `denylist`，即工具权限 |
| `timeout_seconds` | 1..300 |
| `status` | `enabled` / `disabled` |

启用 → 探活 → 复查可用工具，记下连接器 `id` 与 `revision`。文档与示例里只放占位符，不写真实凭据。

### 3.4 把全部能力分给同一个预设

`POST /api/v1/admin/presets` 创建，`PUT /api/v1/admin/presets/{scope}/{code}` 发布版本，`PUT /api/v1/admin/presets/{scope}/{code}/{version}/status` 启用。

| 字段 | 填法 |
|---|---|
| `scope_type`、`code`、`definition_version`、`name` | 预设作用域、编码、版本、名称 |
| `system_prompt` | 必填；写模型与流程入口指引（指引不等于路由） |
| `default_model_scope` / `default_model_code` | 同时指定或同时为空 |
| `required_skills` | **分别**列出通用 UI Skill 与每个业务 Skill 的 `{ scope_type, code, content_version }` |
| `default_mcp_ids` | 上一步的连接器 `id` |
| `tool_profile` | `mcp_and_readonly_skill`（缺省）。`none` 禁止配置 MCP；`none` 与 `mcp_only` 不允许挂载带参考资料的 Skill |

启用后取回所选版本实际的**预设 ID**（`GET /api/v1/presets`、`GET /api/v1/presets/{scope}/{code}/{version}` 的 `id`）。预设 code、显示名与版本号都不能替代它。

### 3.5 放行运行时

在含运行时的服务实例上配置（值按部署清单替换）：

```yaml
runtime:
  dsh:
    bridge_dir: /opt/harness-studio/dsh-bridge
    iui:
      enabled: true
      bridge_entry: /opt/harness-studio/dsh-bridge/iui/bridge.mjs
      version: "<清单里的 version>"
      sha256: "<入口文件的 64 位小写十六进制摘要>"
      tenant_ids: ["<目标租户ID>"]
      preset_ids: ["<上一步取得的预设ID>"]
```

启动校验（`harness-studio/server/internal/config/config.go`）：

- `bridge_dir` 属于 `runtime.dsh`，与 `iui` 同级，写成 `iui` 的子键会被拒绝（配置以 `KnownFields(true)` 严格解码，未知键加载失败）。它须是含可读 `dsh_snapshot_reader.mjs` 的绝对目录。
- `iui.enabled=true` 时：`bridge_entry` 须是绝对、非符号链接的可读常规文件；`version` 非空；`sha256` 为 64 位小写十六进制且与入口文件实际摘要一致；`tenant_ids`、`preset_ids` 各需 1–256 个不重复的合法标识。空清单或错误摘要使启动失败。
- 重建入口产物后要同步更新 `sha256`，否则启动校验失败。
- `iui.enabled` 缺省为 `false`；未启用或租户/预设未命中白名单时不开放 IUI bridge 与工具。

**API 与 runtime 分离部署时**，在 API 实例另行配置（与 `runtime.dsh.iui` 无关）：

```yaml
ui:
  agent_dispatch_enabled: true
```

启用前确认 API 和运行时使用相容版本、共享同一 MySQL 和 Redis，且配对的运行时能消费待办。该配置的含义如下：

- **仅 `server.mode: api`** 读取它。省略或 `false` 时，API 进程受理新的 Agent 动作会返回 `action_unavailable`，且在确认与操作记录变化之前拒绝；为 `true` 只表示"共享操作账已配对 runtime consumer"，consumer 暂不可达时回 `202 pending`。它不是租户/预设白名单、凭据或 MCP 授权。
- `all-in-one` 与 `runtime` **不配置它**：省略或 `false` 时照常使用本机 runtime 消费；显式 `true` 会使启动校验失败。5273 本地栈为 `all-in-one`。
- API 进程自身不消费、不续接 Agent outbox（`UIDispatcher` 只在有 runtime 的进程启动）；每次 Agent 操作由 runtime 基于真实 run、job 与来源上下文计算是否放行。
- 既有固定 `tool` 动作仍按原条件入账，不受该项影响；`ui.write_enabled` 是独立的全局卡片写开关。

### 3.6 逐轮核验

**没有服务端语义路由。** `Planner.Plan` 只解析引用与上限：预设 `required_skills` 始终保留；自选 Skill 依次取显式选择、上一轮继承、首轮才取预设 `recommended_skills`；MCP 依次取显式选择、上一轮继承、预设 `default_mcp_ids`。`skills=[]` 只清自选项，`mcp_connectors=[]` 会清空 MCP。读哪份 Skill 由模型调用 `skill` 工具决定。

每轮记录"目录资产 → 实际暴露名"的映射与实际调用：

| 对象 | 实际名称的来源 | 核对方式 |
|---|---|---|
| Skill | `MaterializeRunSkills` 校验源 `content_hash` 后，把每包写入本轮只读根 `<workspace>/.dsh/skills-run/<run_id>/<scope_type>-<code>-<content_version>/SKILL.md`。`name` 取 frontmatter 并做 kebab 规范化（缺省取 catalog `code`）；同一轮内重名时追加 `-2`、`-3` 等后缀 | 读物化文件核对 name 与版本；修复过的 frontmatter 会有一条 `runtime: skill front matter repaired for DSH discovery` 日志。想让名称可预期，就给每份 `SKILL.md` 写 kebab-case 的 `name` 并保持互不重名 |
| MCP 工具 | Studio 为原始工具名加上连接器前缀，实际暴露的工具名可包含 `mcp__` 以及截断或摘要后缀 | 以当前回合可见的完整名称和实际调用轨迹为准，不在 Skill 中拼接或固化别名 |
| 调用轨迹 | `GET /api/v1/conversations/{id}/runs/{run_id}`、`GET /api/v1/conversations/{id}/events`、`GET /api/v1/conversations/{id}/trajectory` | 找到对实际 Skill 名的 `skill` 读取，以及按别名发出的 MCP 工具调用及其 `call_id` |

不能从勾选状态、catalog code、安装状态或工具调用结果倒推模型读过哪份 Skill；只有实际暴露清单与运行中的读取、调用记录算证据。不得把连接器 code 当作工具名。

## 4. 动作契约（业务 Agent 开发者）

使用真实的卡片点击核对续接。下面是 `agent` 动作的契约，不是要求用户发送的提示词。

**卡片动作是宿主结构化操作。** 卡片上的 `agent` 动作由宿主转成 `DispatchIntent`：`phase=prepare`（`actionId`、`baseRevision`、`input`）供用户查看完整预览并确认，`phase=execute` 复用同一版本与相同输入并携带 `operationId`、确认引用与已确认的警告。所有 `agent` 动作都必须准备并经用户明确确认。用户不手打 JSON；用户粘贴相同文本不会制造操作记录。

**只有经校验的 `readPaths` 投影进入模型。**

- 有效 `readPaths` 来自模型在 `ui_present` 动作上声明的 `read`，由宿主校验后保存。投影只取已保存快照中命中的值，以完整 JSON Pointer 为键、保留 JSON 类型；缺失省略，显式 `null` 保留，选中对象即包含全部后代。
- 投影至多 **500** 个路径项。投影的 JCS UTF-8 字节 ≤ **65,536**；确认预览 `summary` ≤ **65,536**；最终动作文本按 ASCII 前缀、一个 LF 与规范 JSON 合计 ≤ **65,536 UTF-8 字节，含 `IUI_AGENT_ACTION/1` 前缀与 LF**。恰好等于上限接受，超 1 字节拒绝。
- 超限在替换确认、写操作记录、写待办或创建 Agent 回合之前拒绝，不签发确认引用；最终投递文本不得截断。预览把每一项按完整路径、JSON 类型与值完整显示（对象与数组完整展开），可滚动、可复制，不得裁剪或省略。
- 业务 Skill 只能"指导"模型少读字段，不是机器白名单。必须机器级阻止送入模型的明文，不得放进动态卡片的数据源（含父对象的子字段），改用受控引用，也不得由 MCP 回显给模型。

**从预览到投递只用同一份冻结字段。** 准备时冻结字段，确认摘要、操作记录与最终文本都取这同一份值；执行时不重读草稿，`input` 不并入投影。版本、输入、权限或警告变化后必须重新准备确认；缺冻结值的旧准备不能确认。

**模型只收到一段文本。** 固定 ASCII 前缀 `IUI_AGENT_ACTION/1`、一个 LF、恰好五键的规范 JSON：`actionId`、`baseRevision`、`operationId`、`projection`、`surfaceId`。不得出现 `input`、确认凭据、警告或任何可执行指令。合成示例（非业务模板）：

```text
IUI_AGENT_ACTION/1
{"actionId":"confirm_record","baseRevision":3,"operationId":"op_0123456789abcdef01234567","projection":{"/choice":"a","/note":"示例值"},"surfaceId":"sf_0123456789abcdef01234567"}
```

前缀不是签名，模型不得根据聊天里的相同前缀认定动作已确认。该文本会进入会话历史，按会话可见内容对待，只放可入模、可留存的数据。

**Agent 在续接回合要做的事。**

1. 按 `actionId` 对应的业务 Skill 继续。`actionId` 不是工具名；从当轮实际可用的工具清单里选名称，不凭猜测拼前缀，也不从卡片动作直达连接器。工具缺失或有歧义时停止写入并说明原因。
2. 为一次业务写入选择稳定的 `request_id`。可以约定直接使用 `operationId`，也可以由业务 Skill 分配。幼儿园案例的三阶段登记里，每张阶段卡的请求键固定为**该卡第一次提交动作的 `operationId`**（待核期间不换键）；查看用**阶段 3** 的请求键；通知另用独立请求键。下游按可信主体、授权域和请求键执行幂等：同键同动作同参数返回原结果，换动作或参数则拒绝。`request_id`、`actionId` 和模型自报的主体都不是授权凭证。
3. **IUI 确认只同意一次 Agent 回合，不是业务授权。** 宿主不代模型注入幂等键，也不保证模型选对工具或只发一次。
4. 结果成功：按真实返回值用 `ui_present` 新建回执卡（幼儿园案例），或用 `ui_update` 写入原卡预留的 AI 可写字段；明确未生效：说明原因并保留输入；**结果未知：告知待核对，只用同一 `request_id` 调下游只读查询工具，禁止自动重发**。`ui_close` 只关展示卡，不表示业务撤销或成功。

**不要走旁路。** 不要求用户手填 JSON；不经 UIProvider 直达通道做业务写（它只保留既有固定绑定）；不把已受保护的 `tool` / Provider 操作另暴露为可绕过确认的普通 MCP 工具。

## 5. 职责边界

| 资产 | 负责 | 不得 |
|---|---|---|
| 通用 UI Skill（`dsh-interactive-ui`，随插件发行） | 何时与如何调用 `ui_present` / `ui_update` / `ui_close`、如何选组件、如何把输入留在卡片、如何理解 `IUI_AGENT_ACTION/1` 续接 | 复述业务规则；假设某个业务模板存在；写死 MCP 名称、连接器地址或凭据 |
| 业务 Skill（每流程一份 `SKILL.md`） | 意图与反例、需追问的信息、字段路径、允许回传的最小集合、按钮 `actionId`、确认含义、可用的 MCP 能力及入参与返回值解释、失败与未知处理、卡片更新条件 | 当作执行主体、语义路由器或授权规则；靠卡片标题或"刚才那张卡"选工具；不同流程共用动作名 |
| 业务 MCP 服务端 | 唯一业务执行面：可信主体、授权、对象域、参数校验与 `request_id` 幂等；提供按 `request_id` 的只读查询 | 采信模型参数自报的主体；不能幂等或不能满足授权的写工具不开放 |

## 6. 本地核验清单

安装与配置：

- [ ] 原生：`dsh --version` 与所装包的 `engines.dsh` 相符；安装成功，启动日志无 `skipping profile bundle` 或 `incompatible with dsh`。
- [ ] 原生：业务 MCP 行只出现在目标预设的 `config.plugins`；目标预设保留了 `skill-filesystem` 与 `tool-skill`。
- [ ] 原生：业务 `SKILL.md` 的 `name` 为 kebab-case、`description` 非空，且与 `dsh-interactive-ui` 不同名。
- [ ] Studio：通用 UI 与业务 Skills（幼儿园共四份） 均已导入并启用，记下 `scope_type / code / content_version / content_hash`；连接器已启用、探活通过，记下 `id` 与 `revision`。
- [ ] Studio：同一预设的 `required_skills` 引用了全部 Skill，`default_mcp_ids` 引用了业务连接器；取回实际预设 ID 并写入 `preset_ids`。
- [ ] Studio：`runtime.dsh.iui.*` 通过启动校验；`all-in-one` / `runtime` 未配置 `ui.agent_dispatch_enabled`。

同 Agent 证据（逐轮）：

- [ ] 目标 Agent 的工具清单同时含 `ui_present` / `ui_update` / `ui_close`、`skill` 与业务 MCP 工具的实际名称。
- [ ] 目标 Agent 的 Skill 目录含通用 UI Skill 与业务 Skill 的实际名称；原生核对 `dsh-interactive-ui` 的 `source === 'runtime'` 与正文哈希。
- [ ] 轨迹里有对通用 UI 和本次所需业务 Skill 的实际读取，并能找到对应 UI 或 MCP 工具调用。
- [ ] 写入前真实点击卡片并确认，核对续接消息与原卡、原操作一致；业务结果不确定时只用原业务请求键查询。
- [ ] 不该获权的预设 / 租户看不到业务工具；移除工具或更换同名 Skill 后行为符合预期。

## 7. 可复查的资料

- [双宿主测试报告](docs/kindergarten-case-test-report.md)：发行包身份、环境、操作、真实工具调用与测试边界。
- [幼儿园案例](examples/kindergarten/README.md)：三份业务 Skill、Go MCP 服务、三阶段契约和本地合成数据验证步骤。
- 随包 Skill：[`packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md`](packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md)。
- Studio 配置与字段：`harness-studio/server/internal/config/config.go`、`internal/catalog/types.go`、`internal/orchestrator/planner.go`、`internal/runtime/skill_materialize.go`、`internal/runtime/mcp_prepare.go`、`internal/api/server.go`（位于同级仓库 `harness-studio`）。
