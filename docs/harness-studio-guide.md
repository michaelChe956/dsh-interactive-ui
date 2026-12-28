# Harness Studio 使用手册：接入 `@cadence-aria/dsh-iu-plugin`

本文是 Harness Studio 的标准接入流程。示例统一使用 [`examples/kindergarten/`](../examples/kindergarten/README.md) 的幼儿园单预设案例：**三阶段入园登记 → 入园登记信息查看（只读）→ 家长通知**。该案例只激活**一个**业务预设 `kindergarten_collector`。

> 正式环境和测试环境从 npm registry 安装插件包（`@cadence-aria/dsh-iu-plugin`），不要把 `dsh-interactive-ui` 源码目录 bind mount 进 Studio 容器。Harness Studio 只需要插件包内的 `dist/studio-entry.mjs` 与 `dist/studio-entry.manifest.json`。本地开发/HMR 才允许使用本地构建产物挂载，见 §3.1。

## 1. 前提

- 已具备 Harness Studio 部署环境、运行时 `@deepseek-ai/dsh@0.2.2-rc.3` 和一个可用的模型。可选 `all-in-one` 或配对的 `api` + `runtime`。
- 镜像构建器能访问 npm registry。使用公共发行版**不需要发布权限**。
- 幼儿园案例的三份业务 Skill 和 MCP 来自 [DIU 仓库](../examples/kindergarten/README.md)，不是从 npm 安装；通用 UI Skill 随 npm 包发行。MCP 地址必须从 Studio 服务端可达。
- 管理员需按操作具备 `skill:manage`、`mcp:manage`、`preset:manage` 权限；管理系统级资产另需 `system:manage`。

推荐顺序：按 §3 准备镜像，按 §5–7 配置业务并拿到实际预设 ID，再按 §4 放行、重启，最后按 §8 验收。

不修改 DSH 源码，也不在 Studio 容器里修改插件源码。

## 2. 安装与发布是两件事

**使用者**可直接进入 §3。若要在本地提取通用 UI Skill 并核对 Studio 入口，可在一个空目录执行：

```sh
npm install --omit=dev --ignore-scripts --no-save @cadence-aria/dsh-iu-plugin@0.1.4
node -p "require.resolve('@cadence-aria/dsh-iu-plugin/studio-entry')"
node -p "require('@cadence-aria/dsh-iu-plugin/studio-entry.manifest').sha256"
```

第一个导出解析到 `dist/studio-entry.mjs`，第二个是 `dist/studio-entry.manifest.json`。在这个安装目录下读取 §5 的 Skill 文件，不要到最终 Studio 镜像里找完整的 npm 包。

**只有维护者发布新版本时**才需构建 DIU 源码。使用 Node.js 24 和仓库指定的 pnpm，在 DIU 根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm -r build
pnpm --filter @cadence-aria/dsh-iu-plugin test
(cd packages/dsh-plugin && npm pack --dry-run)
```

公开发行由 [Release npm 工作流](../.github/workflows/release.yml) 负责。维护者在 GitHub Actions 配置对应 scope 的 `NPM_TOKEN`，确认 `packages/dsh-plugin/package.json` 是尚未发布的新版本，推送与之匹配的 `v<版本>` 标签。正式版使用 `latest`，预发布版使用 `next`。不要重新推送已发布的 `v0.1.0`，也不要对同版本同时手工发布。npm 新包可能有传播延迟，先核对 registry，再判断是否需要重跑。

`pnpm run pack:plugin` 是原生 DSH 本地开发用的精简包，不含 Studio bridge，不能代替这里的 npm 发布物。

## 3. Harness Studio 镜像通过 npm 安装插件

`harness-studio/server/Dockerfile.all-in-one` 和 `Dockerfile.runtime` 已提供 `iui-plugin` 构建阶段：

- 默认执行 `npm install @cadence-aria/dsh-iu-plugin@0.1.4`；
- 把包内 `dist/studio-entry.mjs` 复制为镜像中的 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`；
- 把 `dist/studio-entry.manifest.json` 复制到同目录；
- 构建参数可指定同包的其他版本。Dockerfile 仍按 `@cadence-aria/dsh-iu-plugin` 解析导出，不会自动读取开发机的 `.npmrc`。私服认证须在构建阶段单独配置，勿把 token 写入镜像、仓库或构建参数。在包含 `harness-studio/` 的目录执行：

