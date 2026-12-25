# 幼儿园案例双宿主测试报告（2026-12-25）

本报告记录 `@cadence-aria/dsh-iu-plugin@0.1.0` 发布到 npm 后，使用 `examples/kindergarten/` 在 Harness Studio 和官方 DSH 原生 Web 中完成的真实三功能测试。测试数据全部为本地合成数据；不包含真实儿童/监护人信息、API 密钥或 MCP bearer token。

**版本边界**：本报告对应已发布的 npm `0.1.0`。合入 `main` 时追加的原生会话恢复对账与预检超限重试修复不包含在该发布物中。

## 1. 被测发布物

| 项 | 值 |
|---|---|
| npm 包 | `@cadence-aria/dsh-iu-plugin@0.1.0` |
| registry | `https://registry.npmjs.org/` |
| registry shasum | `76e9804328ffff8d5832f6de2369f45e18da5d50` |
| 下载 tarball SHA-256 | `4051167c8794cb59fd5d85a39f21c58b34ef48e73aeeef095d2c1a66824898ff` |
| `dist/studio-entry.mjs` SHA-256 | `ae52dfb7b1ef82c171638344a3aef517451a5d54426ea73167e0b189b58e0376` |
| `dist/index.js`（DSH 原生插件入口）SHA-256 | `4e30221703fdebc1b025fa0db74e9a4e9af8ce7442607792545b46904ac726a7` |
| 通用 UI Skill | 包内 `skills/dsh-interactive-ui/SKILL.md`，SHA-256 `cc8af14ae7400255c6e51638e67985696ba676322d1e848092dbb011b4f0e09b` |

发布通过 GitHub Actions `Release npm` 完成。首次发布时 npm 对新包有传播延迟，发布后的即时 `npm view` 曾返回 404；数分钟后 registry 可见并验证可下载。工作流的发布后校验已改为最多 5 分钟重试。

## 2. Harness Studio 测试

### 2.1 环境与装配

- 本地验收入口为 5273，Studio 以 `all-in-one` 模式运行，健康检查通过。
- 服务端通过 `server/Dockerfile.all-in-one` 的 npm 安装阶段获取 `@cadence-aria/dsh-iu-plugin@0.1.0`。本次构建仅替换了最终阶段的 Debian 软件源，未替换插件来源。
- 容器未挂载本地插件目录；从镜像中读取的 bridge 摘要与 npm 清单一致。
- 切换脚本验证：`dev` 模式下容器增加本地 `dsh-interactive-ui/packages/dsh-plugin/dist/studio` 挂载；`npm` 模式下该挂载不存在。两种模式均可正常启动服务并通过摘要校验。 三项业务实测使用 `npm` 模式；`dev` 只核对了启动、挂载和摘要。Studio Web 使用独立的 `web/vendor/iui` 渲染包。
- 预设 `kindergarten_collector` v16：模型 `tenant/MiniMax-M3.1-Flash`；`required_skills` 为 `dsh-interactive-ui@1.0.1`、`kindergarten-enrollment@1.1.0`、`kindergarten-parent-notice@1.0.0`、`kindergarten-enrollment-view@1.0.0`；`default_mcp_ids` 引用本次测试的幼儿园连接器。
- 连接器：`http://kindergarten-mcp:8080/mcp`，`streamable_http`，健康状态 `healthy`，白名单为 `student_enroll`、`parent_notice_send`、`request_status`。

### 2.2 实测结果

同一会话使用预设 v16，5 个 run 全部 `completed`。

