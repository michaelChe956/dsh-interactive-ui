# 幼儿园交互 UI 案例：单预设三阶段登记（非核心示例）

本目录是一个**端到端业务案例**，不是 `dsh-interactive-ui` 核心协议、共享核心、React 渲染器或 DSH 插件源码的一部分。核心包不依赖本目录，核心构建与发布也不包含这里的内容。

它是本仓库**唯一可部署的单预设业务案例**：一个租户预设 `kindergarten_collector`，一个业务 MCP 连接器 `kindergarten-mcp`，四份 Skill（随包通用 UI Skill + 三份业务 Skill），一条业务流程——**三阶段登记 → 只读查看 → 家长通知**。

> 另有 [`examples/kindergarten-staged/`](../kindergarten-staged/README.md) 的 Node 教学示例，它演示同一种「分阶段动态表单」机制，但字段契约不同（它返回 `next_stage.schema`，本目录的 Go 服务返回 `next_stage.fields[]`），两者不要混用。部署到 Studio / DSH 的走本目录。

案例演示如何把通用 UI 插件与三份业务 Skills、一个测试 MCP 服务组合到同一个 Agent：

1. **三阶段入园登记**：一次只展示当前阶段字段，用户确认后调用 `submit_stage`；阶段 3 返回 `final_receipt` 后生成回执卡。
2. **入园登记信息查看**：只读调用 `request_status(request_id)`，读取原登记记录并生成只读查看卡，不重新登记。
3. **家长通知**：先有真实登记结果，用户确认通知卡后调用 `parent_notice_send`，写入本地测试 inbox 并展示回执。

## 目录