```sh
# 正式/测试环境：从 npm registry 拉取固定版本
make -C harness-studio build-images \
  IMAGE_REGISTRY=registry.example.com/harness-studio \
  IUI_PLUGIN_PACKAGE=@cadence-aria/dsh-iu-plugin@0.1.4

# 使用私有 scoped registry 时，通过 npm/pnpm 的认证配置提供凭据（不要把 token 写进 Dockerfile）
```

正式/测试镜像内不应挂载 `dsh-interactive-ui/packages/dsh-plugin/dist/studio` 源码目录；本地 tarball、本地 HTTP URL 或源码挂载只允许用于本地验证和开发。

### 3.1 本地开发与镜像模式

标准部署使用 Harness Studio 仓库的 Dockerfile、Makefile 和 `deploy/compose`。下面的 `.podman-dev` 脚本、Compose 覆盖文件与 5273 代理是本次验收工作区的本地工具，**两个 Git 仓库都不包含这些文件**，普通使用者可跳到 §4。

如需在自己的本机复现开发模式，在 DIU 工作区完成构建后，将 `packages/dsh-plugin/dist/studio` 只读挂载到运行时容器的 `/opt/harness-studio/dsh-bridge/iui`。将同目录下 `bridge.manifest.json` 的 `version`、`sha256` 同步到服务配置并重建运行时容器。恢复 npm 模式时撤销挂载并换回镜像对应清单。该开关**不提供 Node 插件源码热替换**；修改后要重新构建并加载。Studio Web 渲染器是独立的 `web/vendor/iui` 依赖，仅在更新前端渲染器时才需要同步 tarball、锁文件并重建前端。

仅在带有上述本地工具的工作区根目录执行（`up` 使用已构建的镜像，不负责下载新版本）：

```sh
# 默认 npm 模式：测试/生产语义，容器只用镜像内 npm 安装的插件，不挂载本地插件目录
bash .podman-dev/bin/stack.sh up npm

# 开发模式：加载本地已构建的 bridge
bash .podman-dev/bin/stack.sh up dev

# 也支持环境变量：IUI_PLUGIN_MODE=dev bash .podman-dev/bin/stack.sh up
```

`stack.sh` 在启动前会按当前模式读取 bridge manifest 并同步 `.podman-dev/config/harness-server.yaml` 的 `version`/`sha256`：

- `npm` 模式从镜像内 `/opt/harness-studio/dsh-bridge/iui/studio-entry.manifest.json` 与 `bridge.mjs` 校验后同步；
- `dev` 模式从本地 `dsh-interactive-ui/packages/dsh-plugin/dist/studio/bridge.manifest.json` 与 `bridge.mjs` 校验后同步。

切换模式请用 `stack.sh up dev|npm`（或 `stack.sh switch dev|npm`）；`stack.sh restart` 只重启当前容器，不改变插件挂载模式。这种本地挂载/本地 tarball **不能用于正式环境或测试环境的构建产物**；正式/测试必须使用 registry 中可追溯版本的 `@cadence-aria/dsh-iu-plugin`。

## 4. 配置 Harness Studio 的 IUI bridge

首次装配先完成 §5–7；从 0.1.3 升到 0.1.4 时，先换装包含 0.1.4 的运行时镜像，按新镜像清单同步桥接 `version` 和 `sha256`，再用新镜像重建运行时容器。此次无需更新前端供应包，也无需重新导入 Skill 或重配 MCP 和预设。用 `GET /api/v1/presets` 或 `GET /api/v1/presets/{scope}/{code}/{version}` 取回启用版本的实际 `id`，不要填名称、编码或版本号。以下片段在含运行时的服务实例上生效：将两个占位符替换成实际 ID；示例摘要来自 npm `0.1.4`。

```yaml
runtime:
  dsh:
    bridge_dir: /opt/harness-studio/dsh-bridge
    iui:
      enabled: true
      bridge_entry: /opt/harness-studio/dsh-bridge/iui/bridge.mjs
      version: "0.1.4"
      sha256: "d7e2356cbd061c4d1ef7f9ae755395a583c822dc1e66982899bb02132f923eb9"
      tenant_ids: ["tenant-dev-1"]
      preset_ids: ["<幼儿园预设ID>", "preset-general"]
```