| 功能 | 用户操作 | 实际工具调用 | 结果 |
|---|---|---|---|
| 幼儿入园登记 | 发送“你好，我想登记一名新生入园小朋友的信息” → 点击登记卡“确认提交”→ 勾选警告并确认执行 | `skill(kindergarten-enrollment)`、`skill(dsh-interactive-ui)`、`…__student_enroll`、`ui_present` | 生成全组件登记卡（41 个组件、22 类组件、`inline + fullscreen`）；真实 MCP 返回 `enrollment_id` 与 `recipient_id`；生成「新生入园登记回执」卡 |
| 入园登记信息查看 | 发送“请查看刚才的入园登记信息” | `skill(kindergarten-enrollment-view)`、`…__request_status`、`ui_present` | 生成只读「入园登记信息查看」卡（13 个组件、10 类组件，仅 `expand/collapse` 本地动作）；未调用登记/通知工具 |
| 家长通知 | 发送“给刚登记孩子的家长发一条入园提醒，先生成通知确认卡片，不要直接发送。” → 点击“确认发送通知”→ 勾选警告并确认执行 | `skill(kindergarten-parent-notice)`、`ui_present`、`…__parent_notice_send` | 先生成通知确认卡，确认后调用真实 `parent_notice_send`；返回 `notification_id`、`delivery=stored_in_local_inbox` 并生成通知回执卡 |

本次会话实际创建 5 张卡片：

| 序号 | 标题 | 组件数 | 类型数 | 动作 |
|---|---|---:|---:|---|
| 1 | 新生入园信息登记 · 全组件登记卡 | 41 | 22 | expand/collapse（local）、submit/upload（agent，prepare=required） |
| 2 | 新生入园登记回执 | 3 | 3 | 无 |
| 3 | 入园登记信息查看 | 13 | 10 | expand/collapse（local） |
| 4 | 家长入园提醒 · 通知确认卡 | 12 | 10 | expand/collapse（local）、send（agent，prepare=required） |
| 5 | 家长通知发送回执 | 5 | 4 | 无 |

MCP 持久状态与只读验证：

- 查看操作前后：`requests=15`、`enrollments=9`、`inbox=6`（完全不变）。
- 通知发送后：`requests=16`、`enrollments=9`、`inbox=7`（仅通知正向写入 +1）。
- 登记卡确认产生了真实登记记录；最终状态累计为 `requests=18`、`enrollments=10`、`inbox=8`（包含随后 DSH 测试的 1 次登记和 1 次通知）。
- 会话事件中 `submit` 与 `send` 均有 `ui_receipt` `succeeded` 记录。 这证明续接回合已受理，业务结果另以 MCP 返回及上述持久记录验证。

### 2.3 观测

- 查看阶段模型曾 3 次把 `actions` 放到 `view` 之外，被 Studio 协议校验拒绝；model 按错误反馈修正后成功创建查看卡。期间只调用了只读 `request_status`，未产生业务写入。
- 表中 Studio 工具用 `…__` 省略连接器前缀。实际调用必须使用当前回合的完整工具名，不要照抄某个环境生成的别名。

## 3. 官方 DSH 原生 Web 测试

### 3.1 环境与装配

- 官方运行时：`@deepseek-ai/dsh@0.2.2-rc.3`，未修改任何 DSH 源码、子包或编译产物。
- 隔离 `DSH_HOME` 通过 `dsh --profile npm-e2e --from-default-profile web` 创建 Web profile；随后执行：

```sh
dsh plugin --profile npm-e2e add @cadence-aria/dsh-iu-plugin@0.1.0
```

从 npm registry 下载并安装 `@cadence-aria/dsh-iu-plugin@0.1.0`，安装后的 `dist/index.js` 与 npm 包内容摘要一致；profile bundle 包含 `@cadence-aria/dsh-iu-plugin`，`dsh --dump-config` 出现 `interactive-ui` 行。

