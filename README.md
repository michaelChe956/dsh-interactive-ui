# DSH Interactive UI：业务 Agent 双宿主装配指南

本仓库提供通用交互卡片插件（`ui_present` / `ui_update` / `ui_close`）与随包发行的通用 UI Skill `dsh-interactive-ui`。本指南说明怎样把**通用 UI Skill、业务 Skills、业务 MCP 工具**装到**同一个 Agent**，以及怎样证明模型在本轮确实读取、调用了它们。

- [Harness Studio 标准使用手册](docs/harness-studio-guide.md)：通过 npm 安装 `@cadence-aria/dsh-iu-plugin`，装配幼儿园三功能案例，包含前端交互、后端 API、MCP 对接与 Skills 编排说明。
- [官方 DSH 原生使用手册](docs/dsh-guide.md)：在 DSH `0.2.2-rc.3` Web profile 中安装 npm 插件并运行幼儿园案例。
- [幼儿园案例双宿主测试报告](docs/kindergarten-case-test-report.md)：2026-12-25 使用 npm 发布包在 Harness Studio 与官方 DSH 原生 Web 的实测结果与证据摘要。

| 标记 | 含义 |
|---|---|
| **[实测]** | 在锁版 `@deepseek-ai/dsh@0.2.2-rc.3` 的真实 Web profile 里跑通（P0 / P2a / P2b 证据，见 §7） |
| **[源码]** | 键名、字段与校验规则取自对应源码，未做运行验证 |
| **[契约]** | 设计与计划规定的目标行为，由后续任务落地；接入前以所部署版本的实际行为为准 |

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

非核心端到端案例见 [`examples/kindergarten/`](examples/kindergarten/README.md)：它包含幼儿园登记、登记信息查看、家长通知三份业务 Skills 和一个本地合成测试 MCP，用于演示上述装配方式，不属于核心包。

## 2. DSH 原生（`0.2.2-rc.3`）

原生有三层配置，不要混称为"profile 插件已启用"：profile 顶层的 `interactive-ui` 行提供 Web 宿主、三个 UI 工具与通用 UI Skill；业务 Skill 由目标 Agent 的 Skill scope 提供；业务 MCP 行放在目标预设。**UI 插件装在 profile 层，不等于业务 Skill 与 MCP 已挂到目标 Agent。**

### 2.1 新建 Web profile

```sh
# 建议先用一次性 DSH_HOME，避免写到用户真实 ~/.dsh
export DSH_HOME=<一次性目录>/dsh-home
dsh --version                                     # 必须是 0.2.2-rc.3
dsh --profile <ui-profile> --from-default-profile web --dump-config > dump.initial.yml
```

- **不要对已有配置的 profile 使用 `--from-default-profile`。** rc.3 对该参数的说明是 "replace a custom profile with a fresh copy of a shipped profile template"，执行即用模板覆盖整个 profile。profile 已存在时省略它。
- 只跑 `dsh plugin` 创建的是以 base 为底的组合，不等于已经有 Web 应用；先按上面建 Web profile 再安装。
- 默认 Web 模板的预设为 `standard`（默认）、`ptc`、`minimal`、`cordis`。记下目标预设的 id，后面要用。**[实测]**

### 2.2 安装 UI 插件

```sh
# 仓库根目录：兄弟包的 dist/ 不入库，须先构建
pnpm install --frozen-lockfile && pnpm -r build
cd packages/dsh-plugin
pnpm run build            # tsc + host + client + studio 四步
pnpm run pack:plugin      # → dist/cadence-aria-dsh-iu-plugin-0.1.0.tgz
tar -tzf dist/cadence-aria-dsh-iu-plugin-0.1.0.tgz             # 恰 6 个条目，含 package/skills/dsh-interactive-ui/SKILL.md
tar -xzOf dist/cadence-aria-dsh-iu-plugin-0.1.0.tgz package/package.json | jq -c '{engines, files}'
# {"engines":{"dsh":"0.2.2-rc.3"},"files":["dist","cordis.patch.yml","skills/"]}
sha256sum dist/cadence-aria-dsh-iu-plugin-0.1.0.tgz             # 与交付记录核对
dsh plugin --profile <ui-profile> add /绝对路径/cadence-aria-dsh-iu-plugin-0.1.0.tgz
dsh --profile <ui-profile> --dump-config | grep -n -A1 'id: interactive-ui'
```

安装后的判据 **[实测]**：