规则：

- `bridge_entry` 必须是绝对路径的普通可读文件，不能是符号链接；
- `sha256` 必须等于文件实际 SHA-256，不匹配时服务拒绝启动；
- `tenant_ids` 与 `preset_ids` 同时命中才为对应会话开放卡片工具；
- `preset_ids` 是**追加**语义：新增业务预设时保留原有的 `preset-general`（通用助手），不要整表替换；
- 在 `all-in-one` / `runtime` 不要设置 `ui.agent_dispatch_enabled: true`。拆分部署时，仅在 API 实例配置 `ui.agent_dispatch_enabled: true`，并保证已放行的 runtime 与之共享 MySQL 和 Redis；否则 Agent 动作无法续接。

## 5. 导入 Skills

进入 Studio 的 Skills 管理页（或 `POST /api/v1/admin/skills/import`），分别导入并启用四份 Skill：

1. **通用 UI Skill**：从已安装 npm 包 `0.1.4` 读取 `node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md`；**导入前先按文件摘要核对内容**，确认拿到的是该 npm 实包里的那一份：
   ```sh
   sha256sum node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md
   ```
   npm `0.1.4` 实包的这个文件摘要为 `158cd35d859199caed8c24ac2afaa0e17a376e41b0df8cc2f89c1c07e21c8f2e`（仓库 `main` 自建插件时摘要不同）。摘要不符时不要导入，先确认包版本与来源；
2. `examples/kindergarten/skills/kindergarten-staged-enrollment/SKILL.md`（三阶段登记）；
3. `examples/kindergarten/skills/kindergarten-enrollment-view/SKILL.md`（只读查看）；
4. `examples/kindergarten/skills/kindergarten-parent-notice/SKILL.md`（家长通知）。

四份文件的 frontmatter 都没有 `version`，导入时须显式传入**新的不可变 `content_version`**：通用 UI `1.0.2`、三阶段登记 `2.0.0`、查看 `1.1.0`、通知 `1.1.0`。已有不同内容的版本绝不覆盖，按 `scope/code/content_version` 新建。JSON 导入的 `content` 使用文件全文，`code` 可取 frontmatter 中的 `name`，`scope_type` 选 `tenant` 或有权限的 `system`。记录响应的 `scope_type`、`code`、`content_version`、`content_hash`，用管理页或 `PUT /api/v1/admin/skills/{scope}/{code}/{version}/status` 启用。

`examples/kindergarten/skills/kindergarten-enrollment/SKILL.md` 是历史单步登记 Skill，新预设不引用它；若旧版本仍处于启用状态，按 §7.3 的清理步骤**仅停用**，不删除业务数据。

## 6. 配置幼儿园测试 MCP

先按[案例说明](../examples/kindergarten/README.md)启动服务。创建连接器用 `POST /api/v1/admin/mcp-connectors`，更新用 `PUT /api/v1/admin/mcp-connectors/{id}` 并携带 `expected_revision`。

本案例**复用已有的 `kindergarten-mcp` 连接器**，不新建：先 `GET /api/v1/admin/mcp-connectors` 取回实际记录与当前 `expected_revision`，再以该 `revision` 完整 `PUT` 更新。更新时保留 `code`、`name`、`description`、`transport`、`endpoint_url`、`auth_mode`、`auth_config`、`is_inject_system_prompt`、`prompt_policy`、`system_prompt_name`、`timeout_seconds`、`status` 与同源地址，只改工具白名单；保留 `static_bearer`，**不传 secret**，令牌继续由凭据管理保管。

| 字段 | 值 |
|---|---|
| `code`、`name` | 沿用已有值，例如 `kindergarten-mcp`、幼儿园测试服务 |
| `transport` | `streamable_http` |
| `endpoint_url` | 沿用已有共享网络地址，例如 `http://kindergarten-mcp:8080/mcp`，不要把宿主机的 `127.0.0.1` 直接填给容器 |
| `auth_mode` | `static_bearer` |
| `secret.token` | 保持不变，不写入 Skill、预设、普通配置或日志；更新请求不传 secret |
| `tool_policy.allowlist` | 精确改为 `["submit_stage", "request_status", "parent_notice_send"]` |

