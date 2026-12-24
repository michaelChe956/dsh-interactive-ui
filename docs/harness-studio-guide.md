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
- 仅在本地开发 compose 中把 `packages/dsh-plugin/dist/studio` 只读挂载到 `/opt/harness-studio/dsh-bridge/iui`（仓库当前 `.podman-dev/compose.yaml` 的本地开发栈就是这种模式）；
- 或把本地 `npm pack` 的 tarball 作为本地开发依赖安装。

这种本地挂载/本地 tarball **不能用于正式环境或测试环境的构建产物**；正式/测试必须使用 registry 中可追溯版本的 `@cadence-aria/dsh-iu-plugin`。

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

## 9. 常见问题

| 现象 | 检查 |
|---|---|
| 服务启动失败，提示摘要不匹配 | 确认镜像使用了正确的 npm 版本，按 `dist/studio-entry.manifest.json` 更新 `version` 和 `sha256` |
| API 说 `action_unavailable` | 确认不是拆分 API 模式的配对问题，检查 `ui.agent_dispatch_enabled` |
| 模型看不到 UI 工具 | 检查 `runtime.dsh.iui.enabled`、`tenant_ids`、`preset_ids` 和 bridge 文件 |
| 模型看不到 MCP 工具 | 检查 connector 健康/探活、`tool_policy` 和 preset 的 `default_mcp_ids` |
| 模型找不到 Skill | 检查预设 `required_skills` 的版本与启用状态，并以运行时的实际 Skill 名字为准 |
| 模型生成非法 `ui_present` JSON | DSH 会严格拒绝，不会生成卡片；让模型按 Skill/工具描述重试，不要放宽解析或自动修补参数 |