- `dsh plugin add` 退出码 0，输出 `+ @cadence-aria/dsh-iu-plugin 0.1.0`。其中的 `Packages awaiting approval: @cadence-aria/dsh-iu-plugin (tarball) skills` 与 `Run "pnpm approve" …` 只是 pnpm 12 的提示，不需要执行 `pnpm approve`。
- stderr 没有 `skipping profile bundle` / `incompatible with dsh`；`--dump-config` 里 `interactive-ui` 顶层行恰好 1 个，且位于 `# == @cadence-aria/dsh-iu-plugin` 层。
- 已安装目录 `$DSH_HOME/profiles/<ui-profile>/node_modules/@cadence-aria/dsh-iu-plugin/` 下有 `skills/dsh-interactive-ui/SKILL.md`，其 SHA-256 为 `cc8af14ae7400255c6e51638e67985696ba676322d1e848092dbb011b4f0e09b`。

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
dsh --profile <ui-profile>          # stdout 应有 {"plugin":"interactive-ui","event":"native_started","tools":3,…}；Skill 登记在其后异步完成
F=$DSH_HOME/profiles/<ui-profile>/node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md
sha256sum "$F"                      # cc8af14a…（原始字节，5884 字节）
# 正文 = 去掉 frontmatter 后 trim()，与宿主登记的 content 同规则
node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,"").trim();console.log(require("crypto").createHash("sha256").update(s).digest("hex"), s.length)' "$F"
# 685eeff9e1c1cc20488b46a9633467f1999557ac770e127ff35c51888b645057 3172
```

在目标 Agent 的 scope 核对（用一个只读观察插件：`inject` 只声明 `tools`，其余服务一律 `ctx.get()`；P0 / P2b 的做法见其报告）。先轮询到 `skills.get` 返回非 `undefined`，再做下表检查：

| 检查 | 期望 |
|---|---|
| `skills.get('dsh-interactive-ui', { scope: agent })` | `source === 'runtime'`、`provider === 'runtime'`，`path` 指向已安装包内文件 |
| 返回的 `content` 的 SHA-256 | `685eeff9…`，与上面算出的正文哈希相同 |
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
- 项目根要能被识别为项目根（P0 / P2b 的实测目录都做了 `git init`）。其他可用根与同层优先级（源码阅读，未逐项实测）：`.dsh/skills` 100 < `.agents/skills` 200 < 运行时登记 250 < `customSkillDirs` 300 < `<DSH_HOME>/skills` 400 < `~/.agents/skills` 500 < 随发行 600。读取时先合并全局层与 scope 链，**更近 scope 的同名项直接覆盖**。
- 项目根里的 Skill 对**每个**在该目录工作的预设 Agent 都可见（目标预设之外的预设同样看得到）。项目根不是权限边界；私有业务用专用项目根，或改用 Studio。不要靠同名覆盖做隔离。

### 2.5 把业务 MCP 挂到目标预设

业务 MCP 行必须放在**目标预设**的 `config.plugins` 里，工具才只对该预设的 Agent 可见。

**不要对预设行用 `insert`。** rc.3 会拒绝：`patch insert: entry "preset-standard" is not a group`。**[实测]**

可行做法有两种：按 id **整体重述目标预设行的 `config`**（保留原有全部行，再追加 MCP 行；Web 编辑器保存预设编辑时就是这样写的），或另声明一个独立的业务预设（同样要带上 `skill-filesystem`、`tool-skill` 等必要行；此变体 P0 未实跑）。

第一步，从当前组合结果里取出目标预设的行块（P0 实际执行的命令）：

```sh
dsh --profile <ui-profile> --dump-config > dump.yml
START=$(grep -n '^- id: preset-standard$' dump.yml | head -1 | cut -d: -f1)
END=$(awk -v s=$START 'NR>s && /^(- id: |# ==)/{print NR; exit}' dump.yml)
sed -n "${START},$((END-1))p" dump.yml > preset-standard.block.yml
```

第二步，在 `$DSH_HOME/profiles/<ui-profile>/cordis.patch.yml` 里按 id 重述该预设，`config` 部分原样粘贴行块内容，并在 `plugins` 列表末尾追加 MCP 行。缩进以 `--dump-config` 的输出为准（`plugins` 下的行缩进 6 格）。

本机受信服务器（stdio，P0 实测）：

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

远程服务器（`streamable-http`，键名取自 rc.3 `dsh-mcp-client` 的配置 schema，**P0 未实测**）：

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
- 凭据不写进 Skill，也不以明文写进补丁：用 `${credential:引用名}` 代替（引用名匹配 `[A-Za-z_][A-Za-z0-9_]*`），并开启 `expandTemplates: true`，由宿主的凭据服务在运行时解析；缺少凭据服务或引用未配置时连接失败。
- **不要把业务 MCP 行放到 profile 顶层，也不要放进 UI 插件自己的 `cordis.patch.yml`。** 顶层登记会被本 profile 全部预设的 Agent 继承，业务工具就泄漏给了不该有它的预设，也不再是"同一个 Agent"的作用域。
- 预设内若有专属服务行，按架构文档为该服务设置 `isolate` realm；供消费的 `tools`、`skills` 注册表不要隔离。

第三步，核对组合结果：

```sh
dsh --profile <ui-profile> --dump-config > dump.final.yml   # exit 0，stderr 0 行
grep -n -A3 'id: mcp-<biz>' dump.final.yml                  # 应只出现在目标预设的 config.plugins 内
```

### 2.6 核验：同一个 Agent 看到全部三类资产

启动 `dsh --profile <ui-profile>`，在目标预设新建会话跑一轮"读业务 Skill → 建卡 → 调业务 MCP"，再续接一个回合，逐项记录。前六行是 P0 最终轮的实测形状；最后一行是目标形状，依赖 §4 的动作契约。

| 检查 | 期望 |
|---|---|
| Agent 的预设 **[实测]** | `composedPreset` 为目标预设；续接回合仍是同一 Agent、同一根会话（P0 的续接由手工 `followup()` 触发，见下方依赖说明） |
| 目标 Agent 的工具清单 **[实测]** | `ui_present`、`ui_update`、`ui_close`、`skill` 与 `mcp__<biz>__<tool>`（P0：47 个工具定义；模型首个请求 38 个工具） |
| 目标 Agent 的 Skill 目录 **[实测]** | `dsh-interactive-ui`（runtime/runtime）与业务 Skill（project-dsh/filesystem）；目录只含 `name` 与 `description` |
| 另一预设的 Agent（同一工作目录）**[实测]** | 有 UI 工具与 Skill，**没有**业务 MCP 工具 |
| 会话轨迹 **[实测]** | `skill-catalog` 目录消息 → `tool/call skill {"name":"dsh-interactive-ui"}` → `tool/call skill {"name":"<business-skill>"}` → `tool/call ui_present` → `tool/call mcp__<biz>__<tool>`（带 `request_id`）→ 对应 `tool/result` |
| `skill` 工具返回的正文 **[实测]** | 两份 Skill 的内嵌正文哈希分别等于登记正文与项目文件正文（通用 UI Skill 为 `685eeff9…`） |
| 卡片点击续接 **[契约]** | 同一会话内新增一个回合，续接文本是 §4 的 `IUI_AGENT_ACTION/1` 五键文本，业务 MCP 收到的 `request_id` 等于其中的 `operationId` |

**卡片点击续接依赖 §4 的动作契约**，即原生 P3a/P3b、Studio P4a/P5a 落地之后的构建才成立。在那之前的构建里：

- 原生点击卡片按钮，投递给 Agent 的是旧文本：`来自卡片「<卡片标题>」的继续请求：` 加逐行字段（`packages/dsh-plugin/src/host/service.ts` 的 `deliveryFor`），文本里没有 `operationId`。
- Studio 投递的是旧文本：`请根据卡片已保存的内容继续：` 加逐行字段（`harness-studio/server/internal/orchestrator/ui_dispatch.go` 的 `agentActionText`），同样没有 `operationId`。
- 当前工作树里还没有 `IUI_AGENT_ACTION/1` 文本的生产方。
- P0 的"同会话续接"证据是用**手工 `agent.followup()`** 投递五键文本得到的，不是点击卡片：模型从文本里取出 `operationId` 作为 `request_id` 调用了业务 MCP。

因此在这些构建上，"点击卡片 → `request_id` 等于操作号"不能作为验收项；要验证同会话续接，按 P0 的做法手工投递五键文本。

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

Studio 不安装 Web profile。流程是：平台管理员部署插件产物并放行运行时 → 开发者导入 Skills → 登记业务 MCP 连接器 → 把三者分给同一个预设 → 在该预设的对话里逐轮核对。接口字段与路由均为 **[源码]**；优先使用工作台的 Skills 管理、MCP 连接器管理与预设管理页面。

### 3.1 通过 npm 安装插件产物（平台管理员）

- 插件发布为 npm 包 `@cadence-aria/dsh-iu-plugin`；构建产物包含 `dist/studio-entry.mjs`（包内导出名 `./studio-entry`；同字节的另一份输出为 `dist/studio/bridge.mjs`）与 `dist/studio-entry.manifest.json`（含 `name`、`version`、`artifact`、`bytes`、`sha256`）。
- 平台管理员在镜像构建时通过 npm 安装固定版本，例如 `IUI_PLUGIN_PACKAGE=@cadence-aria/dsh-iu-plugin@0.1.0`；`server/Dockerfile.all-in-one` 与 `server/Dockerfile.runtime` 的 `iui-plugin` 阶段会把包内 `studio-entry.mjs` 安装到 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`，把清单安装到同目录。只有管理员可部署，租户不能上传 Node 可执行插件。工作台使用同版协议、共享渲染器与 Studio 适配包，不加载原生 Web client。
- 不要把插件源码目录 bind mount 进容器。本地 5273 栈由镜像构建参数 `IUI_PLUGIN_PACKAGE` 选择 npm registry 包或本地 tarball；服务读取 `/cfg/harness-server.yaml`（宿主文件 `.podman-dev/config/harness-server.yaml`）。Go 侧与共享前端的改动须经镜像重建才进入 5273。完整步骤见 [`docs/harness-studio-guide.md`](docs/harness-studio-guide.md)。