白名单只含这三个工具：登记走 `submit_stage`，查看走 `request_status`，通知走 `parent_notice_send`。**`student_enroll` 不进入新预设**——它属于历史单步登记，服务端仍保留该工具，但不在新预设的工具清单里。

部署优先使用 HTTPS。仅限隔离的本地 HTTP 环境，须显式允许 `security.egress.allow_insecure_http`，私网目的地址只为该服务配置最小的 `allowed_cidrs`。启用后执行 `POST /api/v1/admin/mcp-connectors/{id}/probe`，复核服务发现的三项工具与工作台实际可用的三项一致，记录连接器 `id` 与 `revision`。

## 7. 装配同一个预设

本案例**复用租户 `kindergarten_collector`，发布并启用一个新版本**，不新建第二个业务预设。发布用 `PUT /api/v1/admin/presets/{scope}/{code}`，启用用 `PUT /api/v1/admin/presets/{scope}/{code}/{version}/status`。系统预设只引用系统资产；租户预设可引用其有权使用的资产。

- `required_skills`：通用 UI Skill + 三份幼儿园业务 Skill（三阶段登记、查看、通知），逐个写 `scope_type` / `code` / `content_version`；
- `default_mcp_ids`：沿用上一步的幼儿园 MCP 连接器 ID（不新建连接器）；
- `tool_profile`：`mcp_and_readonly_skill`（默认）；
- `system_prompt`：只写功能入口和工作约束，让模型按实际挂载的 Skill 处理，不要把业务流程写死成服务端路由。

`system_prompt` 应说明三个功能：

1. 三阶段入园登记：遵循 `kindergarten-staged-enrollment`，一次只展示当前阶段，用户确认该阶段后才调用 `submit_stage`；
2. 入园登记信息查看：遵循 `kindergarten-enrollment-view`，只调用 `request_status`，用原登记请求键（阶段 3 的 `request_id`），不重新登记、不发送通知；
3. 家长通知：遵循 `kindergarten-parent-notice`，只有真实登记结果才能进入通知确认和 `parent_notice_send`，通知用独立请求键。

发布后确认租户下**只有一个业务预设**处于启用状态。

### 7.1 准入名单保留通用助手

`runtime.dsh.iui.preset_ids` **追加**新预设的实际 `id`，并**保留 `preset-general`**（通用助手）；`tenant_ids` 保持 `tenant-dev-1`。改完重启 `harness-api`。漏掉白名单会导致工具清单里没有 `ui_present` / `ui_update` / `ui_close`；误删 `preset-general` 会让通用助手失去卡片工具。

### 7.2 保留系统通用助手与数据

不动 system scope 的 preset / skill / connector；不删除任何会话、卡片、登记、通知或 `state.json`。

### 7.3 清理仅停用

按 `scope` / `code` / `content_version` 精确核对，确认未被 `preset-general` 及其他启用预设引用后，**仅停用** tenant 下 `dsh-interactive-ui@1.0.0`、`1.0.1`、`kindergarten-enrollment@1.0.0`、`1.1.0`、`kindergarten-enrollment-view@1.0.0`、`kindergarten-parent-notice@1.0.0`；已停用的 `kindergarten-staged-enrollment@1.0.0` 保持不变，新版本 `2.0.0` 保持启用。不按 code 批量处理。旧配置和镜像保留可回退。

## 8. 幼儿园案例验收

只用合成数据，例如「测试小沐、2022-08-20、小班、测试家长」，出生日期为 `YYYY-MM-DD`。新建会话、选择幼儿园预设 `kindergarten_collector`，在**同一会话**中按下面的顺序验收。

### 8.1 三阶段登记

```text
你好，我想登记一名新生入园小朋友的信息
```

1. **阶段 1**：只出现阶段 1 卡，卡上只有阶段 1 的四个字段；确认前轨迹里**没有** `submit_stage`。
2. 填写阶段 1 字段并确认 → 出现阶段 2 卡，其字段来自返回的 `next_stage.fields[]`。
3. 确认阶段 2 → 出现阶段 3 卡，同样来自返回的 `next_stage`。
4. 确认阶段 3 → 出现回执卡，含真实 `enrollment_id` / `recipient_id`。

