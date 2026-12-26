# Chart 图表

用柱状图或折线图展示少量结构化数据，并自动附带一份等价数据表，方便读屏和复制数值。

## 基础用法

园务页面展示近三个月的合成入园登记人数，使用柱状图对比两个类别。

```json
{
  "title": "入园登记趋势",
  "summary": "最近三个月的合成统计。",
  "view": {
    "modes": ["inline"],
    "root": "chart",
    "components": [
      {
        "id": "chart",
        "type": "Chart",
        "label": "每月登记人数",
        "chart": {
          "kind": "bar",
          "categories": ["一月", "二月", "三月"],
          "series": [
            { "name": "小班", "values": [8, 10, 12] },
            { "name": "中班", "values": [5, 7, 6] }
          ]
        }
      }
    ],
    "actions": []
  },
  "data": {}
}
```

## 在业务 Skill 里怎么用

把下面这段复制到业务 `SKILL.md`（替换场景、字段和工具名），让 Agent 用自然语言规则调用 `ui_present` 和 `Chart`；字段与 JSON 配置保持和上面的基础示例一致。

```skill
# 业务 Skill 片段：入园登记趋势

## 何时使用
当用户需要展示少量结构化数值的趋势，例如近三个月各班登记人数时，调用 `ui_present` 用 `Chart` 创建卡片。不要只用文字追问，也不要先声称业务已经写入。

## 卡片规则
- 组件：用 `Chart` 的 `chart` 对象描述图表：`kind` 为 `bar`（默认）或 `line`，`categories` 是横轴名称，`series` 是 `{name,values}` 数组；也可用 `bind` 指向 `data` 中的图表对象。
- 数据与权限：每个 series 的 `values` 必须与 `categories` 等长且全部为数字；最多 60 个分类、12 组系列。组件只读，不接受 `writable`。
- 动作与确认：`Chart` 没有动作；需要用户基于图表继续选择或提交时，使用下方的 `Choice`、`Table` 或 `Button`，并声明对应动作。

## 之后怎么做
图表展示后继续说明；不要用图表代替明细回执，也不要声称用户点击图表就完成了写入。

## 渲染自检
- 不要让 `categories` 和某组 `values` 长度不一致，或把值写成字符串；折线图要显式写 `kind: "line"`，不要混淆为默认柱状图。
- 所有 `bind` 路径都在 `data` 中有初值；组件 `id`、`children`、`actionId` 的引用一致。
- 只有真实业务工具返回才写成功；结果未知时保留待核对，用原请求键查询，不自动重发。
```

## 给 Coding Agent 的 Skill 编写指令

把下面整段复制给 Claude Code、Codex 等 coding agent，让它生成或修改业务 `SKILL.md`，确保 Agent 写出能正确渲染的卡片和安全的确认流程。

```prompt
你正在为 dsh-interactive-ui 编写业务 Skill（`SKILL.md`）。请生成或修改一个可直接使用的 Skill，让 Agent 在正确时机使用 `Chart` 渲染卡片，而不是输出 HTML、纯文本表单或自行编造组件。

必须写清以下内容：
1. frontmatter：写 `name` 和 `description`，description 中写明这个 Skill 的触发场景。
2. 何时使用：需要展示少量结构化数值的趋势，例如近三个月各班登记人数；说明只在对应业务意图下使用这个 Skill。
3. 卡片规范：用 `Chart` 的 `chart` 对象描述图表：`kind` 为 `bar`（默认）或 `line`，`categories` 是横轴名称，`series` 是 `{name,values}` 数组；也可用 `bind` 指向 `data` 中的图表对象。
4. 数据与权限：每个 series 的 `values` 必须与 `categories` 等长且全部为数字；最多 60 个分类、12 组系列。组件只读，不接受 `writable`。
5. 动作与确认：`Chart` 没有动作；需要用户基于图表继续选择或提交时，使用下方的 `Choice`、`Table` 或 `Button`，并声明对应动作。
6. 结果处理：图表展示后继续说明；不要用图表代替明细回执，也不要声称用户点击图表就完成了写入。
7. 完整示例：在 Skill 中保留一个合法的 `ui_present` 参数 JSON 示例（供人阅读的代码块不等于工具参数）；调用 `ui_present` 时直接传 JSON 对象，不要把对象字符串化，也不要在对象外包 Markdown 代码围栏。示例必须包含 `Chart`、字段路径、权限和动作。
8. 自检：不要让 `categories` 和某组 `values` 长度不一致，或把值写成字符串；折线图要显式写 `kind: "line"`，不要混淆为默认柱状图。 检查所有 `bind` 路径都在 `data` 中有初值，所有 `actionId` 都在 `view.actions` 中声明，所有 `read` 路径只包含需要投影的字段。
9. 工具与边界：业务 MCP 工具名使用当前会话实际可见清单，不要硬编码宿主前缀；用户确认前不得调用写入工具；结果不确定时用原请求键查询，不要重复写入；不要伪造回执、业务 ID 或成功状态。
10. 可验证性：输出前确认卡片结构能通过 `validateIntent`；无法确认的字段、宿主能力或工具名要明确说明，不能猜测。
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `chart` | 对象 | 必填或配合 `bind` | 包含 `categories`、`series`，可选 `kind: "bar" \| "line"` |
| `bind` | 受限 JSON Pointer | 可选 | 从 `data` 读取图表对象 |
| `label` | 字符串 | 可选 | 图表标题和等价表标题 |

`categories` 最多 60 个，`series` 最多 12 组；每组 `values` 必须与 `categories` 等长且每个值都是数字。

## 注意事项

- 图表只读，不支持用户改值。需要交互时，用 [Table](Table.md) 展示明细，用 [Choice](Choice.md) 或 [Button](Button.md) 承接操作。
- 折线图请显式写 `"kind": "line"`；省略时默认是柱状图。
