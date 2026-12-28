# 幼儿园案例双宿主测试报告

## 0.1.4 原生十卡续聊与 Studio 升级验证（2026-12-28）

本节记录 0.1.4 的实机验证。原生十卡会话与 Studio 的 8 卡会话不是同一个会话，卡片数不可相加。

### 发布物与 CI

- DIU PR #13 squash 为 `a40d844`，标签 `v0.1.4`；Release npm 流水线通过，registry `latest` 为 `0.1.4`，dist shasum `549195dbf144f22da20f26ce85d78f6224bbd433`。
- 发布前的最终候选 tarball 与 npm 实包逐个关键文件哈希一致（只声明关键文件一致，不声明整个压缩包相同）：`dist/client.js` SHA-256 `319c0b9e3c9e33e005762e863206887f1c18869d45a16f822e888b9667db6369`；`dist/studio-entry.mjs` 57079 字节、SHA-256 `d7e2356cbd061c4d1ef7f9ae755395a583c822dc1e66982899bb02132f923eb9`（与 0.1.3 相同）；随包通用 UI Skill 与 0.1.3 相同。
- 定向检查结果：插件定向构建与 typecheck 通过；vitest `test/client` 2 文件 26 项通过；`book:check` 覆盖 33 页、22 组件、26 交互示例。该组是插件侧的定向检查，与发布流水线分别执行：Release npm 流水线通过（见上条），Pages 流水线另行通过，线上书首页已核为 v0.1.4。

### 轨迹一：原生 DSH 上的候选阶段（发布前）

环境：官方 `@deepseek-ai/dsh@0.2.2-rc.3` 未修改，原生 Web 走独立回环地址（5273），真实 `deepseek-flash`，连接测试幼儿园 MCP；全部为合成数据，未出外部。

- 修订前的建卡阶段：三次 `submit_stage` 完成后出现登记回执，再经 `request_status` 查阅，共 5 张卡。
- 最终候选包的复验从恢复这 5 张卡开始：发消息生成第 6 张通知卡，确认前零写入，确认时 `prepare`/`actions` 均返回 200，真实 `parent_notice_send` 调用一次。
- 模型首次返回的是文字回执；按要求补一张只读回执卡后卡片数变为 7 张，没有重复投递（收件箱只 +1）。
- 候选包 5→7 张的同页测点只观察到 1 条该会话的插件 `/events`。

### 轨迹二：原生 DSH 上的 npm 正式包 0.1.4

在轨迹一的同一隔离 profile 内从 npm 安装 `0.1.4`，会话与数据延续。

- 重开后仍为 7 张卡，对话成功；随后按阶段 1 的原请求键真实调用 `request_status`（日志记录在第十一回合），新增第 8 张只读卡。
- 刷新后 8 张卡完整恢复，该次加载只观察到 1 条该会话的插件 `/events`；实测可进入全屏，Esc 返回后仍为 8 张卡。
- 第 9 张是独立的一条通知卡：确认前零写入，确认后 `prepare`/`actions` 均返回 200，`parent_notice_send` 调用一次，本地收件箱只 +1。
- 该次模型同样先返回文字回执；按要求补一张只读回执卡作为第 10 张，没有重复写入。
- 新标签页恢复同一会话的全部 10 张卡，只观察到 1 条该会话的插件 `/events` 且返回 200；第十五轮 `session/prompt` 返回 200 并给出真实回复。
- 全部试验累计 MCP 增量：`requests` +5（3 次提交、2 次独立通知）、`flows` +1、`enrollments` +1、`inbox` +2。

### 轨迹三：Harness Studio 升级