阶段 1/2/3 三次 `submit_stage` 的 `request_id` 分别等于对应动作消息的 `operationId`；全程**没有** `student_enroll` 调用。阶段 2、阶段 3 卡只在上一阶段返回 `next_stage` 之后创建，旧卡保留未关闭。

### 8.2 只读查看

```text
请查看刚才的入园登记信息
```

出现只读「入园登记信息查看」卡；调用轨迹里是 `request_status`，用的是**阶段 3 的 `request_id`**；登记与通知记录数不变，没有第二次写入。

### 8.3 家长通知

```text
给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。
```

检查通知确认卡，确认后调用真实 `parent_notice_send`，回执 `delivery=stored_in_local_inbox`；通知使用独立于登记和三个阶段的请求键。

### 8.4 验收对照

- 三张阶段卡 + 回执卡的组件类型并集等于协议 22 类；每张阶段卡支持 inline + fullscreen，可 `expand` / `collapse`；
- 登记：真实 `submit_stage` 三次，返回真实 `enrollment_id` / `recipient_id`；
- 查看：原登记请求键只读查询；不增加登记或通知记录；
- 通知：先生成确认卡，确认后真实 `parent_notice_send`，写入本地 inbox；
- 按验收前后增量核对：`flows` +1、`enrollments` +1、`inbox` +1，既有数据不变；
- 未知结果分支只用原请求键作只读核对，不重发；
- 轨迹与数据库只保存合成测试数据，不包含真实凭据、token 或真实儿童信息。

[0.1.1 双宿主实测结果（历史）](kindergarten-case-test-report.md)：那是**旧单步登记**案例的历史结论——Studio 使用 `MiniMax-M3.1-Flash` 完成三功能，登记卡含 41 个组件、22 类，查看只读，通知仅写本地收件箱；官方 DSH 使用同一 npm 包完成同样三功能。它不代表当前三阶段流程的实测结果，本次三阶段流程在 5273 的真实结果另行记录。升级存量 Studio 前，按其 `docs/config-spec.md` 确认迁移齐备：即使不启用元景模型，缺少 `scene_code` 和 `app_id` 也会导致模型目录请求失败。

## 9. 使用效果（用户视角）

用户不需要输入 JSON，也不需要在聊天框里粘贴机器格式；只需要用自然语言表达业务意图。预期看到的效果：

1. **三阶段幼儿入园登记**
   - 第一轮 Agent 只生成「阶段 1/3 · 幼儿基本信息」卡，不提前展示后续阶段；
   - 卡片支持内联和全屏；本阶段的四个字段可直接编辑，卡上另有实时预检与演示区块；
   - 点击「确认提交阶段 1」后先出现确认面板，列出将发回 Agent 的四个字段值与动作警告；
   - 用户确认后 Agent 才调用真实 MCP 的 `submit_stage`，随后出现阶段 2 卡；依此推进到阶段 3；
   - 阶段 3 确认后保留全部旧卡，并新增「新生入园登记回执」，回执含真实 `enrollment_id`、`recipient_id` 与十二个业务字段。
2. **入园登记信息查看**
   - Agent 使用原登记请求键（阶段 3 的 `request_id`）只读调用 `request_status`；
   - 生成「入园登记信息查看」卡，只提供全屏/返回本地动作，不产生新登记或通知；
   - 若找不到原登记请求键，Agent 应先向用户询问，不能猜测或换用阶段 1、阶段 2 或通知的请求键。
3. **家长通知**
   - 必须先有同一 Agent 上下文中的真实登记结果；
   - 先生成通知确认卡（可编辑正文），用户点击发送并再次确认后，才调用 `parent_notice_send`；
   - 成功回执含真实 `notification_id`、`delivery=stored_in_local_inbox`；测试 MCP 只写本地合成 inbox，不对外投递。

## 10. 前端交互怎么做

Studio 前端对交互卡片的实现位于 `web/src/components/agent/UISurfaceEvent.tsx`，底层使用 `@iui/studio-adapter`（`createStudioHostPort`）和 `@iui/react`（`SurfaceView`）。对接要点：

### 10.1 卡片加载与实时同步