### 3.2 导入通用 UI Skill 与业务 Skills

`POST /api/v1/admin/skills/import`（JSON）的请求字段：

| 字段 | 说明 |
|---|---|
| `scope_type` | `system` 或 `tenant`，缺省 `tenant`。系统级预设只能引用 `system` 的 Skill；租户预设两者都可引用 |
| `code` | `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`；缺省取 frontmatter `name` |
| `content_version` | 不可变版本，`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$` 且不含 `..`；缺省取 frontmatter `version` |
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
      bridge_entry: /opt/harness-studio/iui/studio-entry.mjs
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

这一项的含义（**[契约]**，由 Plan P5a 落地；只有包含该改动的构建才认识这个键，配置以 `KnownFields(true)` 严格解码，在更早的构建上写入会使配置加载失败）：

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
| MCP 工具 | 别名为 `<connector_code>_<id_short6>__<raw_tool_name>`；`id_short6` 是连接器 ID 的 SHA-256 前六位十六进制；超过 64 字节时取前 55 字节、下划线与 8 位摘要；碰撞拒绝 | `printf '%s' '<connector_id>' \| sha256sum \| cut -c1-6` 算出前缀，再与运行里的工具名对照 |
| 调用轨迹 | `GET /api/v1/conversations/{id}/runs/{run_id}`、`GET /api/v1/conversations/{id}/events`、`GET /api/v1/conversations/{id}/trajectory` | 找到对实际 Skill 名的 `skill` 读取，以及按别名发出的 MCP 工具调用及其 `call_id` |