```text
examples/kindergarten/
├── skills/
│   ├── kindergarten-staged-enrollment/SKILL.md   # 三阶段登记（2.0.0）
│   ├── kindergarten-enrollment-view/SKILL.md     # 只读查看（1.1.0）
│   ├── kindergarten-parent-notice/SKILL.md       # 家长通知（1.1.0）
│   └── kindergarten-enrollment/SKILL.md          # 历史单步登记 Skill，见「历史说明」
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

## 三阶段字段

| 阶段 | 字段 | JSON 类型 | 卡片输入组件 | 校验 |
|---|---|---|---|---|
| 1 · 幼儿基本信息 | `child_name` | string | `TextInput` | 去首尾空白后非空 |
| | `birth_date` | string | `DateInput` | `YYYY-MM-DD` |
| | `gender` | string | `Choice` | 枚举 `男` / `女` |
| | `class_name` | string | `Choice` | 枚举 `小班` / `中班` / `大班` |
| 2 · 监护人信息 | `guardian_name` | string | `TextInput` | 去首尾空白后非空 |
| | `guardian_relation` | string | `Choice` | 枚举 `父亲` / `母亲` / `其他监护人` |
| | `guardian_phone` | string | `TextInput` | 去首尾空白后非空，**保持 string**，不得转数字 |
| | `siblings_count` | number | `NumberInput` | JSON 非负整数，拒绝数字字符串 |
| 3 · 健康与接送信息 | `allergy_note` | string | `TextInput` | 去首尾空白后非空 |
| | `health_note` | string | `TextInput` | 去首尾空白后非空 |
| | `pickup_person` | string | `TextInput` | 去首尾空白后非空 |
| | `meal_preference` | string | `Choice` | 枚举 `普通餐` / `素食` / `清真餐` |

阶段 1 与阶段 2 合并覆盖了旧单步登记的四个必填字段（`child_name`、`birth_date`、`class_name`、`guardian_name`），因此登记、查看和通知三条链路互相兼容。

`siblings_count` 的数值语义是「非负整数」：`1`、`1.0`、`1e0` 是同一个计数，`-0` 按 `0` 处理；`-1`、`1.5`、带引号的 `"1"` 一律拒绝。字符串字段里的电话号码即使全是数字也保持字符串。

## `submit_stage` 契约

| 参数 | 类型 | 说明 |
|---|---|---|
| `request_id` | string | 幂等键，必填 |
| `stage` | integer | 1 / 2 / 3 |
| `flow_id` | string | 阶段 2、3 必填；阶段 1 **必须省略** |
| `fields` | object | 恰好包含当前阶段的四个字段名，不多不少 |

阶段 1 的调用：

```json
{"request_id":"op_example_stage1","stage":1,"fields":{"child_name":"测试小沐","birth_date":"2022-08-20","gender":"女","class_name":"小班"}}
```

阶段 1、2 成功返回：

```json
{
  "flow_id": "flow_…",
  "stage": 1,
  "status": "in_progress",
  "summary": "阶段 1 已受理，共 4 个字段；请继续填写下一阶段。",
  "next_stage": {
    "stage": 2,
    "title": "阶段 2/3 · 监护人信息",
    "summary": "阶段 2 需要填写监护人信息共 4 个字段。",
    "submit_label": "确认并提交阶段 2",
    "fields": [
      {"name": "guardian_name", "title": "监护人姓名", "type": "string", "input": "text"},
      {"name": "guardian_relation", "title": "与幼儿关系", "type": "string", "input": "choice", "options": [{"value": "父亲", "label": "父亲"}, {"value": "母亲", "label": "母亲"}, {"value": "其他监护人", "label": "其他监护人"}]},
      {"name": "guardian_phone", "title": "联系电话", "type": "string", "input": "text"},
      {"name": "siblings_count", "title": "兄弟姐妹数量", "type": "number", "input": "number"}
    ],
    "defaults": {"guardian_name": "林海", "guardian_relation": "父亲", "guardian_phone": "138-0000-0000", "siblings_count": 1},
    "read_paths": ["/stage2/guardian_name", "/stage2/guardian_relation", "/stage2/guardian_phone", "/stage2/siblings_count"]
  }
}
```

**下一阶段来自 `next_stage.fields[]` 与 `next_stage.read_paths`，不是 `next_stage.schema`。** `fields[]` 给出字段名、标题、类型与输入方式（`text` / `choice` / `number`），`read_paths` 给出卡片动作的 `read` 路径；`defaults` 是本阶段的示例初值。Skill 必须逐字使用返回值，不得自行改写字段标题、选项或默认值。

阶段 3 成功返回：

```json
{
  "flow_id": "flow_…",
  "stage": 3,
  "status": "completed",
  "summary": "阶段 3 已受理，登记已完成。",
  "next_stage": null,
  "final_receipt": {
    "receipt_id": "receipt_…",
    "flow_id": "flow_…",
    "enrollment_id": "enr_…",
    "recipient_id": "guardian_enr_…",
    "request_id": "<阶段 3 的 request_id>",
    "status": "completed",
    "completed_stages": 3,
    "completed_fields": 12,
    "child_name": "…", "birth_date": "…", "gender": "…", "class_name": "…",
    "guardian_name": "…", "guardian_relation": "…", "guardian_phone": "…", "siblings_count": 1,
    "allergy_note": "…", "health_note": "…", "pickup_person": "…", "meal_preference": "…"
  }
}
```

`final_receipt` 含 12 个业务字段、流程号、登记编号、收件人、原登记请求键、阶段数与字段数。阶段 3 的 `request_id` 就是**原登记请求键**，查看时用它查 `request_status`。

### 失败文案

失败统一返回 `{"error":"<文案>"}` 且 `isError: true`，不引入错误码；文案固定，便于 Skill 与测试断言：

| 场景 | 文案 |
|---|---|
| `stage` 非 1/2/3 | `stage must be 1, 2, or 3` |
| `request_id` 为空 | `request_id is required` |
| 阶段 2/3 缺 `flow_id` | `flow_id is required for stage 2 and 3` |
| 阶段 1 传了 `flow_id` | `flow_id must be omitted for stage 1` |
| `flow_id` 不存在 | `flow_id is not found` |
| 流程已完成 | `flow is already completed` |
| 跳阶段 / 重复阶段 | `stage is out of order; expected stage N` |
| 字段集合不符 | `fields must contain exactly <keys> for stage N` |
| 类型不符 | `field <name> must be a string` / `must be a number` |
| 枚举不符 | `field <name> must be one of <options>` |
| 日期格式不符 | `birth_date must use YYYY-MM-DD` |
| 同键异载荷 / 异工具 | `request_id is already owned by a different request` |
| 未落库查询 | `request_id not found or not owned` |

**任何失败都不改写状态**：阶段记录、登记记录和通知记录在失败时保持原样。

### 幂等与请求键

- 同一个 `request_id` + 同一载荷重放，返回已落库的原结果，不重复写入。
- 同一个 `request_id` 换载荷或换工具，返回 `request_id is already owned by a different request`。
- `request_status` 只接收 `request_id`；未落库或不属于本服务身份与 namespace 的键返回 `request_id not found or not owned`。

### 请求键的来源（Skill 侧约定）

- **每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`。** 同一张卡在待核期间只认这一个键：用户再次点同一张卡的提交按钮时，新消息里的 `operationId` 不作为新的 `request_id`，否则阶段 1 会新建一条流程与一条登记。
- **待核期间只查不写**：结果未知时只用原 `request_id` 调 `request_status` 核对，不重发、不换键、不跳步。
- **查看用阶段 3 的请求键**：三阶段登记的原登记请求键是阶段 3 的 `request_id`（即 `final_receipt.request_id`）；阶段 1、阶段 2 的请求键都不是原登记请求键，`enrollment_id` 与 `recipient_id` 也不能冒充。
- **通知用独立请求键**：另生成一个新的、不透明 `request_id`，与登记的请求键以及阶段 1/2/3 的请求键都不同。
- **`final_receipt` 有两个来源**：阶段 3 直接返回的 `final_receipt`，或用同一 `request_id` 调 `request_status` 查到的含 `final_receipt` 的结果。两者同等对待。