- 历史消息中的 `ui_surface` 事件提供 `surface_id`、`revision`、安全摘要；前端挂载卡片组件时按 `surface_id` 调用 `GET /api/v1/conversations/{id}/ui/surfaces/{surface_id}` 回源公开快照；
- 实时 SSE 的 `ui_created` / `ui_updated` / `ui_closed` / `ui_operation` 只是通知；卡片本体始终以回源快照为准，避免旧事件覆盖新版本；
- 版本低于已见版本时忽略；连接断开或重新聚焦时重新回源；
- `ui_closed` 或 `ui_write_enabled=false` 时退化为只读摘要，不装配可写端口；
- `view.modes` 声明内联/全屏能力，展开和收起仅改变本地显示。整卡还原会先提示，确认后通过 `PATCH` 保存 `resetAll`，不创建 Agent 回合。

### 10.2 Agent 动作与确认

`agent` 类动作（如 `submit`、`send`）必须经过预检和用户确认：

1. 用户点击卡片动作；
2. 保存未提交的草稿，用最新版本调用 `POST .../ui/surfaces/{surface_id}/prepare`，携带 `actionId`、`baseRevision` 和可选的 `input`；
3. 面板展示 `summary`（含 `read` 选出的投影）、`issues`、`warnings` 与到期倒计时。`confirmation_ref` 只供后续请求使用，不给用户展示；
4. 用户确认后，调用 `POST .../ui/surfaces/{surface_id}/actions`，带上同版 `actionId`、`baseRevision`、相同输入、新的 `operationId`，将预检响应的 `confirmation_ref` 作为执行请求的 `confirmationRef`；有警告时提交 `acknowledgedWarningIds`。`Idempotency-Key` 必须等于 `operationId`。缺省字段不要传显式 `null`。
5. 状态通过 `ui_operation` SSE 或 `GET .../operations/{operation_id}` 推进：`pending`、`succeeded`、`partial`、`failed`、`unknown`；
6. 后端将获准投影封装为 `IUI_AGENT_ACTION/1` 文本，作为续接回合送回**同一 Agent**；Agent 读取适用 Skill、调用 MCP 工具，然后用 `ui_present`/`ui_update` 回写结果卡。

### 10.3 文件上传和只读态

- `FileUpload`/`FileList` 走会话材料接口上传/下载；卡片只接收宿主提供的文件引用（`id`、`name`、`mimeType`、`size`），不接触 MCP 工具名或凭据；
- 前端通过 `/auth/me` 的 `features.ui_write_enabled` 判断全局停写开关；停写时写接口 `PATCH`、`prepare`、`actions` 全部拒绝（`ui_readonly`），仅保留读快照和查询操作；
- 凭据与 token 只在宿主请求头/运行时注入，不进入卡片 view/data 或浏览器存储。

## 11. 后端 API 怎么做

服务端路由前缀为 `/api/v1`。浏览器以 `harness-config.json` 的 `apiBase` 为准，本次 5273 代理使用 `/hs-api/v1`，不是另一套后端路由。使用 Bearer JWT 并校验租户、用户和会话归属。JSON 接口返回六字段包络，成功订阅 SSE 则返回 `text/event-stream`。卡片接口基址为：

```text
/api/v1/conversations/{conversation_id}/ui/surfaces/{surface_id}
```

| 方法 | 路径 | 作用与关键参数 |
|---|---|---|
| `POST` | `/api/v1/conversations` | 带 `Idempotency-Key` 和 `preset: {scope_type, code}`，使用当前启用的版本；v16 只是实测环境的版本 |
| `POST` | `/api/v1/conversations/{id}/turns` | 新的 `Idempotency-Key` 和 `text` 用于发起普通用户回合 |
| `GET` | `/api/v1/conversations/{id}/events` | 读取已提交的持久化事件（分页 `after`、`limit`） |
| `GET` | `/api/v1/conversations/{id}/events/stream` | 订阅 SSE 实时事件（含 `ui_created`、`ui_updated`、`ui_closed`、`ui_operation`、工具/回合事件） |
| `GET` | `.../ui/surfaces/{surface_id}` | 读取卡片公开快照：`surfaceId`、`revision`、`status`、`title`、`summary`、`view`、`data`、`actions[]`、`validation`、`receipts`、`tool_outcome` |
| `PATCH` | `.../ui/surfaces/{surface_id}` | 按 `mutationId` 幂等保存差量；`Idempotency-Key` 必须等于 `mutationId`，入参 `baseRevision`、`mutationId`、`changes[]` |
| `POST` | `.../ui/surfaces/{surface_id}/prepare` | 动作预检；入参 `actionId`、`baseRevision`、`input`，返回 `prepare_id`、`summary`、`issues[]`、`warnings[]`、`confirmation_ref` 等，不改卡片版本 |
| `POST` | `.../ui/surfaces/{surface_id}/actions` | 受理动作；必须带与 `operationId` 逐字相同的 `Idempotency-Key`，返回 `202` 与操作记录 |
| `GET` | `.../ui/surfaces/{surface_id}/operations/{operation_id}` | 查询当前操作状态，可能仍为 `pending`；结果未知为 `unknown`，不能按失败处理 |
| `GET` | `/api/v1/conversations/{id}/trajectory` | 查看会话运行轨迹（技能读取、卡片工具调用、MCP 工具调用） |

