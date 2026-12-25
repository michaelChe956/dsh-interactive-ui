# Harness Studio 使用手册：接入 `@cadence-aria/dsh-iu-plugin`

本文是 Harness Studio 的标准接入流程。示例统一使用 [`examples/kindergarten/`](../examples/kindergarten/README.md) 的幼儿园三功能案例：**幼儿入园登记（全组件卡片）→ 入园登记信息查看（只读）→ 家长通知**。

> 正式环境和测试环境从 npm registry 安装插件包（`@cadence-aria/dsh-iu-plugin`），不要把 `dsh-interactive-ui` 源码目录 bind mount 进 Studio 容器。Harness Studio 只需要插件包内的 `dist/studio-entry.mjs` 与 `dist/studio-entry.manifest.json`。本地开发/HMR 才允许使用本地构建产物挂载，见 §3.1。

## 1. 前提

- Harness Studio 服务端（`all-in-one` 或 `runtime` 模式），DSH 运行时为 `@deepseek-ai/dsh@0.2.2-rc.3`。
- Node.js ≥ 24，用于构建和发布插件 npm 包。
- 一个可访问的 npm registry（公共 npm、公司私有 registry 或本地 npm tarball 均可）。
- 幼儿园案例 MCP 已启动；本文用 `http://kindergarten-mcp:8080/mcp` 或本地等价地址作为示例。

不修改 DSH 源码，也不在 Studio 容器里修改插件源码。

## 2. 构建并发布 npm 包

在 `dsh-interactive-ui` 仓库执行：

```sh
cd dsh-interactive-ui
pnpm install --frozen-lockfile
pnpm -r build

cd packages/dsh-plugin
npm pack --pack-destination /tmp/iui-npm
```

产物是 `cadence-aria-dsh-iu-plugin-0.1.0.tgz`，其中包含：

```text
dist/studio-entry.mjs
dist/studio-entry.manifest.json
dist/index.js
dist/client.js
cordis.patch.yml
skills/dsh-interactive-ui/SKILL.md
```

**正式环境和测试环境必须发布到 npm registry，再由镜像构建拉取固定版本：**

```sh
# 公共 npm 第一次发布 scoped 包通常需要 --access public
npm publish --access public
# 或发布到公司私有 registry：npm publish --registry <registry-url>
```

发布前确认 `packages/dsh-plugin/package.json` 的 `version`、包名和 registry 权限；发布新版本时同步更新镜像里的 `IUI_PLUGIN_PACKAGE` 以及 Harness Studio 配置中的 `version`、`sha256`。仓库本身不保存 npm token。

仓库已提供与 `cadence-aria` 相同的 GitHub Actions 发布流程 `.github/workflows/release.yml`：

1. 在 GitHub 仓库 `Settings → Secrets and variables → Actions` 新建 `NPM_TOKEN`，值使用有目标 scope 发布权限的 npm token（不要提交到仓库）；
2. 确认 `@cadence-aria/dsh-iu-plugin` 的 `@cadence-aria` scope 归你的 npm 账号/组织所有；若不属于，需要先调整包名到自有 scope 并同步修改镜像和手册；
3. 发布版本必须与 `packages/dsh-plugin/package.json` 的 `version` 一致，然后推送 tag：

```sh
git tag v0.1.0
git push origin v0.1.0
```

工作流会执行 `pnpm install --frozen-lockfile`、`pnpm -r build`、插件测试、`npm pack --dry-run`，最后执行 `npm publish --access public`；预发布版本（版本含 `-`）自动使用 `next` dist-tag，正式版本使用 `latest`。发布后再由 Harness Studio 的 `make build-images` / Docker 构建从 registry 拉取。

本地验证 npm 包可以独立安装（仅用于本地验证，不作为正式/测试环境构建来源）：

```sh
npm install --prefix /tmp/iui-install /tmp/iui-npm/cadence-aria-dsh-iu-plugin-0.1.0.tgz
node -p "require.resolve('/tmp/iui-install/node_modules/@cadence-aria/dsh-iu-plugin/studio-entry')"
```

