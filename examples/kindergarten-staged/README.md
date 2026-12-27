# 幼儿园三阶段信息收集示例（非核心示例）

本目录是一个端到端高级功能示例，不是 `dsh-interactive-ui` 核心协议、共享核心、React 渲染器或 DSH 插件源码的一部分。核心包不依赖本目录，核心构建与发布也不包含这里的内容。

它演示**分阶段动态表单**如何与幼儿信息收集结合：每阶段只展示当前字段，用户确认后调用业务 MCP `submit_stage`，下一阶段的字段由上一阶段 MCP 返回的 `next_stage` 决定，直到取得真实 `final_receipt` 才生成回执。

所有姓名、电话、日期和编号都是合成测试数据，不得填入真实儿童、监护人或生产数据。

## 三阶段流程

| 阶段 | 当前阶段字段 | 用户确认后的调用 | MCP 返回 |
| --- | --- | --- | --- |
| 阶段 1 · 幼儿基本信息 | `child_name`（string）、`birth_date`（string，`YYYY-MM-DD`）、`gender`（string，枚举）、`class_name`（string） | `submit_stage({ stage: 1, request_id, fields })` | `flow_id` + 阶段 2 的 `next_stage`（schema/defaults/read_paths/submit_label） |
| 阶段 2 · 监护人信息 | `guardian_name`（string）、`guardian_relation`（string，枚举）、`guardian_phone`（string）、`siblings_count`（number） | `submit_stage({ flow_id, stage: 2, request_id, fields })` | 阶段 3 的 `next_stage` |
| 阶段 3 · 健康与接送信息 | `allergy_note`（string）、`health_note`（string）、`pickup_person`（string）、`meal_preference`（string，枚举） | `submit_stage({ flow_id, stage: 3, request_id, fields })` | `final_receipt`（`flow_id`、`enrollment_id`、`completed_stages=3`、`completed_fields=12`） |

关键约束：

- 阶段 1 调用不传 `flow_id`，由 MCP 创建流程并返回；阶段 2-3 必须带同一个 `flow_id`。
- `request_id` 使用卡片确认消息 `IUI_AGENT_ACTION/1` 中的 `operationId`；同一请求键重放返回相同结果，不同载荷返回 `IDEMPOTENCY_CONFLICT`。
- 字段必须符合当前阶段 schema：`siblings_count` 是 JSON 数字，纯数字账号/电话等业务字符串必须保持 string。
- 不允许跳过阶段；阶段 3 返回 `final_receipt` 前不能生成成功回执。

## 目录

```text
examples/kindergarten-staged/
├── README.md
├── skills/
│   └── kindergarten-staged-enrollment/
│       └── SKILL.md
└── mcp/
    ├── server.mjs
    ├── server.test.mjs
    └── Dockerfile
```

- `skills/kindergarten-staged-enrollment/SKILL.md`：业务 Skill，告诉 Agent 何时建卡、如何读取 MCP 的 `next_stage`、如何调用 `submit_stage`。
- `mcp/server.mjs`：零依赖 Node MCP 服务（streamable HTTP），实现 `submit_stage`、`stage_status` 和本地合成状态文件。
- `mcp/server.test.mjs`：自动化测试，覆盖三阶段流程、幂等、乱序、类型冲突和 `stage_status`。

## 1. 运行并验证 MCP 示例

需要 Node.js 24 或更高版本（与仓库要求一致）。服务默认监听 `127.0.0.1:18082`，把状态写入本地文件：

```sh
cd dsh-interactive-ui
mkdir -p "$HOME/.local/share/diu-kindergarten-staged"
KG_STAGE_HOST=127.0.0.1 \
KG_STAGE_PORT=18082 \
KG_STAGE_STORE_PATH="$HOME/.local/share/diu-kindergarten-staged/state.json" \
  node examples/kindergarten-staged/mcp/server.mjs
```

健康检查：`curl -s http://127.0.0.1:18082/healthz` 返回 `{"status":"ok"}`。MCP 地址为 `http://127.0.0.1:18082/mcp`。

运行示例自测：

```sh
node --test examples/kindergarten-staged/mcp/server.test.mjs
```

状态文件只保存合成数据，`flows` 记录各阶段字段，`requests` 记录幂等请求，`enrollments` 记录完成后的登记。不要在重启时清空正在验证的状态文件。

可选鉴权：设置 `KG_STAGE_TOKEN_FILE=/绝对路径/只读token文件` 后，服务要求 `Authorization: Bearer <token>`；不设置时适合仅监听回环地址的本地演示。不要把 token 写进 Skill、卡片 JSON、日志或 Git。

### 用容器运行

```sh
podman build -t kindergarten-staged-mcp:example examples/kindergarten-staged/mcp
podman run --rm -p 127.0.0.1:18082:18082 \
  -v "$HOME/.local/share/diu-kindergarten-staged:/data:Z" \
  kindergarten-staged-mcp:example
```