不能从勾选状态、catalog code、安装状态或工具调用结果倒推模型读过哪份 Skill；只有实际暴露清单与运行中的读取、调用记录算证据。不得把连接器 code 当作工具名。

## 4. 动作契约（业务 Agent 开发者）

以下为 R11 **[契约]**；原生由 Plan P3a/P3b、Studio 由 P4a/P5a 落地。在那之前的构建里，点击卡片投递的是不带 `operationId` 的旧文本（见 §2.6 的依赖说明），P0 的续接证据来自手工 `agent.followup()` 投递的五键文本。接入时用一次真实的卡片点击续接记录核对文本形状。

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
2. 调用业务写工具时传 `request_id = operationId`。**下游的授权与幂等属于 MCP 服务端**：服务端从可信认证上下文取得真实调用主体，校验授权域、对象、动作与参数；同一 `request_id` 同动作同参数返回原结果，换动作或参数则拒绝且零写入。模型提交的主体、`actionId`、`request_id` 都不是授权凭证。
3. **IUI 确认只同意一次 Agent 回合，不是业务授权。** 宿主不代模型注入幂等键，也不保证模型选对工具或只发一次。
4. 结果成功：按真实返回值用 `ui_update` 写入建卡时预留的 AI 可写字段，并回复用户；明确未生效：说明原因并保留输入；**结果未知：告知待核对，只用同一 `request_id` 调下游只读查询工具，禁止自动重发**。`ui_close` 只关展示卡，不表示业务撤销或成功。