- 真实模型：DeepSeek Flash（`openai-completions`）。模型凭据由临时 profile 的凭据服务管理。
- 项目根：`<project>/.dsh/skills/` 放入三份业务 Skill：`kindergarten-enrollment`、`kindergarten-enrollment-view`、`kindergarten-parent-notice`；通用 `dsh-interactive-ui` Skill 由插件 runtime 注册。
- MCP：目标 preset 的 `config.plugins` 增加 `@deepseek-ai/dsh-mcp-client`，`transport: streamable-http`、`serverName: kindergarten`、`url: http://kindergarten-mcp:8080/mcp`；Authorization 由容器内 0600 token 文件在运行时读取，`expandTemplates: false`、`failOnStartupError: true`。
- 原生 Web 由一次性容器运行，容器加入 Studio 本地网络和幼儿园 MCP 专用网络；Web 页面通过 5273 打开，仅用于本次测试，结束后容器已移除、Studio web-dev 已恢复。

### 3.2 实测结果

同一 DSH 会话的 5 个 turn 全部 `completed`，共 20 步。

| 功能 | 实际工具调用 | 结果 |
|---|---|---|
| 幼儿入园登记 | `skill(kindergarten-enrollment)`、`skill(dsh-interactive-ui)`、`ui_present`、`mcp__kindergarten__student_enroll`、`ui_present` | 全组件登记卡包含 41 个组件、22 类组件和 `inline+fullscreen`；确认后真实登记成功，出现「新生入园登记回执」 |
| 入园登记信息查看 | `skill(kindergarten-enrollment-view)`、`mcp__kindergarten__request_status`、`ui_present` | 生成只读「入园登记信息查看」卡，只含本地 `expand/collapse` 动作；未新增登记/通知 |
| 家长通知 | `skill(kindergarten-parent-notice)`、`ui_present`、`mcp__kindergarten__parent_notice_send`、`ui_present` | 先生成通知确认卡；确认后真实 `parent_notice_send` 成功，返回 `notification_id` 与 `stored_in_local_inbox` 并生成回执卡 |

会话创建的 5 张卡片（来自 profile 的 `interactive-ui/store.sqlite`）：

| 序号 | 标题 | 组件数 | 类型数 |
|---|---|---:|---:|
| 1 | 新生入园信息登记 · 全组件登记卡 | 41 | 22 |
| 2 | 新生入园登记回执 | 3 | 3 |
| 3 | 入园登记信息查看 | 13 | 10 |
| 4 | 家长入园提醒 · 发送确认 | 11 | 8 |
| 5 | 家长入园提醒 · 发送回执 | 4 | 4 |

MCP 状态：

- DSH 查看操作前后计数保持 `requests=17`、`enrollments=10`、`inbox=7`。
- DSH 通知发送后变为 `requests=18`、`enrollments=10`、`inbox=8`。

### 3.3 观测

- DSH 原生会话中模型真实执行了 4 次 `skill` 读取（三份业务 Skill + 通用 UI Skill），并实际调用 3 个 MCP 工具。
- 通知卡阶段模型曾在一次 `ui_present` 中对 `Text` 声明写权限，被协议拒绝（`只有可绑定组件才能声明写权限：Text`）；模型修正后重试成功，未产生业务写入。
- 插件客户端在 DSH 原生页面中渲染卡片、全屏视图和确认操作；用户确认后，`IUI_AGENT_ACTION/1` 动作回执以同一会话的后续回合继续执行，符合「卡片只确认回合，不代替 MCP 授权」的边界。

## 4. 结论

- **Harness Studio（npm 插件，5273 实际栈）**：幼儿园三功能通过；真实模型为 `MiniMax-M3.1-Flash`；真实 MCP 调用成功；只读查看无业务写入。
- **官方 DSH（npm 插件安装到隔离 profile）**：幼儿园三功能通过；真实模型为 DeepSeek Flash；真实 MCP 调用成功；未修改 DSH 源码。
- 两个宿主都在真实模型回合中观察到偶发的卡片结构修正/重试；严格协议校验拦截了无效卡片，未产生错误的业务写入，模型在收到错误反馈后成功重试。
- 本报告只覆盖本次成功链路与上述观测，不替代并发竞争、断连恢复、权限负例或性能测试。