### 阶段 3 的附件

阶段 3 卡上的 `FileUpload` **不声明 `actionId`**，只是一块附件展示区：卡片本身不接收文件，也不搬运字节。附件只经宿主授权的**会话材料入口**上传，宿主把用户已上传的文件引用写回 `/uploads` 后卡片才显示新条目。收到任何非 `submit_stage_N` 的动作都不调用业务工具、不建新卡。

## 三个功能的 MCP 对应关系

| 功能 | MCP 工具 | 写入/只读 | 说明 |
|---|---|---|---|
| 三阶段入园登记 | `submit_stage` | 写入 | 参数为 `request_id`、`stage`、`fields`，阶段 2/3 另带 `flow_id`；用户确认当前阶段卡片前不得调用 |
| 入园登记信息查看 | `request_status` | 只读 | 参数只有 `request_id`，用原登记请求键（阶段 3 的 `request_id`）；同一工具也可用通知的原请求键核对通知状态 |
| 家长通知 | `parent_notice_send` | 写入 | 传入通知独立的 `request_id`、登记结果的 `enrollment_id` 和 `recipient_id`，以及经用户确认的非空 `body` |

服务端还保留 `student_enroll`（历史单步登记），**新预设的白名单不包含它**，`student_enroll` 不进入新预设的工具清单。

`request_status` 的返回有两种形状，查看 Skill 两种都要支持：有三阶段登记时结果里有 `final_receipt` 对象（登记编号、收件人、原登记请求键与十二个业务字段都在里面）；旧落库记录的结果顶层直接带 `enrollment_id`、`recipient_id`、`child_name` 等字段。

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

本机 MCP 地址为 `http://127.0.0.1:18080/mcp`，鉴权使用 `Authorization: Bearer <token>`。登记、流程、通知和请求记录写在 `$HOME/.local/share/diu-kindergarten/state.json`；这是完整的本地测试数据，不要提交到 Git。健康检查不等于已获工具调用权限。

容器部署时，在 DIU 仓库根目录构建镜像：

```sh
docker build -t kindergarten-mcp:example examples/kindergarten/mcp
```

运行容器时向 UID/GID `10003:10003` 提供可读的只读凭据文件 `/run/secrets/kindergarten_mcp_token` 和可写的持久目录 `/var/lib/kindergarten-mcp`。默认监听容器内 `8080`。把服务接到宿主可访问的网络，再用实际服务地址（例如 `http://kindergarten-mcp:8080/mcp`），不要把容器里的 `127.0.0.1` 当成宿主机。

## 接入 Harness Studio

1. 启动本例 MCP 服务，确认健康检查返回 `{"status":"ok"}`；
2. **复用已有的 `kindergarten-mcp` 连接器**：先 `GET /api/v1/admin/mcp-connectors` 取实际记录，再以当前 `expected_revision` 完整 `PUT` 更新，把 `tool_policy.allowlist` 精确改为 `["submit_stage", "request_status", "parent_notice_send"]`（不含 `student_enroll`），保留同源、`static_bearer` 与凭据管理里的令牌，不在文档或请求体里回传 secret；更新后探活复核这三个工具；
3. 在 Skills 目录导入并启用四份 Skill，每份使用**独立的不可变 `content_version`**：
   - 通用 UI Skill：随 npm 包 `@cadence-aria/dsh-iu-plugin@0.1.3` 的 `skills/dsh-interactive-ui/SKILL.md`，导入前用文件摘要核对内容；
   - `kindergarten-staged-enrollment`（三阶段登记）；
   - `kindergarten-enrollment-view`（只读查看）；
   - `kindergarten-parent-notice`（家长通知）；