## 3. Harness Studio 镜像通过 npm 安装插件

`harness-studio/server/Dockerfile.all-in-one` 和 `Dockerfile.runtime` 已提供 `iui-plugin` 构建阶段：

- 默认执行 `npm install @cadence-aria/dsh-iu-plugin@0.1.0`；
- 把包内 `dist/studio-entry.mjs` 复制为镜像中的 `/opt/harness-studio/dsh-bridge/iui/bridge.mjs`；
- 把 `dist/studio-entry.manifest.json` 复制到同目录；
- 可通过构建参数覆盖包规格（例如私有 registry 包或不同版本）；本地 tarball 仅用于本地验证：

```sh
# 正式/测试环境：从 npm registry 拉取固定版本
make -C harness-studio build-images \
  IMAGE_REGISTRY=registry.example.com/harness-studio \
  IUI_PLUGIN_PACKAGE=@cadence-aria/dsh-iu-plugin@0.1.0

# 使用私有 scoped registry 时，通过 npm/pnpm 的认证配置提供凭据（不要把 token 写进 Dockerfile）
```

正式/测试镜像内不应挂载 `dsh-interactive-ui/packages/dsh-plugin/dist/studio` 源码目录；本地 tarball、本地 HTTP URL 或源码挂载只允许用于本地验证和开发。

### 3.1 本地开发 HMR 专用方式

本地开发需要改插件代码并立即看效果时，可以不重建镜像：

- 保持 `packages/dsh-plugin` 构建输出更新（如 `node scripts/build-studio.mjs` / `pnpm --filter @cadence-aria/dsh-iu-plugin build`）；
- 仅在本地开发 compose 中把 `packages/dsh-plugin/dist/studio` 只读挂载到 `/opt/harness-studio/dsh-bridge/iui`；
- 或把本地 `npm pack` 的 tarball 作为本地开发依赖安装。

配套的 `.podman-dev` 本地栈（工作区根目录）已经拆成两个模式，通过一个开关切换：

```sh
# 默认 npm 模式：测试/生产语义，容器只用镜像内 npm 安装的插件，不挂载本地插件目录
bash .podman-dev/bin/stack.sh up npm

# 本地开发/HMR 模式：额外加载 compose.dev.yaml，挂载本地 packages/dsh-plugin/dist/studio
bash .podman-dev/bin/stack.sh up dev

# 也支持环境变量：IUI_PLUGIN_MODE=dev bash .podman-dev/bin/stack.sh up
```

`stack.sh` 在启动前会按当前模式读取 bridge manifest 并同步 `.podman-dev/config/harness-server.yaml` 的 `version`/`sha256`：

- `npm` 模式从镜像内 `/opt/harness-studio/dsh-bridge/iui/studio-entry.manifest.json` 与 `bridge.mjs` 校验后同步；
- `dev` 模式从本地 `dsh-interactive-ui/packages/dsh-plugin/dist/studio/bridge.manifest.json` 与 `bridge.mjs` 校验后同步。

切换模式请用 `stack.sh up dev|npm`（或 `stack.sh switch dev|npm`）；`stack.sh restart` 只重启当前容器，不改变插件挂载模式。这种本地挂载/本地 tarball **不能用于正式环境或测试环境的构建产物**；正式/测试必须使用 registry 中可追溯版本的 `@cadence-aria/dsh-iu-plugin`。

## 4. 配置 Harness Studio 的 IUI bridge

在 Harness Studio 服务端 YAML 中启用（示例中的摘要取自 npm 包 `dist/studio-entry.manifest.json`，版本变化必须同步）：

```yaml
runtime:
  dsh:
    bridge_dir: /opt/harness-studio/dsh-bridge
    iui:
      enabled: true
      bridge_entry: /opt/harness-studio/dsh-bridge/iui/bridge.mjs
      version: "0.1.0"
      sha256: "ae52dfb7b1ef82c171638344a3aef517451a5d54426ea73167e0b189b58e0376"
      tenant_ids:
        - tenant-dev-1
      preset_ids:
        - preset-general
        - preset_203fa8ee5fb42481c8ffd50c
```