- Studio `dev` 分支 MR !19（`8282474`）。
- 双存储实库补测：MySQL 8.0.39 无网络独立套接字，15 项全部通过、零跳过；`internal/config` 6 项通过。覆盖内存存储的租户与会话隔离、回执跨主体重放拒绝、保存折叠与 AI 写权限阻断、预检随版本变更失效、提交基线版本过期拒绝，以及 MySQL 的一致性校验、分片工具派发与接管、outbox 租约过期拒绝。
- 真实 `127.0.0.1:5273` 镜像为 npm 模式且健康，运行容器内的清单版本与 `bridge.mjs` 摘要均与 npm 正式包一致，无本地 bridge 挂载。
- 原会话「幼儿园三阶段登记示范」的 28 条事件、8 张卡、2 个预设（含 `general`）、1 个 MCP 与 4 个 Skill 全部保留，升级前后指纹一致；升级后按浏览器历史回放仍渲染 8 张卡，可进入全屏，Esc 返回后仍为 8 张卡。

### 与 0.1.3 结论的关系

- 0.1.3 原生复跑给出的「原生会话保持卡片数不超过 4 张，否则浏览器连接被占满」的规避，在 0.1.4 上不再适用：原生会话已跑到 10 张卡，候选包 5→7 张的同页测点，以及正式包刷新恢复 8 卡、另开标签恢复 10 卡时，均只观察到 1 条该会话的插件 `/events`，对话与卡片操作继续正常。
- 0.1.3 各节的结论按历史记录保留，不被本节替代。

### 限制

- 未做性能测量与故障注入，不对卡片数量作无限承诺。
- 按原请求键真实调用 `request_status` 本轮确实发生过一次，但不保证后续每次模型都会照做（0.1.3 原生会话 B 的复核回合也曾只以文字作答）。
- Studio 本轮只做升级验证，未新增会话、未重跑全业务链路。

## 0.1.3 单预设三阶段登记（2026-12-28）