实现约束：

- 后端持久化卡片快照、锚点、操作和动作回执；`IUI_AGENT_ACTION/1` 只在卡片动作获准后生成；
- 同一卡片有 pending/待对账操作时，其他 `operationId` 返回 `operation_pending`；同一 `operationId` 相同内容重放返回原记录；
- 常见错误码包括 `revision_conflict`、`confirmation_stale`、`validation_blocked`、`operation_pending`、`ui_readonly`、`action_unavailable`、`outcome_unknown`；
- 卡片确认只是放行一次 Agent 回合，不是 MCP 业务授权；业务授权仍由 MCP 服务端/连接器认证与白名单执行。

## 12. API 怎样对上 MCP

本案例的三阶段登记和通知两项写入走以下路径。只读查看由普通对话直接触发 `request_status`，不需要点击确认。`ui_receipt` 的 `succeeded` 只证明续接回合已受理；业务是否成功看 MCP 返回和业务记录。

```text
卡片确认 → 后端受理动作 → 同一 Agent 续接回合 → 适用业务 Skill → Studio MCP connector / relay → 业务 MCP 工具 → ui_present/ui_update 回执
```

对接步骤：

1. **复用 MCP connector**：`transport=streamable_http`，`endpoint_url` 指向 MCP 的 `/mcp`，`auth_mode=static_bearer`，bearer 凭据放在 Studio 加密 secret 里（更新时不回传 secret）；`tool_policy.allowlist` 精确为实际业务工具集合（本案例为 `submit_stage`、`request_status`、`parent_notice_send`）。
2. **绑定到同一个 preset**：preset 的 `default_mcp_ids` 引用 connector ID，`required_skills` 同时引用 UI Skill 与业务 Skills。
3. **打开 IUI bridge 放行**：服务端 YAML 配置 `runtime.dsh.iui.enabled=true`、`bridge_entry` 指向镜像中的 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`、`sha256` 与 manifest 一致，并把租户和 preset 加入 `tenant_ids`/`preset_ids` 放行列表。
4. **运行时工具名**：例如 `mcp__<连接器别名>__submit_stage`。Skill 描述原始工具语义，不固定前缀。模型从本轮可见清单选取实际名称，开发者通过轨迹核对。
5. **写操作幂等**：卡片 `operationId` 决定一次 UI 动作续接；业务 MCP 写操作另带业务 `request_id`（三个阶段各一个、通知另一个，彼此独立）；超时/断连时使用同一 `request_id` 调用 `request_status` 只读核对，不自动重发、不换键。每张阶段卡的 `request_id` 固定为该卡首次提交动作的 `operationId`，待核期间只查不写。

## 13. Skills 编排怎么组织

四份 Skill 的职责边界如下：

| Skill | 负责 | 不负责 |
|---|---|---|
| `dsh-interactive-ui`（随插件发行） | 通用卡片工具 `ui_present`/`ui_update`/`ui_close` 使用约束、动态卡片结构、动作与本地动作语义、严格 JSON 与结果更新规则 | 具体业务字段、业务流程、业务 MCP 工具名 |
| `kindergarten-staged-enrollment`（业务） | 三个阶段的字段与校验、`submit_stage` 参数与 `flow_id` 传递、阶段卡与 22 类分配、请求键固定规则、待核只查不写、`final_receipt` 两种来源 | 发送通知、读取任意登记列表 |
| `kindergarten-enrollment-view`（业务） | 只读 `request_status(request_id)` 查看原登记、两种返回形状、只读查看卡、禁止重新登记/发送 | 任何写入 |
| `kindergarten-parent-notice`（业务） | 基于真实登记结果的通知确认卡、可编辑正文、独立通知请求键、`parent_notice_send` 参数与通知回执 | 猜测登记 ID、外部投递 |

编排原则：

1. **通用规则与业务规则分离**：通用 UI Skill 只教模型怎么用 UI 工具；业务 Skill 教模型收集什么、卡片动作怎么设计、该调用哪个业务 MCP 工具以及失败/未知怎么处理。
2. **System prompt 只做意图入口**：说明三个业务功能、何时先看 Skill、必须用户在确认卡上确认后才调用写工具、禁止猜测 ID/伪造回执；不要把大段固定卡片 JSON 复制进 system prompt，否则会与 Skills 冲突并让能力退化为固定模板。
3. **Studio 侧导入与引用**：把四份 Skill 导入 tenant Skills catalog，各自使用不可变 `content_version`；目标 preset 的 `required_skills` 引用这四份的 `scope_type`/`code`/`content_version`。每轮 Studio 会把引用的 Skills 物化到本次 run 的 `.dsh/skills-run/<run_id>/`，模型通过 `skill` 工具读取。
4. **DSH 原生侧放置**：通用 UI Skill 由插件 runtime 自动注册；三份业务 Skill 放到目标项目 `.dsh/skills/<name>/SKILL.md`；目标 preset 挂载同一个业务 MCP connector。
5. **验收看实际轨迹**：不要只看 catalog 勾选成功；用 `trajectory` 或 DSH 会话日志确认模型实际读取了所需 Skill、看到了对应 MCP 工具别名并调用了正确工具。三阶段流程的会话应读取 `kindergarten-staged-enrollment`、`dsh-interactive-ui`、`kindergarten-enrollment-view`、`kindergarten-parent-notice` 四份，并按 `submit_stage` → `request_status` → `parent_notice_send` 的顺序调用。

## 14. 本地模式的验收边界

§3.1 的开关验证了 `dev` 有本地挂载、`npm` 无本地挂载，两种模式均校验清单并在 5273 启动。三项真实业务验收在 `npm` 模式进行。

## 15. 常见问题

| 现象 | 检查 |
|---|---|
| 服务启动失败，提示摘要不匹配 | 确认镜像使用了正确的 npm 版本，按 `dist/studio-entry.manifest.json` 更新 `version` 和 `sha256` |
| API 说 `action_unavailable` | 确认不是拆分 API 模式的配对问题，检查 `ui.agent_dispatch_enabled` |
| 模型看不到 UI 工具 | 检查 `runtime.dsh.iui.enabled`、`tenant_ids`、`preset_ids` 和 bridge 文件 |
| 模型看不到 MCP 工具 | 检查 connector 健康/探活、`tool_policy` 和 preset 的 `default_mcp_ids` |
| 模型找不到 Skill | 检查预设 `required_skills` 的版本与启用状态，并以运行时的实际 Skill 名字为准 |
| 模型生成非法 `ui_present` JSON 或字段层级错误 | 宿主会严格拒绝，不会生成卡片或产生业务写入；让模型按 Skill/工具描述和错误反馈重试，不要放宽解析、修补参数或改 DSH 源码。2026-12-25 测试中真实模型曾因 `actions` 层级或 `Text` 写权限被拒绝后自动重试成功 |
| 卡片只读或写接口返回 `ui_readonly` | 检查服务端 `ui.write_enabled` 或 `/auth/me` 的 `features.ui_write_enabled`；停写时只允许查看，清除开关后恢复 |
| `operation_pending` | 同一卡片已有待执行/待对账动作；按 `operationId` 查询原操作，不要换号重试 |
| 切换 dev/npm 后启动失败 | 检查当前模式对应 manifest 的 `version`/`sha256` 是否与 `.podman-dev/config/harness-server.yaml` 一致；先构建镜像或本地插件，再执行 `stack.sh up dev|npm` |