规则：

- `bridge_entry` 必须是绝对路径的普通可读文件，不能是符号链接；
- `sha256` 必须等于文件实际 SHA-256，不匹配时服务拒绝启动；
- `tenant_ids` 与 `preset_ids` 同时命中才为对应会话开放卡片工具；
- `all-in-one` / `runtime` 模式不需要设置 `ui.agent_dispatch_enabled`；只有拆分部署的 `api` 模式在配对运行时 consumer 时才设置它。

## 5. 导入 Skills

进入 Studio 的 Skills 管理页（或 `POST /api/v1/admin/skills/import`），分别导入并启用四份 Skill：

1. **通用 UI Skill**：从已安装 npm 包读取 `node_modules/@cadence-aria/dsh-iu-plugin/skills/dsh-interactive-ui/SKILL.md`；
2. `examples/kindergarten/skills/kindergarten-enrollment/SKILL.md`；
3. `examples/kindergarten/skills/kindergarten-enrollment-view/SKILL.md`；
4. `examples/kindergarten/skills/kindergarten-parent-notice/SKILL.md`。

每份 Skill 使用独立的不可变 `content_version`；不要原地覆盖已发布版本。记录导入响应中的 `scope_type`、`code`、`content_version`、`content_hash`，并确认目标 Agent 实际读取到了对应版本。

## 6. 配置幼儿园测试 MCP

示例 MCP 的启动方式见 [`examples/kindergarten/README.md`](../examples/kindergarten/README.md)。在 Studio 创建或更新一个连接器：

| 字段 | 值 |
|---|---|
| `transport` | `streamable_http` |
| `endpoint_url` | `http://kindergarten-mcp:8080/mcp`（本地按实际地址替换） |
| `auth_mode` | `static_bearer` |
| secret | bearer token 放在 Studio 加密凭据中，不写入 Skill、preset、普通配置或日志 |
| `tool_policy.allowlist` | `student_enroll`、`request_status`、`parent_notice_send` |

启用后执行探活，记录连接器实际 `id` 与 `revision`。模型看到的 MCP 工具名可能是连接器前缀别名；执行前以实际工具清单和调用轨迹为准，不要假定 catalog code 就是模型工具名。

## 7. 装配同一个预设

在目标 preset 中保持三者在同一 scope：

- `required_skills`：通用 UI Skill + 三份幼儿园业务 Skill；
- `default_mcp_ids`：上一步的幼儿园 MCP 连接器 ID；
- `tool_profile`：`mcp_and_readonly_skill`（默认）；
- `system_prompt`：只写功能入口和工作约束，让模型按实际挂载的 Skill 处理，不要把业务流程写死成服务端路由。

`system_prompt` 应说明三个功能：

1. 幼儿入园登记：遵循 `kindergarten-enrollment`，首张卡覆盖全部 22 类组件，确认后才调用 `student_enroll`；
2. 入园登记信息查看：遵循 `kindergarten-enrollment-view`，只调用 `request_status`，不重新登记、不发送通知；
3. 家长通知：遵循 `kindergarten-parent-notice`，只有真实登记结果才能进入通知确认和 `parent_notice_send`。

## 8. 幼儿园案例验收

在 Studio 中新建会话，选择幼儿园预设，然后依次发送：

```text
你好，我想登记一名新生入园小朋友的信息
```

填写并确认全组件登记卡 → 检查真实登记回执；然后在同一会话发送：

```text
请查看刚才的入园登记信息
```

检查只读「入园登记信息查看」卡，确认调用轨迹里是 `request_status`，没有第二次 `student_enroll`；再发送：

```text
给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。
```

检查通知确认卡，确认后调用真实 `parent_notice_send`，并得到通知回执。

验收对照：

- 登记卡：41 个组件、22 类组件、支持 inline + fullscreen；
- 登记：真实 `student_enroll`，返回真实 `enrollment_id` / `recipient_id`；
- 查看：原登记 `request_id` 只读查询；不增加登记或通知记录；
- 通知：先生成确认卡，确认后真实 `parent_notice_send`，写入本地 inbox；
- 轨迹与数据库只保存合成测试数据，不包含真实凭据、token 或真实儿童信息。