`@cadence-aria/dsh-iu-plugin@0.1.3`（标签 `v0.1.3` → `5662867`，[发布流水线](https://github.com/michaelChe956/dsh-interactive-ui/actions/runs/52138040243)通过，registry shasum `2e3bd5133dda3a5e4e10ac3ea1d7e8907f2bdb39`）在 Harness Studio 5273 上完成单预设三阶段登记、只读查看与家长通知。包内清单为 `0.1.3`、57079 字节、SHA-256 `d7e2356cbd061c4d1ef7f9ae755395a583c822dc1e66982899bb02132f923eb9`；随包通用 UI Skill SHA-256 `158cd35d859199caed8c24ac2afaa0e17a376e41b0df8cc2f89c1c07e21c8f2e`。

- Harness Studio `dev`（`903e5ea`，MR !17、!18）：npm 模式，容器内无本地 bridge 挂载。`server-all-in-one` 镜像 `3c3d0597…`（`sha256:b993f43de5cd7e9ff56295bb6a165c1cae7f4c75e550dc5a39d2d188dd557bc4`），`web-dev` 镜像 `7a64a2b7…`（`sha256:8818c7a1d84cfb79348fe7f605eddb7d085e574b526cdb60d27c5dc036f76fe2`），`kindergarten-mcp` 镜像 `86c82b21…`（`sha256:fe79398101b892f62ad34f4105f69252c3e686df2e7afb3d6f1f7f243aa5fd23`）。
- 预设 `tenant/kindergarten_collector` v17，真实模型 `deepseek-flash`，MCP 继承 1、Skills 继承 4（`dsh-interactive-ui@1.0.2`、`kindergarten-staged-enrollment@2.0.0`、`kindergarten-enrollment-view@1.1.0`、`kindergarten-parent-notice@1.1.0`）。连接器 `kindergarten-mcp` 白名单为 `submit_stage`、`request_status`、`parent_notice_send`，不含 `student_enroll`。准入名单含 `preset-general` 与该预设。
- 示范会话 `conv_0a48d0c58c716792009a74da`（保留）。全部为合成数据，通知只写入本地测试收件箱。

| 顺序 | 用户操作与可观察结果 | 实际调用 |
|---|---|---|
| 1 | 发起登记，只出现阶段 1 卡，确认前无业务写入 | 无 |
| 2 | 修改幼儿姓名后确认，确认摘要列出本阶段四条路径与修改后的值 | `submit_stage`（阶段 1） |
| 3 | 阶段 2 卡字段来自上一阶段返回，确认后继续 | `submit_stage`（阶段 2） |
| 4 | 阶段 3 卡确认后出现登记回执，含真实登记编号与收件人 | `submit_stage`（阶段 3） |
| 5 | 请求查看，出现只读查看卡，仅有本地全屏动作 | `request_status` |
| 6 | 请求通知，先出现通知确认卡，确认后写入本地收件箱并出现通知回执 | `parent_notice_send` |
| 7 | 要求按阶段 1 原请求键复核，只读返回阶段进度，无新增请求 | `request_status` |

- 三次 `submit_stage` 的 `request_id` 分别等于对应卡片动作的 `operationId`（`op_c7b660e2…`、`op_3b4877f8…`、`op_9ddb5677…`）；通知使用独立请求键 `notice_2f6c1d9a…`。全程没有 `student_enroll` 调用。
- 三张阶段卡与回执卡的组件类型并集为 22 类，无缺失；阶段 1 卡可展开全屏并收回。
- MCP 持久状态增量：`requests` +4（3 次 `submit_stage`、1 次 `parent_notice_send`）、`enrollments` +1、`inbox` +1、`flows` +1；查看与复核不新增记录。

限制：未做故障注入，「结果未知」只以按原请求键只读复核演示；未测并发与性能。原生 DSH 的三阶段复跑见下一节。上一节 0.1.1 的单步登记结果为历史记录，不被本节替代。


## 0.1.3 原生 DSH 复跑（2026-12-28）

官方 `@deepseek-ai/dsh@0.2.2-rc.3` 的隔离 Web profile（`kindergarten-demo`）从 npm 安装 `@cadence-aria/dsh-iu-plugin@0.1.3`，真实模型 `deepseek-flash`（`openai-completions` 网关），幼儿园 MCP 与 Studio 使用同一个容器实例，项目目录 `.dsh/skills/` 放置三份业务 Skill。DSH 在容器内运行，端口经本地转发暴露；未修改 DSH。

### 会话 A：三阶段登记与只读查看

| 顺序 | 用户操作与可观察结果 | 实际调用 |
|---|---|---|
| 1 | 发起登记，只出现阶段 1 卡（20 组件 / 12 类），确认前无业务写入 | 无 |
| 2 | 填写并确认，原生确认面板列出四条字段路径与值 | `submit_stage`（阶段 1） |
| 3 | 阶段 2 卡（19 / 13）字段来自 `next_stage`，确认后继续 | `submit_stage`（阶段 2） |
| 4 | 阶段 3 卡（22 / 13）确认后出现回执卡（3 / 3），含真实登记编号与收件人 | `submit_stage`（阶段 3） |
| 5 | 请求查看，出现只读查看卡（13 / 10），只有本地全屏动作 | `request_status`（阶段 3 键） |

- 三次 `submit_stage` 的 `request_id` 分别等于对应动作的 `operationId`（`op_d11cb77f…`、`op_9ee2cd4d…`、`op_d49a8f2a…`）；新增登记 `enr_euTG_c7oOcLufzfRjuJec9a_`。
- 三张阶段卡与回执卡的组件类型并集为 22 类，与协议一致。
- 刷新页面并重启 DSH 后，同一会话的 5 张卡片与只读内容恢复，记录不变。

### 会话 B：家长通知与按原键复核

新会话中先用阶段 3 的请求键只读查询，再走通知确认。

| 顺序 | 用户操作与可观察结果 | 实际调用 |
|---|---|---|
| 1 | 给出阶段 3 请求键并要求先查后发通知，出现查看卡与通知确认卡（9 / 8），确认前无写入 | `request_status` |
| 2 | 确认发送，写入本地收件箱并出现回执卡（6 / 5） | `parent_notice_send`（独立请求键 `notice_3e7b91c4…`） |
| 3 | 要求按阶段 1 原请求键只读复核 | 无（见下） |

- 通知使用独立于登记与三个阶段的请求键；本地收件箱 +1，登记数不变。
- 回执卡首次创建被协议拒绝：模型输出的 JSON 之后有多余字符（`MALFORMED_RESPONSE`），没有产生错误写入；要求重试后成功。原生本次 `ui_present` 共 9 次，成功 8 次。
- 按原键复核回合模型直接依据上下文作答，工具轨迹中没有 `request_status` 调用；记录不变。该回合不满足「按原请求键只读核对」的工具要求，需要在业务 Skill 中强化。

### 发现：卡片事件流占满浏览器连接上限

- 现象：会话 A 出现第 5 张卡片后，页面所有后续请求（卡片读取、发送消息、动作提交）都不再发出，界面停在「发送中」；服务端没有对应请求，会话日志没有新回合，进程空闲。
- 证据：该时刻浏览器对同一主机有 6 条长连接（5 条插件 `/events` 与 1 条 DSH `/plugins/events`），另有 6 个请求在浏览器内排队；同一地址用宿主 `curl` 约 1 毫秒返回；关闭标签页后新会话（0 张卡片）立即可用。
- 原因：`packages/dsh-plugin/src/client/node.tsx` 为每张卡片各建一个宿主端口，`packages/dsh-plugin/src/client/model.ts` 的 `subscribe` 为每个端口各开一条事件流；浏览器对同一主机的连接上限为 6，DSH 自身已占 1 条，5 张卡片即占满。
- 影响：原生 Web 会话中卡片达到 5 张后无法继续对话或操作卡片；Harness Studio 宿主不受影响（走自己的 SSE）。
- 规避：原生会话保持卡片数不超过 4 张，或在出现第 5 张卡片前先让模型关闭旧卡片。
- 建议修法：同一会话共享一个宿主端口与一条事件流（按会话缓存端口并引用计数，或在端口内把订阅扇出到多个监听者）。

### 限制

本次未做故障注入与并发测试；会话 B 的复核回合未调用 `request_status`；DSH 运行在容器内并经本地转发暴露端口，未验证其他部署形态。
## 0.1.1 双宿主回归

`@cadence-aria/dsh-iu-plugin@0.1.1` 已[发布到 npm](https://www.npmjs.com/package/@cadence-aria/dsh-iu-plugin/v/0.1.1)。使用[幼儿园案例](../examples/kindergarten/README.md)，两个宿主各在同一会话完成登记、只读查看、家长通知。测试仅使用合成数据；通知只写入本地测试收件箱，不对外投递。

- [发布流水线](https://github.com/michaelChe956/dsh-interactive-ui/actions/runs/51753791233)通过，标签 `v0.1.1` 指向 `d489ac6`。下载归档 SHA-256 为 `2ad8123402a6e703c3cca5ad5b8d5de4d021803f79cf5b3dd6f8cac8c370405e`。原生 profile 中的服务端、客户端和通用 Skill 均与 npm 包一致。
- Harness Studio `dev`（`33c4845`）：`all-in-one` 镜像从 npm 安装插件，无本地 bridge 挂载；Web 使用独立渲染包。受管入口版本 `0.1.1`，SHA-256 与 `0.1.0` 相同。预设 v16，模型 `MiniMax-M3.1-Flash`。旧开发库缺少 `scene_code` 与 `app_id`，补跑 Studio 自带的 `20261219_add_yuanjing_model_provider.sql` 后模型目录由 500 恢复为 200。
- 官方 DSH `0.2.2-rc.3`：隔离 Web profile 安装 npm 版。首次尝试默认路由因缺少 `DEEPSEEK_API_KEY` 失败，未产生业务写入。随后在新会话通过 `openai-completions` 接入真实 DeepSeek Flash（本次使用 OMP 授权网关），未修改 DSH。两宿主依次使用本机 5273 与同一个幼儿园 MCP。

### 如何判定通过

两个成功会话均读取通用 UI Skill 和三份业务 Skill，各 5 个回合完成。下表为实际卡片的「组件数 / 类型数」。模型生成的布局可以不同，不要求通知卡的组件数量固定。

| 顺序 | 用户操作与可观察结果 | Studio | DSH 原生 Web |
|---|---|---:|---:|
| 1 | 用自然语言发起登记，出现可全屏核对的登记卡，未写入 | 41 / 22 | 41 / 22 |
| 2 | 确认四个登记字段，`student_enroll` 写入并生成登记回执 | 3 / 3 | 3 / 3 |
| 3 | 请求查看，`request_status` 使用原登记请求键，四个字段一致，无可编辑输入 | 13 / 10 | 13 / 10 |
| 4 | 请求通知，预览已登记的收件人和正文，未写入 | 17 / 10 | 9 / 9 |
| 5 | 确认后 `parent_notice_send` 使用独立请求键，展示真实通知回执 | 4 / 4 | 3 / 3 |

每个成功会话中三个业务工具各调用一次。Studio 的两次 `ui_receipt` 均为 `succeeded`，原生 DSH 有两次 `IUI_AGENT_ACTION/1` 续接。另核对 MCP 持久状态：登记编号、收件人、通知正文与确认内容相符，不能仅凭 UI 回执判断写入。

| 检查点 | 已记录的写请求 | 登记 | 本地通知 |
|---|---:|---:|---:|
| 开始前 | 18 | 10 | 8 |
| Studio 登记后、只读查看后、通知确认前 | 19 | 11 | 8 |
| Studio 通知后、原生登记确认前 | 20 | 11 | 9 |
| 原生登记后、只读查看后、通知确认前 | 21 | 12 | 9 |
| 原生通知后、刷新后、重启后 | 22 | 12 | 10 |

### 修复回归与限制

- 原生页面打开全屏后按 Esc，原卡仍可编辑。姓名输入 21,846 个汉字触发超限，提交按钮仍可用；改为 3 个汉字后可以重新预检。真正确认前，登记记录没有增加。
- 原生通知写入后，模型额外尝试用 `ui_update` 写入 `/body`，被字段写权限拒绝。之后 `ui_present` 正常生成回执，没有再次调用通知工具。
- 原生页面刷新并重启 DSH 进程后，同一会话的 5 张卡片和只读内容均恢复，没有新增业务记录。这次是正常重启；「已投递但尚未保存回执时崩溃」的 `unknown` 分支由[生命周期回归测试](../packages/dsh-plugin/test/lifecycle.test.ts)覆盖，并非本次实机故障注入。
- 本次是功能回归，不是首次生成成功率、并发或性能测量。以下第 1–4 节只记录 `0.1.0` 的历史结果。

---

## 1. 历史被测发布物（0.1.0）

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

## 4. 0.1.0 历史结论

- **Harness Studio（npm 插件，5273 实际栈）**：幼儿园三功能通过；真实模型为 `MiniMax-M3.1-Flash`；真实 MCP 调用成功；只读查看无业务写入。
- **官方 DSH（npm 插件安装到隔离 profile）**：幼儿园三功能通过；真实模型为 DeepSeek Flash；真实 MCP 调用成功；未修改 DSH 源码。
- 两个宿主都在真实模型回合中观察到偶发的卡片结构修正/重试；严格协议校验拦截了无效卡片，未产生错误的业务写入，模型在收到错误反馈后成功重试。
- 本报告只覆盖本次成功链路与上述观测，不替代并发竞争、断连恢复、权限负例或性能测试。
