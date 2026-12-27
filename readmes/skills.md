# 编排业务 Skills

通用 UI Skill 只教 Agent 「怎样画卡片、怎样安全地确认和交回结果」。具体业务需要你自己的 Skill：告诉 Agent 什么时候画、画哪些字段、什么时候调用哪个 MCP 工具、失败或不确定时怎么办。

## 1. 三类资产的分工

| 资产 | 负责什么 | 不应该负责 |
| --- | --- | --- |
| 通用 UI Skill | 协议结构、组件选择、动作确认、回执原则 | 具体业务规则 |
| 业务 Skill | 业务意图、表单字段、卡片布局、工具选择与参数约定 | 直接修改数据库或绕过工具 |
| 业务 MCP | 校验权限、持久化、幂等、查询结果、返回真实回执 | 决定 UI 长什么样 |

## 2. 一个业务 Skill 的四段结构

以幼儿园登记为例，Skill 应写清：

1. **触发场景**：用户要登记新生时，不直接声称已登记；
2. **首张卡**：列出客户需要的字段和字段数据路径，使用 [Form](components/Form.md) 或输入组件；可以包含不会提交的附加信息；
3. **动作边界**：按钮只能声明一个 `agent` 动作，标题和说明必须告诉用户「确认后才会登记」；动作的 `read` 路径要写清，确认后哪个投影路径对应 MCP 的哪个参数也要写清；
4. **回执**：工具返回真实的 `enrollment_id`、`recipient_id` 和状态后，才生成 [Receipt](components/Receipt.md)；不确定时用 `request_status` 查询，不重发写入。

示意片段（以三阶段登记为例）：

```text
用户要求登记时：
1. 先渲染当前阶段的登记卡，data 中包含本阶段的字段（如 child_name、birth_date、gender、class_name）；
2. 等待用户点击「确认提交阶段 1」；
3. 收到 IUI_AGENT_ACTION/1 后，调用当前会话可见的登记写入工具（如 submit_stage）：
   request_id 用这次动作的 operationId；
   projection["/stage1/child_name"] → fields.child_name，projection["/stage1/birth_date"] → fields.birth_date，
   projection["/stage1/gender"] → fields.gender，projection["/stage1/class_name"] → fields.class_name；
4. 按返回的下一阶段字段继续下一张卡，直到拿到最终回执；
5. 使用返回的 enrollment_id、recipient_id 生成 Receipt；
6. 不把确认卡上的本地演示值直接当业务成功。
```

## 3. 幼儿园的三份业务 Skill

| Skill | 触发 | 行为 |
| --- | --- | --- |
| `kindergarten-staged-enrollment` | 「登记新生」| 一次只展示当前阶段的卡，确认后调用 `submit_stage` 提交该阶段，按返回的下一阶段继续 |
| `kindergarten-enrollment-view` | 「查看登记」| 使用阶段 3 的请求键调用只读 `request_status`，生成只读查看卡 |
| `kindergarten-parent-notice` | 「通知家长」| 生成通知确认卡，用户确认后用独立请求键调用 `parent_notice_send` |

