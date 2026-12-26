# Tabs 标签页

把多个面板放在同一位置，用户点击页签查看。适合把登记资料、查看结果和补充说明分在同一张卡里。

## 基础用法

老师正在核对一张卡片，可以在「孩子信息」和「通知内容」之间切换，默认打开孩子信息。

```json
{
  "title": "入园登记核对",
  "summary": "请分别确认幼儿信息和通知内容。",
  "view": {
    "modes": ["inline"],
    "root": "tabs",
    "components": [
      {
        "id": "tabs",
        "type": "Tabs",
        "label": "核对内容",
        "initialTab": 0,
        "options": [
          { "value": "child", "label": "孩子信息" },
          { "value": "notice", "label": "通知内容" }
        ],
        "children": ["child", "notice"]
      },
      { "id": "child", "type": "Text", "text": "姓名：林小满；出生日期：2022-08-20。" },
      { "id": "notice", "type": "Text", "text": "请家长在入园当天携带登记材料。" }
    ],
    "actions": []
  },
  "data": {}
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Tabs`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：入园登记核对

## 何时使用
当用户需要把幼儿信息、通知内容或补充说明分到同一张卡的不同面板里时，调用 `ui_present` 用 `Tabs` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Tabs` 设置 `options`（`{value,label}` 数组）、`children`（每个面板一个子组件）、`initialTab`（合法下标）和 `label`；每个 option 的 `value` 必须等于对应子组件 `id`。
- 数据与权限：`Tabs` 不绑定 `data`、不接受 `writable`；每个面板中的输入组件各自绑定字段，面板切换不会改变数据。
- 动作与确认：切换页签是本地展示，不会发送消息或触发 Agent；需要提交时，在对应面板里放 `Button`，并由 `view.actions` 声明 `actionId` 和 `read`。

## 之后怎么做
用户切到某个面板并点击其中的提交按钮后，才进入预检与确认；不要把切换页签描述成已提交。

## 渲染自检
- 不要把 option 的 `value` 和子组件 `id` 写成两套名字；`children` 数量要和 `options` 一致，`initialTab` 不要越界。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Tabs` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要把幼儿信息、通知内容或补充说明分到同一张卡的不同面板里；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Tabs` 设置 `options`（`{value,label}` 数组）、`children`（每个面板一个子组件）、`initialTab`（合法下标）和 `label`；每个 option 的 `value` 必须等于对应子组件 `id`。
4. 数据与权限：`Tabs` 不绑定 `data`、不接受 `writable`；每个面板中的输入组件各自绑定字段，面板切换不会改变数据。
5. 动作与确认：切换页签是本地展示，不会发送消息或触发 Agent；需要提交时，在对应面板里放 `Button`，并由 `view.actions` 声明 `actionId` 和 `read`。
6. 结果处理：用户切到某个面板并点击其中的提交按钮后，才进入预检与确认；不要把切换页签描述成已提交。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Tabs`、字段路径、权限和动作。
8. 自检：不要把 option 的 `value` 和子组件 `id` 写成两套名字；`children` 数量要和 `options` 一致，`initialTab` 不要越界。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `children` | 组件 ID 数组 | 必填 | 每个子项对应一个面板 |
| `options` | `{value,label}[]` | 可选 | 页签标题；`value` 必须与子组件 ID 一一对应 |
| `initialTab` | 0 到面板数减一的整数 | 可选，默认 0 | 首次打开的页签 |
| `label` | 字符串 | 可选 | 页签组标题，供键盘和读屏识别 |

## 交互与限制

- 支持点击页签，也支持左右方向键、Home 和 End 切换；焦点会移动到新页签。
- 页签切换不会修改数据，也不会新增保存操作。需要保存的内容请放在输入组件里，并明确声明动作。
- 最多 12 个页签；超出时整个组件会显示「无法显示的内容」。