4. **复用租户 `kindergarten_collector`**，发布并启用一个新版本：`required_skills` 引用上面四份，`default_mcp_ids` 引用第 2 步的连接器，`tool_profile` 用 `mcp_and_readonly_skill`，提示词只写功能入口与确认约束，不硬编码卡片；
5. **准入名单同时保留通用助手**：把新预设的实际 `id` 追加到 `runtime.dsh.iui.preset_ids`，并**保留 `preset-general`**；`tenant_ids` 保持 `tenant-dev-1`；改完重启 `harness-api`。漏掉白名单会导致工具清单里没有 `ui_present` / `ui_update` / `ui_close`；
6. 用该预设新建会话，按下面的顺序验证。

验收顺序（只用合成数据，例如「测试小沐、2022-08-20、小班、测试家长」）：

```text
你好，我想登记一名新生入园小朋友的信息
```

1. **阶段 1**：只出现阶段 1 卡，确认前轨迹里没有 `submit_stage`；
2. **阶段 2**：确认阶段 1 后出现阶段 2 卡，字段来自 `next_stage.fields[]`；
3. **阶段 3**：确认阶段 2 后出现阶段 3 卡；
4. **回执**：确认阶段 3 后出现回执卡，含真实 `enrollment_id` / `recipient_id`；
5. **查看**：在同一会话发送 `请查看刚才的入园登记信息`，出现只读查看卡，登记与通知记录数不变；
6. **通知**：发送 `给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。`，确认后真实 `parent_notice_send`，回执 `delivery=stored_in_local_inbox`。

Harness Studio 不安装 DSH Web profile。插件通过运行时配置中的 `runtime.dsh.iui.bridge_entry` 指向镜像中的 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`（来自 npm 包 `dist/studio-entry.mjs`），并写入每会话的 Cordis patch；Skills 由 Studio 每轮物化到该次运行的 `skills-run` 只读目录；MCP 连接器经 Studio relay 以 `/r/mcp/<connector_id>` 挂入受管 ACP 会话。详细字段和加载链路见根目录 `README.md` §3。

## 接入 DSH 原生 Web

- 按根目录 `README.md` §2 先安装通用 UI 插件包并核对随包通用 UI Skill；
- 把三份业务 Skill 放到目标项目根的可发现目录（例如 `.dsh/skills/<name>/SKILL.md`）；
- 在目标 preset 的 `config.plugins` 增加指向本 MCP 服务的 `@deepseek-ai/dsh-mcp-client` 行（本案例可用 `streamable-http`），不要把业务 MCP 当成 profile 全局插件。

## 历史说明

- **2026-12-25 双宿主实测（历史）**：使用已发布的 `@cadence-aria/dsh-iu-plugin@0.1.1` 在**旧单步登记**案例上完成真实模型 + 真实 MCP 测试（合成数据）：Harness Studio 生成 41 组件 / 22 类全组件登记卡，确认后真实调用 `student_enroll`，再以原 `request_id` 只读调用 `request_status`，最后确认并真实调用 `parent_notice_send`；官方 DSH 原生 Web 在隔离 profile 中完成同样三功能。这是 **0.1.1 单步登记的历史结论**，不代表当前三阶段流程的实测结果。完整环境、卡片数量、工具轨迹与观测见 [`docs/kindergarten-case-test-report.md`](../../docs/kindergarten-case-test-report.md)。
- `skills/kindergarten-enrollment/` 是那次历史单步登记用的 Skill（走 `student_enroll`）。新预设不再引用它；它的存在只用于对照旧行为。
- 当前三阶段流程在 5273 的真实实测结果另行记录，不在此页改写历史结论。

## 边界与注意

- 本目录是合成测试案例，不是生产业务实现；MCP 的授权、幂等、持久化逻辑仅用于本地测试。
- 不要把真实 token、真实儿童或真实监护人信息提交到本目录或任何测试会话。
- `request_status` 的只读查询同样需要有效 bearer，并受服务身份、namespace 和 `request_id` 所有权约束。
- 核心插件/Skill 的变更与本案例分开维护；本案例不改变 `packages/protocol`、`packages/core`、`packages/react`、`packages/dsh-plugin` 的契约。
