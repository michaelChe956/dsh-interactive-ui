# 幼儿园交互 UI 案例（非核心示例）

本目录是一个**端到端业务案例**，不是 `dsh-interactive-ui` 核心协议、共享核心、React 渲染器或 DSH 插件源码的一部分。核心包不依赖本目录，核心构建与发布也不包含这里的内容。

需要由业务 MCP 返回下一阶段字段的三阶段版本时，见 [examples/kindergarten-staged](../kindergarten-staged/README.md)。

案例演示如何把通用 UI 插件与三份业务 Skills、一个测试 MCP 服务组合到同一个 Agent：

1. **幼儿入园登记**：首张动态卡片覆盖全部 22 类 IUI 组件和全屏核对；用户确认后调用 `student_enroll`。
2. **入园登记信息查看**：只读调用 `request_status(request_id)`，读取原登记记录并生成只读查看卡，不重新登记。
3. **家长通知**：先有真实登记结果，用户确认通知卡后调用 `parent_notice_send`，写入本地测试 inbox 并展示回执。

## 目录

```text
examples/kindergarten/
├── skills/
│   ├── kindergarten-enrollment/SKILL.md
│   ├── kindergarten-enrollment-view/SKILL.md
│   └── kindergarten-parent-notice/SKILL.md
└── mcp/
    ├── main.go
    ├── store.go
    ├── mcp_test.go
    ├── Dockerfile
    ├── go.mod
    └── go.sum
```

- `skills/`：业务 Skills，只有 `SKILL.md`；通用 UI Skill 仍由仓库核心的 `packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md` 提供。
- `mcp/`：独立的本地合成测试 MCP 服务（Go，streamable HTTP），不是生产服务，也不依赖 DSH 或 Harness Studio 源码。

## 三个功能的 MCP 对应关系

| 功能 | MCP 工具 | 写入/只读 | 说明 |
|---|---|---|---|
| 幼儿入园登记 | `student_enroll` | 写入 | 参数为 `request_id`、`child_name`、`birth_date`、`class_name`、`guardian_name`；用户确认卡片前不得调用 |
| 入园登记信息查看 | `request_status` | 只读 | 参数只有 `request_id`，查看登记时用登记的原请求键；同一工具也可用通知的原请求键核对通知状态 |
| 家长通知 | `parent_notice_send` | 写入 | 传入通知独立的 `request_id`、登记结果的 `enrollment_id` 和 `recipient_id`，以及经用户确认的非空 `body` |

当前查看功能依赖原登记 `request_id`：同一会话中可以直接查看；跨会话时，请从 `student_enroll` 的真实工具结果保存并提供原登记 `request_id`，不要用 `enrollment_id`、通知请求键或未经核实的 UI 操作号替代。如果以后需要按 `enrollment_id` 查询或列出登记记录，需要在这个 MCP 示例中新增只读工具，并同步更新 Studio connector 的工具策略。

完整装配步骤见仓库手册：

- [Harness Studio 标准使用手册](../../docs/harness-studio-guide.md)：镜像通过 npm 安装 `@cadence-aria/dsh-iu-plugin` 后的配置和验收。
- [官方 DSH 原生使用手册](../../docs/dsh-guide.md)：原生 Web profile 中通过 `dsh plugin add` 安装 npm 包后的配置和验收。

## 运行示例 MCP

本机示例需要 Go 1.24 或更高版本和 OpenSSL。只使用合成资料。以下从 DIU 仓库根目录执行；服务在前台运行，另开终端启动 DSH。第一次运行生成凭据，之后复用同一目录。服务自行初始化状态文件，不要在重启时清空它。

```sh
(
  set -eu
  umask 077
  dir="$HOME/.local/share/diu-kindergarten"
  mkdir -p "$dir"
  if [ ! -e "$dir/token" ]; then openssl rand -hex 32 > "$dir/token"; fi
  test -s "$dir/token"
  cd examples/kindergarten/mcp
  KGMCP_TOKEN_FILE="$dir/token" KGMCP_STORE_PATH="$dir/state.json" \
    KGMCP_LISTEN_ADDR=127.0.0.1:18080 go run .
)
```

健康检查：

```sh
curl -s http://127.0.0.1:18080/healthz
```