容器内默认监听 `0.0.0.0:18082`，状态写到 `/data/state.json`。放进 Harness Studio 的容器网络时，使用运行时能访问的地址（例如 `http://kindergarten-staged-mcp:18082/mcp`），并确保服务端出站策略放行该地址；不要把容器内 `127.0.0.1` 当作宿主机地址。

## 2. 接入 Harness Studio

1. 在 Skills 管理中导入两份 Skill（`scope_type=tenant`）：
   - 通用 UI Skill：`packages/dsh-plugin/skills/dsh-interactive-ui/SKILL.md`，例如 `dsh-interactive-ui@1.0.1`；
   - 业务 Skill：`examples/kindergarten-staged/skills/kindergarten-staged-enrollment/SKILL.md`，例如 `kindergarten-staged-enrollment@1.0.0`。
2. 在 MCP 连接器管理中创建连接器：
   - `transport`: `streamable_http`
   - `endpoint_url`: 例如 `http://kindergarten-staged-mcp:18082/mcp`（本地宿主机地址则按实际网络配置）
   - `auth_mode`: 本地演示 `none`；启用 token 时配置 `static_bearer`
   - `tool_policy.allowlist`: `["submit_stage", "stage_status"]`
3. 创建启用租户预设，填写：
   - `required_skills`：引用上面的两份 Skill；
   - `default_mcp_ids`：引用刚创建的连接器；
   - `tool_profile`: `mcp_and_readonly_skill`；
   - `system_prompt`：要求模型读取当前会话的 `kindergarten-staged-enrollment` 与 `dsh-interactive-ui`，每阶段只展示当前卡片，用户确认后才调用 `submit_stage`。
4. **把新预设 ID 加入 `runtime.dsh.iui.preset_ids` 白名单**。在 5273 本地开发栈中对应 `.podman-dev/config/harness-server.yaml` 的 `runtime.dsh.iui.preset_ids`；生产环境对应部署配置。修改后重启 `harness-api`。如果漏掉这一步，模型能看到 MCP 与 Skill，但工具清单里没有 `ui_present` / `ui_update` / `ui_close`，只能退回 `ask_user_question` 等工具。
5. 使用该预设创建会话，发送：

   > 开始幼儿信息分阶段收集。请严格按 kindergarten-staged-enrollment 技能执行：先只用 ui_present 展示阶段 1 的幼儿基本信息卡片，等我在卡片上确认后才调用业务 MCP submit_stage。不要提前调用 submit_stage，不要一次性展示阶段 2 或阶段 3。

6. 依次点击每张卡片的按钮并确认，然后核对结果：
   - 第 1 阶段确认后只出现阶段 2 卡片，且字段来自 MCP 的 `next_stage`；
   - 第 2 阶段确认后只出现阶段 3 卡片；
   - 第 3 阶段确认后出现只读 `Receipt` 回执，包含真实 `flow_id` 与 `enrollment_id`；
   - 执行轨迹中 3 次 `submit_stage` 的 `request_id` 分别等于对应卡片动作的 `operationId`。

## 3. 接入官方 DSH 原生 Web

- 按仓库根 `README.md` 在 Web profile 安装 `@cadence-aria/dsh-iu-plugin`，通用 UI Skill 会随插件登记；
- 把 `examples/kindergarten-staged/skills/kindergarten-staged-enrollment/SKILL.md` 放到项目根 `.dsh/skills/kindergarten-staged-enrollment/SKILL.md`；
- 在目标预设的 `config.plugins` 添加 `@deepseek-ai/dsh-mcp-client` 行，指向 MCP 地址，并把 token（如启用）保存在受信凭据文件中；
- 新建会话，使用上面的提示词开始三阶段流程。原生 DSH 没有 Studio 的 `runtime.dsh.iui.preset_ids` 白名单配置，但同样要确认目标 Agent 能看到 `ui_present` 与业务 MCP 工具。

## 4. 对照真实后端 API

`mcp/server.mjs` 是本地合成适配器：`submit_stage` 校验当前阶段后写入本地 `state.json`，阶段 3 成功后生成合成 `enrollment_id`。接入真实业务时，在 `submitStage` 的持久化位置调用你们后端 API（继续使用 `flow_id` 和 `request_id` 做幂等），并把后端返回的真实编号填入 `final_receipt`。不要把真实凭据放进 Skill 或卡片；MCP 服务端负责权限、租户和外部 API 调用。

关于 value → 卡片数据 → `IUI_AGENT_ACTION/1` → MCP → 后端 API 的完整链路、三种代码块（JSON / Skill / Prompt）的分工，见 GitBook [高级功能：分阶段动态表单](../../readmes/advanced.md)。

## 边界与注意

- 这是合成测试案例，不包含生产认证、租户隔离或真实医疗/儿童信息保护逻辑；
- 不要把真实儿童、监护人信息或生产凭据放入示例或测试会话；
- 三阶段示例与现有单卡 `examples/kindergarten/` 相互独立；后者的一次性 `student_enroll` 仍然有效，不要强行把单次登记伪装成分阶段调用。