**不要走旁路。** 不要求用户手填 JSON；不经 UIProvider 直达通道做业务写（它只保留既有固定绑定）；不把已受保护的 `tool` / Provider 操作另暴露为可绕过确认的普通 MCP 工具。

## 5. 职责边界

| 资产 | 负责 | 不得 |
|---|---|---|
| 通用 UI Skill（`dsh-interactive-ui`，随插件发行） | 何时与如何调用 `ui_present` / `ui_update` / `ui_close`、如何选组件、如何把输入留在卡片、如何理解 `IUI_AGENT_ACTION/1` 续接 | 复述业务规则；假设某个业务模板存在；写死 MCP 名称、连接器地址或凭据 |
| 业务 Skill（每流程一份 `SKILL.md`） | 意图与反例、需追问的信息、字段路径、允许回传的最小集合、按钮 `actionId`、确认含义、可用的 MCP 能力及入参与返回值解释、失败与未知处理、卡片更新条件 | 当作执行主体、语义路由器或授权规则；靠卡片标题或"刚才那张卡"选工具；不同流程共用动作名 |
| 业务 MCP 服务端 | 唯一业务执行面：可信主体、授权、对象域、参数校验与 `request_id` 幂等；提供按 `request_id` 的只读查询 | 采信模型参数自报的主体；不能幂等或不能满足授权的写工具不开放 |

## 6. 本地核验清单

安装与配置：

- [ ] 原生：`dsh --version` 为 `0.2.2-rc.3`；tarball 恰 6 个条目，清单 `engines.dsh` 为 `"0.2.2-rc.3"`；安装 `exit=0`，启动日志无 `skipping profile bundle` / `incompatible with dsh`。
- [ ] 原生：业务 MCP 行只出现在目标预设的 `config.plugins`；目标预设保留了 `skill-filesystem` 与 `tool-skill`。
- [ ] 原生：业务 `SKILL.md` 的 `name` 为 kebab-case、`description` 非空，且与 `dsh-interactive-ui` 不同名。
- [ ] Studio：三项 Skill 均已导入并启用，记下 `scope_type / code / content_version / content_hash`；连接器已启用、探活通过，记下 `id` 与 `revision`。
- [ ] Studio：同一预设的 `required_skills` 引用了全部 Skill，`default_mcp_ids` 引用了业务连接器；取回实际预设 ID 并写入 `preset_ids`。
- [ ] Studio：`runtime.dsh.iui.*` 通过启动校验；`all-in-one` / `runtime` 未配置 `ui.agent_dispatch_enabled`。

同 Agent 证据（逐轮）：

- [ ] 目标 Agent 的工具清单同时含 `ui_present` / `ui_update` / `ui_close`、`skill` 与业务 MCP 工具的实际名称。
- [ ] 目标 Agent 的 Skill 目录含通用 UI Skill 与业务 Skill 的实际名称；原生核对 `dsh-interactive-ui` 的 `source === 'runtime'` 与正文哈希。
- [ ] 轨迹里有对两份 Skill 的实际读取、一次建卡，以及按实际名称发出的 MCP 调用。
- [ ] 续接回合：动作契约落地前，按 P0 的做法手工投递五键文本，验证同一 Agent、同一根会话续接，不用点击卡片作为 `operationId` 证据；落地后再用真实卡片点击核对 `IUI_AGENT_ACTION/1` 五键文本与 `request_id = operationId`。
- [ ] 不该获权的预设 / 租户看不到业务工具；移除工具或更换同名 Skill 后行为符合预期。

## 7. 依据

- 设计（工作区 `cadence/designs/`）：`2026-12-21_技术方案_通用交互消息插件与双宿主Agent接入_v1.2.md`，该文档的 §5、§6、§7、§8。
- P0 锁版验证报告（工作区 `cadence/reports/`）：`2026-12-21_验证报告_DSH原生Agent挂载_v1.0.md`。
- P2a / P2b 任务报告：通用 UI Skill 随包发行与原生可选 Skill provider 装载（一次性目录 `/tmp/iui-agent-sdd/P2a-report.md`、`P2b-report.md`）。
- 随包 Skill：[`packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md`](packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md)。
- Studio 配置与字段：`harness-studio/server/internal/config/config.go`、`internal/catalog/types.go`、`internal/orchestrator/planner.go`、`internal/runtime/skill_materialize.go`、`internal/runtime/mcp_prepare.go`、`internal/api/server.go`（位于同级仓库 `harness-studio`）。