本机 MCP 地址为 `http://127.0.0.1:18080/mcp`，鉴权使用 `Authorization: Bearer <token>`。登记、通知和请求记录写在 `$HOME/.local/share/diu-kindergarten/state.json`；这是完整的本地测试数据，不要提交到 Git。健康检查不等于已获工具调用权限。

容器部署时，在 DIU 仓库根目录构建镜像：

```sh
docker build -t kindergarten-mcp:example examples/kindergarten/mcp
```

运行容器时向 UID/GID `10003:10003` 提供可读的只读凭据文件 `/run/secrets/kindergarten_mcp_token` 和可写的持久目录 `/var/lib/kindergarten-mcp`。默认监听容器内 `8080`。把服务接到宿主可访问的网络，再用实际服务地址（例如 `http://kindergarten-mcp:8080/mcp`），不要把容器里的 `127.0.0.1` 当成宿主机。

## 接入 Harness Studio

1. 启动本例 MCP 服务，确认 `GET /healthz` 返回 `{"status":"ok"}`；
2. 在 Studio 管理中创建/更新一个 `streamable_http` 类型的 MCP connector，指向本服务的 `/mcp`，配置 bearer 凭据，并将工具白名单设置为：
   `student_enroll`、`parent_notice_send`、`request_status`；
3. 在 Skills catalog 中导入通用 UI Skill（`packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md`）以及本目录三份业务 Skill；每份使用独立的不可变 `content_version`；
4. 在同一个 preset 的 `required_skills` 中引用四份 Skill，在 `default_mcp_ids` 中引用这个 connector；
5. 用该 preset 新建会话，按下面的顺序验证：
   - `你好，我想登记一名新生入园小朋友的信息`
   - 确认全组件登记卡后，在同一个会话发送 `请查看刚才的入园登记信息`
   - 看到只读查看卡后无需确认，直接，发送 `给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。`，再确认通知卡。

Harness Studio 不安装 DSH Web profile。插件通过运行时配置中的 `runtime.dsh.iui.bridge_entry` 指向 镜像中的 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`（来自 npm 包 `dist/studio-entry.mjs`），并写入每会话的 Cordis patch；Skills 由 Studio 每轮物化到该次运行的 `skills-run` 只读目录；MCP 连接器经 Studio relay 以 `/r/mcp/<connector_id>` 挂入受管 ACP 会话。详细字段和加载链路见根目录 `README.md` §3。

## 接入 DSH 原生 Web

- 按根目录 `README.md` §2 先安装通用 UI 插件包并核对随包通用 UI Skill；
- 把三份业务 Skill 放到目标项目根的可发现目录（例如 `.dsh/skills/<name>/SKILL.md`）；
- 在目标 preset 的 `config.plugins` 增加指向本 MCP 服务的 `@deepseek-ai/dsh-mcp-client` 行（本案例可用 `streamable-http`），不要把业务 MCP 当成 profile 全局插件。

## 2026-12-25 双宿主实测结果

使用已发布的 `@cadence-aria/dsh-iu-plugin@0.1.1` 在本案例上完成真实模型 + 真实 MCP 测试（合成数据）：

- **Harness Studio（5273，npm 插件）**：模型 `MiniMax-M3.1-Flash`；生成 41 组件/22 类全组件登记卡，确认后真实调用 `student_enroll`，再以原 `request_id` 只读调用 `request_status`，最后确认并真实调用 `parent_notice_send`；查看不增加业务记录，通知只写入本地合成 inbox；
- **官方 DSH 原生 Web（`0.2.2-rc.3`，npm 插件安装到隔离 profile）**：模型 DeepSeek Flash；同一会话读取三份业务 Skill + 通用 UI Skill，完成同样的登记、只读查看、通知三功能；未修改 DSH 源码。

完整测试环境、卡片数量、工具轨迹与观测见 [`docs/kindergarten-case-test-report.md`](../../docs/kindergarten-case-test-report.md)。

## 边界与注意

- 本目录是合成测试案例，不是生产业务实现；MCP 的授权、幂等、持久化逻辑仅用于本地测试。
- 不要把真实 token、真实儿童或真实监护人信息提交到本目录或任何测试会话。
- `request_status` 的只读查询同样需要有效 bearer，并受服务身份、namespace 和 `request_id` 所有权约束。
- 核心插件/Skill 的变更与本案例分开维护；本案例不改变 `packages/protocol`、`packages/core`、`packages/react`、`packages/dsh-plugin` 的契约。