本次 2026-12-25 的 npm 模式实测结果见 [`kindergarten-case-test-report.md`](kindergarten-case-test-report.md)：Studio 使用 `MiniMax-M3.1-Flash` 完成三功能，登记卡 41 组件/22 类，查看只读，通知仅写本地 inbox；官方 DSH 使用同一 npm 包完成同样三功能。

## 9. 使用效果（用户视角）

用户不需要输入 JSON，也不需要在聊天框里粘贴机器格式；只需要用自然语言表达业务意图。预期看到的效果：

1. **幼儿入园登记**
   - 第一轮 Agent 生成「新生入园信息登记 · 全组件登记卡」；
   - 卡片支持内联和全屏；四个顶层字段 `child_name`、`birth_date`、`class_name`、`guardian_name` 可直接编辑；
   - 点击「确认提交」后先出现确认面板，列出将发回 Agent 的字段值与动作警告；
   - 用户确认后 Agent 才调用真实 MCP 的 `student_enroll`，生成保留原卡并新增「新生入园登记回执」，回执含真实 `enrollment_id`、`recipient_id`。
2. **入园登记信息查看**
   - Agent 使用原登记 `request_id` 只读调用 `request_status`；
   - 生成「入园登记信息查看」卡，只提供全屏/返回本地动作，不产生新登记或通知；
   - 若找不到原登记 `request_id`，Agent 应先向用户询问，不能猜测或换用通知请求键。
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
- `view.modes` 决定内联/全屏能力；`expand`、`collapse`、`reset` 是纯浏览器本地动作，不调用 Go API、不发 HTTP、不唤醒 Agent 回合。

### 10.2 Agent 动作与确认

`agent` 类动作（如 `submit`、`send`）必须经过预检和用户确认：

1. 用户点击卡片动作；
2. 前端调用 `POST .../ui/surfaces/{surface_id}/prepare`，携带 `actionId`、`baseRevision`、`input`；
3. 展示确认面板：服务端返回的 `summary`、`issues`、`warnings`、`confirmation_ref` 与过期时间；同时显示将发回的字段投影（由动作的 `read` 白名单决定，不是整张卡片数据）；
4. 用户确认（如有警告需勾选确认）后，调用 `POST .../ui/surfaces/{surface_id}/actions`，请求体包含 `operationId`、`actionId`、`baseRevision`、`input`、`confirmationRef`、`acknowledgedWarningIds`，请求头 `Idempotency-Key` 必须与 `operationId` 逐字相同；
5. 状态通过 `ui_operation` SSE 或 `GET .../operations/{operation_id}` 推进：`pending`、`succeeded`、`partial`、`failed`、`unknown`；
6. 后端将获准投影封装为 `IUI_AGENT_ACTION/1` 文本，作为续接回合送回**同一 Agent**；Agent 读取适用 Skill、调用 MCP 工具，然后用 `ui_present`/`ui_update` 回写结果卡。

### 10.3 文件上传和只读态

- `FileUpload`/`FileList` 走会话材料接口上传/下载；卡片只接收宿主提供的文件引用（`id`、`name`、`mimeType`、`size`），不接触 MCP 工具名或凭据；
- 前端通过 `/auth/me` 的 `features.ui_write_enabled` 判断全局停写开关；停写时写接口 `PATCH`、`prepare`、`actions` 全部拒绝（`ui_readonly`），仅保留读快照和查询操作；
- 凭据与 token 只在宿主请求头/运行时注入，不进入卡片 view/data 或浏览器存储。

## 11. 后端 API 怎么做

Harness Studio 的统一入口为 `/api/v1`（本地 5273 代理前缀可以是 `/hs-api/v1`）。会话、回合、事件和交互卡片接口都使用 Bearer JWT、租户/用户归属校验与六字段响应包络。卡片接口基址为：

```text
/api/v1/conversations/{conversation_id}/ui/surfaces/{surface_id}
```

