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
3. **动作边界**：按钮只能声明一个 `agent` 动作，标题和说明必须告诉用户「确认后才会登记」；
4. **回执**：工具返回真实的 `enrollment_id`、`recipient_id` 和状态后，才生成 [Receipt](components/Receipt.md)；不确定时用 `request_status` 查询，不重发写入。

示意片段：

```text
用户要求登记时：
1. 先渲染登记卡，data 中包含 child_name、birth_date、class_name、guardian_name；
2. 等待用户点击「确认提交」；
3. 收到 IUI_AGENT_ACTION/1 后，调用 mcp__kindergarten__student_enroll；
4. 使用返回的 enrollment_id、recipient_id 生成 Receipt；
5. 不把确认卡上的本地演示值直接当业务成功。
```

## 3. 幼儿园的三份业务 Skill

| Skill | 触发 | 行为 |
| --- | --- | --- |
| `kindergarten-enrollment` | 「登记新生」| 生成包含四个核心字段的全组件登记卡，确认后调用 `student_enroll` |
| `kindergarten-enrollment-view` | 「查看登记」| 使用原登记请求键调用只读 `request_status`，生成只读查看卡 |
| `kindergarten-parent-notice` | 「通知家长」| 生成通知确认卡，用户确认后调用 `parent_notice_send` |

业务 Skill 中的动作名、字段路径和 MCP 工具名要一致，但工具名前缀由当前宿主决定。不要在 Skill 里硬编码某个环境的完整工具别名；告诉 Agent 使用当前轮次工具清单中的实际名称。

## 4. 把 Skill 放进项目

在原生 DSH 中，每个业务 Skill 放在项目根：

```text
<项目根>/.dsh/skills/kindergarten-enrollment/SKILL.md
<项目根>/.dsh/skills/kindergarten-enrollment-view/SKILL.md
<项目根>/.dsh/skills/kindergarten-parent-notice/SKILL.md
```

在 Harness Studio 中，通过 Skills 管理页或 API 导入、启用，再把版本引用放进预设。通用 UI Skill 随 npm 包发布，不需要复制到项目；原生 DSH 会自动登记它，Studio 会把它作为预设可用的 Skill。

## 5. 组合和验收建议

- 让每个业务 Skill 只描述一个主要意图和一个主要动作；不确定的字段放在说明文字里，不要让 Agent 猜。
- 写清楚「只读查看」不增加记录，并且必须使用原请求键；写操作和查询分开不同的 Skill。
- 先在组件图鉴或本手册的交互示例里验证卡片结构，再进入真实会话。
- 验收时看四件事：使用了哪个 Skill、实际调用了哪个工具、用户确认过什么、最终真实记录是什么。