三阶段登记 Skill 还要写清这些约束：每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`；结果未知时只用原键查 `request_status`，不重发、不换键；下一阶段的字段取自返回的 `next_stage`，不写死在 Skill 里。

业务 Skill 中的动作名、字段路径和 MCP 工具名要一致，但工具名前缀由当前宿主决定。不要在 Skill 里硬编码某个环境的完整工具别名；告诉 Agent 使用当前轮次工具清单中的实际名称。

## 4. 把 Skill 放进项目

在原生 DSH 中，每个业务 Skill 放在项目根：

```text
<项目根>/.dsh/skills/kindergarten-staged-enrollment/SKILL.md
<项目根>/.dsh/skills/kindergarten-enrollment-view/SKILL.md
<项目根>/.dsh/skills/kindergarten-parent-notice/SKILL.md
```

在 Harness Studio 中，通过 Skills 管理页或 API 导入、启用，再把版本引用放进预设。通用 UI Skill 随 npm 包发布，不需要复制到项目；原生 DSH 会自动登记它，Studio 会把它作为预设可用的 Skill。

## 5. 组合和验收建议

- 让每个业务 Skill 只描述一个主要意图和一个主要动作；不确定的字段放在说明文字里，不要让 Agent 猜。
- 写清楚「只读查看」不增加记录，并且必须使用原请求键；写操作和查询分开不同的 Skill。
- 先在组件图鉴或本手册的交互示例里验证卡片结构，再进入真实会话。
- 验收时看四件事：使用了哪个 Skill、实际调用了哪个工具、用户确认过什么、最终真实记录是什么。

## 6. 组件页的三种示例形式

每个组件页现在都提供三种可复制的示例，分别服务于协议配置、业务编写和 AI 协作：

| 形式 | 代码块语言 | 读给谁 | 用途 |
| --- | --- | --- | --- |
| JSON 配置 | `json` | 宿主和协议 | 合法的 `ui_present` 参数，直接复制进 `ui_present` 或放入业务 Skill 的示例 |
| 业务 Skill 片段 | `skill` | 业务开发者与 Agent | 自然语言告诉 Agent 何时建卡、怎样使用该组件、确认后做什么；可直接放进业务 `SKILL.md` |
| Coding Agent 指令 | `prompt` | Claude Code、Codex 等 coding agent | 可直接粘贴的 Skill 编写提示词，约束触发、字段、权限、确认、MCP 调用和回执自检 |

**人怎么用**：打开任意组件页，把 `skill` 代码块复制进 `SKILL.md`，替换成自己的业务场景、字段名和业务工具名；需要调整字段时，参考同页的 JSON 配置和属性表。

**AI 怎么写**：把组件页的 `prompt` 代码块整段交给 Claude Code 或 Codex，让它为你的业务生成或修改 `SKILL.md`。提示词会要求它同时写出完整 `ui_present` 示例、合法数据路径、最小 `read` 投影、用户确认边界和未知结果处理，避免只写一段无法渲染的自然语言。

**验收**：先在组件页的交互预览里确认 JSON 示例能渲染，再把 Skill 放进 `.dsh/skills/<name>/SKILL.md`（原生 DSH）或 Studio Skills，最后检查四件事：读取了哪个 Skill、实际调用了哪个工具、用户确认了什么、真实结果是什么。

**三种片段的关系**：`json` 是 `ui_present` 的协议参数示例；`skill` 是业务 Skill 的模板，复制后必须把具体字段、固定选项的 `value`/`label`（或只读查询 MCP）和工具参数映射写全；`prompt` 是给 Coding Agent 编写 Skill 的提示词，不是业务 Agent 的运行时规则。完整的 `value → 确认投影 → Agent → MCP → 后端 API` 链路见[高级功能](advanced.md)。

## 7. 给 Coding Agent 的通用提示词

当一次业务需要组合多个组件时，把下面整段交给 Claude Code 或 Codex，并把相关组件页的 JSON 示例一起作为上下文；组件级细节还可以从对应页面的 `prompt` 代码块补充。

```prompt
你正在为 dsh-interactive-ui 编写一个业务 Skill（`SKILL.md`）。请生成或修改可直接使用的 Skill，让 Agent 在正确时机调用 `ui_present` 创建卡片，并区分展示、用户确认和真实业务写入。

必须满足：
1. frontmatter 写清 name 和 description；正文分为触发场景、卡片结构、数据与权限、动作与确认、工具调用、成功/失败/未知处理。
2. 每个卡片给出完整、合法的 `ui_present` 参数 JSON 示例；调用工具时直接传对象，不要把对象字符串化或在外层包 Markdown 代码围栏。
3. 实际出现的组件 id、root、children、bind、actionId、view.actions[].read 必须和示例、data 初值一致；数据路径要存在，用户确认前不调用写入工具。
4. 写清每个动作的 actionId 对应哪个业务场景，以及收到 `IUI_AGENT_ACTION/1` 后使用当前会话可见的哪个 MCP 工具；写清 `projection` 路径到 MCP 参数的映射，`request_id` 使用动作的 `operationId`，不传展示用的 `label`；不要硬编码宿主工具前缀。
5. 只有真实 MCP 返回才能生成成功回执；不确定时保留待核对并用原请求键查询，不重发写入，不伪造业务 ID。
6. 组件属性遵循组件页的协议和权限说明；不要发明未声明的属性、HTML、脚本或直接数据库操作。
7. 完成后按组件页的 JSON 示例自检，确保能通过 validateIntent，并在回复中列出触发条件、动作边界和未确认事项。
```