| 方法 | 路径 | 作用与关键参数 |
|---|---|---|
| `POST` | `/api/v1/conversations` | 创建会话；选择预设后继承模型、Skills 与 MCP；本期测试预设版本 `kindergarten_collector` v16 |
| `POST` | `/api/v1/conversations/{id}/turns` | 发送普通用户消息；启动 Agent 回合 |
| `GET` | `/api/v1/conversations/{id}/events` | 读取已提交的持久化事件（分页 `after`、`limit`） |
| `GET` | `/api/v1/conversations/{id}/events/stream` | 订阅 SSE 实时事件（含 `ui_created`、`ui_updated`、`ui_closed`、`ui_operation`、工具/回合事件） |
| `GET` | `.../ui/surfaces/{surface_id}` | 读取卡片公开快照：`surfaceId`、`revision`、`status`、`title`、`summary`、`view`、`data`、`actions[]`、`validation`、`receipts`、`tool_outcome` |
| `PATCH` | `.../ui/surfaces/{surface_id}` | 按 `mutationId` 幂等保存差量；必须带 `Idempotency-Key`，入参 `baseRevision`、`mutationId`、`changes[]` |
| `POST` | `.../ui/surfaces/{surface_id}/prepare` | 动作预检；入参 `actionId`、`baseRevision`、`input`，返回 `prepare_id`、`summary`、`issues[]`、`warnings[]`、`confirmation_ref` 等，不改卡片版本 |
| `POST` | `.../ui/surfaces/{surface_id}/actions` | 受理动作；必须带与 `operationId` 逐字相同的 `Idempotency-Key`，返回 `202` 与操作记录 |
| `GET` | `.../ui/surfaces/{surface_id}/operations/{operation_id}` | 查询动作终态；未知返回 `unknown`，不能按失败处理 |
| `GET` | `/api/v1/conversations/{id}/trajectory` | 查看会话运行轨迹（技能读取、卡片工具调用、MCP 工具调用） |

实现约束：

- 后端持久化卡片快照、锚点、操作和动作回执；`IUI_AGENT_ACTION/1` 只在卡片动作获准后生成；
- 同一卡片有 pending/待对账操作时，其他 `operationId` 返回 `operation_pending`；同一 `operationId` 相同内容重放返回原记录；
- 常见错误码包括 `revision_conflict`、`confirmation_stale`、`validation_blocked`、`operation_pending`、`ui_readonly`、`action_unavailable`、`outcome_unknown`；
- 卡片确认只是放行一次 Agent 回合，不是 MCP 业务授权；业务授权仍由 MCP 服务端/连接器认证与白名单执行。

## 12. API 怎样对上 MCP

Studio 中唯一合法业务访问路径是：

```text
卡片确认 → 后端受理动作 → 同一 Agent 续接回合 → 适用业务 Skill → Studio MCP connector / relay → 业务 MCP 工具 → ui_present/ui_update 回执
```

对接步骤：

1. **创建 MCP connector**：`transport=streamable_http`，`endpoint_url` 指向 MCP 的 `/mcp`，`auth_mode=static_bearer`，bearer 凭据放入 Studio 加密 secret；设置 `tool_policy.allowlist` 为实际业务工具集合（本案例为 `student_enroll`、`parent_notice_send`、`request_status`）。
2. **绑定到同一个 preset**：preset 的 `default_mcp_ids` 引用 connector ID，`required_skills` 同时引用 UI Skill 与业务 Skills。
3. **打开 IUI bridge 放行**：服务端 YAML 配置 `runtime.dsh.iui.enabled=true`、`bridge_entry` 指向镜像安装的 `studio-entry.mjs`（通常复制为 `bridge.mjs`）、`sha256` 与 manifest 一致，并把租户和 preset 加入 `tenant_ids`/`preset_ids` 放行列表。
4. **运行时工具命名**：Studio 会为 MCP 原始工具加连接器前缀。本次实际模型看到的是 `mcp__kindergarten-mcp_2f2df8__student_enroll`、`...__request_status`、`...__parent_notice_send`；Skill 不能硬编码前缀，只应描述原始业务工具语义，模型按当前可见工具清单选择；如需确认，查看会话 `trajectory`。
5. **写操作幂等**：卡片 `operationId` 决定一次 UI 动作续接；业务 MCP 写操作另带业务 `request_id`（登记、通知各自独立）；超时/断连时使用同一 `request_id` 调用 `request_status` 只读核对，不自动重发、不换键。

## 13. Skills 编排怎么组织

四份 Skill 的职责边界如下：

| Skill | 负责 | 不负责 |
|---|---|---|
| `dsh-interactive-ui`（随插件发行） | 通用卡片工具 `ui_present`/`ui_update`/`ui_close` 使用约束、动态卡片结构、动作与本地动作语义、严格 JSON 与结果更新规则 | 具体业务字段、业务流程、业务 MCP 工具名 |
| `kindergarten-enrollment`（业务） | 登记字段、全组件 22 类组件覆盖要求、登记确认动作、`student_enroll` 五个参数、成功/拒绝/未知处理与登记回执 | 发送通知、读取任意登记列表 |
| `kindergarten-enrollment-view`（业务） | 只读 `request_status(request_id)` 查看原登记、只读查看卡、禁止重新登记/发送 | 任何写入 |
| `kindergarten-parent-notice`（业务） | 基于真实登记结果的通知确认卡、可编辑正文、`parent_notice_send` 参数与通知回执 | 猜测登记 ID、外部投递 |

编排原则：

1. **通用规则与业务规则分离**：通用 UI Skill 只教模型怎么用 UI 工具；业务 Skill 教模型收集什么、卡片动作怎么设计、该调用哪个业务 MCP 工具以及失败/未知怎么处理。
2. **System prompt 只做意图入口**：说明三个业务功能、何时先看 Skill、必须用户在确认卡上确认后才调用写工具、禁止猜测 ID/伪造回执；不要把大段固定卡片 JSON 复制进 system prompt，否则会与 Skills 冲突并让能力退化为固定模板。
3. **Studio 侧导入与引用**：把四份 Skill 导入 tenant Skills catalog，各自使用不可变 `content_version`；目标 preset 的 `required_skills` 引用这四份的 `scope_type`/`code`/`content_version`。每轮 Studio 会把引用的 Skills 物化到本次 run 的 `.dsh/skills-run/<run_id>/`，模型通过 `skill` 工具读取。
4. **DSH 原生侧放置**：通用 UI Skill 由插件 runtime 自动注册；三份业务 Skill 放到目标项目 `.dsh/skills/<name>/SKILL.md`；目标 preset 挂载同一个业务 MCP connector。
5. **验收看实际轨迹**：不要只看 catalog 勾选成功；用 `trajectory` 或 DSH 会话日志确认模型实际读取了所需 Skill、看到了对应 MCP 工具别名并调用了正确工具。本次 Studio 会话读取了 `kindergarten-enrollment`、`dsh-interactive-ui`、`kindergarten-enrollment-view`、`kindergarten-parent-notice`；DSH 会话也读取了同样四份。

## 14. 本地开发机模式切换（实现记录）

- 默认 `npm` 模式：镜像构建时从 npm registry 安装 `@cadence-aria/dsh-iu-plugin@0.1.0`；运行时容器不挂载本地插件目录，适合测试/生产语义；
- `dev` 模式：通过 `.podman-dev/compose.dev.yaml` 挂载本地 `dsh-interactive-ui/packages/dsh-plugin/dist/studio` 到 `/opt/harness-studio/dsh-bridge/iui:ro`，用于本地改动后快速验证；
- 两种模式的切换命令和摘要同步见 §3.1；实测 `stack.sh up dev` 后容器挂载列表包含 `/opt/harness-studio/dsh-bridge/iui`，`stack.sh up npm` 后该挂载消失，5273 和 `14051/healthz` 均正常；
- 本地 `dist/studio/bridge.mjs` 必须由 `packages/dsh-plugin` 重新构建生成；`stack.sh` 会先校验本地文件与 manifest 的 `version`/`sha256` 一致，再同步配置。配置不一致时服务拒绝启动，不能通过跳过校验绕过。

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
