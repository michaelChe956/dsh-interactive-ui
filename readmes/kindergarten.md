# 幼儿园单预设三阶段案例

这个案例把「交互卡片 + 通用 UI Skill + 三份业务 Skill + 业务 MCP + 真实回执」串在一起，数据库和通知都使用本地合成测试服务。它是本手册**唯一可部署的单预设业务案例**：一个租户预设 `kindergarten_collector`，一个业务 MCP 连接器 `kindergarten-mcp`，四份 Skill，一条业务流程——**三阶段登记 → 只读查看 → 家长通知**。

```motion pipeline
```

案例源码在 [`examples/kindergarten/`](https://github.com/michaelChe956/dsh-interactive-ui/tree/main/examples/kindergarten)，宿主装配步骤见 [Harness Studio 接入](studio.md) 与 [官方 DSH 接入](dsh.md)。

## 1. 准备服务

启动[本地幼儿园 MCP](mcp.md)：

```sh
(
  set -eu
  umask 077
  dir="$HOME/.local/share/diu-kindergarten"
  mkdir -p "$dir"
  if [ ! -e "$dir/token" ]; then openssl rand -hex 32 > "$dir/token"; fi
  test -s "$dir/token"
  cd examples/kindergarten/mcp
  KGMCP_TOKEN_FILE="$dir/token" KGMCP_STORE_PATH="$dir/state.json" \
    KGMCP_LISTEN_ADDR=127.0.0.1:18080 go run .
)
```

如果你的 DSH 运行在容器里，请使用共享网络中的 MCP 地址，例如 `http://kindergarten-mcp:8080/mcp`，并把 token 文件只读挂载到容器内；不要在浏览器卡片中填写 token。

然后按[官方 DSH 接入](dsh.md)或[Harness Studio 接入](studio.md)把三份幼儿园业务 Skill 和 MCP 连接器挂到目标预设。在官方 DSH 中，业务 Skill 位于项目根的 `.dsh/skills/`，业务 MCP 行放在目标预设的 `plugins` 列表中。

## 2. 三个阶段的字段

登记分三个阶段，每次只展示当前阶段的四个字段，确认后才提交这一阶段：

| 阶段 | 字段 | 类型 |
| --- | --- | --- |
| 1 · 幼儿基本信息 | `child_name`、`birth_date`、`gender`、`class_name` | 全部 string |
| 2 · 监护人信息 | `guardian_name`、`guardian_relation`、`guardian_phone` | string |
| | `siblings_count` | number（非负整数） |
| 3 · 健康与接送信息 | `allergy_note`、`health_note`、`pickup_person`、`meal_preference` | 全部 string |

`siblings_count` 必须是 JSON 数字，`1`、`1.0`、`1e0` 是同一个计数，`-0` 按 `0` 处理；`-1`、`1.5` 和带引号的 `"1"` 会被拒绝。`guardian_phone` 即使全是数字也保持字符串。

阶段 2 与阶段 3 的字段不是写死在 Skill 里的：它们来自上一阶段 MCP 返回的 `next_stage.fields[]` 与 `next_stage.read_paths`，Skill 逐字使用返回值。

## 3. 登记：三阶段逐张确认

新建会话，发送：

> 请为虚构幼儿测小杏办理入园登记，出生日期 2022-08-20，班级小班，监护人测试家长。按入园登记技能展示阶段 1 的卡片，等我在卡片上确认后再登记。这是合成数据。

预期流程：

1. **只出现阶段 1 卡**，卡上只有阶段 1 的四个字段；此时轨迹里**没有** `submit_stage`，也没有阶段 2、阶段 3 的卡。
2. 在阶段 1 卡上核对字段，点提交并在确认面板确认。Agent 用这次动作的 `operationId` 作为 `request_id` 调用 `submit_stage`（阶段 1，不传 `flow_id`）。
3. **阶段 2 卡**在返回里带着阶段 1 已确认的真实值，字段来自返回的 `next_stage`。
4. 确认阶段 2 后出现**阶段 3 卡**，同样来自返回的 `next_stage`。
5. 确认阶段 3 后出现**回执卡**，含真实 `enrollment_id`、`recipient_id` 与十二个业务字段。回执卡 `actions` 为空，不含任何 `agent` 动作。

三张阶段卡各自保留，旧卡不关闭、不改写。整个过程只应新增一条登记记录。

每张阶段卡只展示本阶段字段，不提前渲染后续阶段。阶段 3 卡的 `FileUpload` 只是附件展示区，不声明 `actionId`：附件只经宿主授权的会话材料入口上传，卡片不接收文件。

## 4. 查看：只读登记卡

在同一会话发送：

> 请查看刚才这条入园登记信息，按信息查看技能用原登记请求号查询并展示只读查看卡，不要重复登记。

预期 Agent 调用 `request_status`，传入**原登记请求键**——三阶段登记的原登记请求键是**阶段 3 的 `request_id`**（也就是 `final_receipt.request_id`），阶段 1、阶段 2 的请求键都不是。查看卡没有可编辑输入，也不会弹出确认面板；登记和通知记录数量不变。

查看 Skill 支持两种返回形状：三阶段登记的结果里有 `final_receipt` 对象，登记编号、收件人、原登记请求键与十二个业务字段都在里面；旧落库记录的结果顶层直接带 `enrollment_id`、`recipient_id` 等字段。

## 5. 通知：确认后写入本地收件箱

发送：

> 请给刚才登记的家长发一条入园提醒，内容是「合成测试：入园资料已登记，请核对。」先展示通知确认卡，等我在卡片上确认后再写入本地收件箱。

预期先出现通知确认卡，包含原登记收件人和正文。确认后 Agent 调用 `parent_notice_send`，使用**独立于登记、也独立于三个阶段**的通知请求键，并返回通知 ID 与写入状态。确认前通知数为 0；确认后只增加一条本地收件箱记录，不会发送到真实家长。

## 6. 检查结果

本地测试 MCP 的状态文件默认在 `$HOME/.local/share/diu-kindergarten/state.json`。可以只查看合成记录数量和编号：

```sh
node -e '
const s = require(process.env.HOME + "/.local/share/diu-kindergarten/state.json");
console.log("流程", Object.keys(s.flows || {}).length,
            "登记", Object.keys(s.enrollments || {}).length,
            "请求", Object.keys(s.requests || {}).length,
            "通知", Object.keys(s.inbox || {}).length);
'
```

在真实宿主中也应核对会话轨迹：`submit_stage` 调用了几次（应为三次）、`request_status` 与 `parent_notice_send` 各调用了几次，是否都有用户确认。UI 回执成功只代表动作消息已受理，不能代替 MCP 的业务结果。

## 7. 常见状态

| 现象 | 排查方向 |
| --- | --- |
| 首轮生成卡片但没有确认按钮 | 检查业务 Skill 是否写了清晰的 `actionId` 和确认约束 |
| 阶段 2 卡提前出现 | Agent 预建了后续阶段；确认前不得调用 `submit_stage`，也不得预建下一阶段卡 |
| `stage is out of order; expected stage N` | 阶段顺序错乱或重复提交同一阶段；同一 `request_id` 重放只会命中幂等或顺序错误 |
| `request_id is already owned by a different request` | 同一个键换了载荷或换了工具；核对每张卡的 `request_id` 是否固定为该卡首次提交动作的 `operationId` |
| `field siblings_count must be a number` | 传了字符串或负数；字段类型必须保持 JSON number |
| 结果未知时模型反复提交 | 待核期间只查不写：只用原 `request_id` 调 `request_status`，不重发、不换键 |
| 改短字段后按钮仍禁用 | 确认 Studio 已同步 Web 渲染器或原生插件使用 `0.1.3`（超限重试自 `0.1.1` 起已修复）；预检错误应能重新触发 |
| 调用工具时没有 MCP 工具 | 检查 MCP 地址、token 文件、预设的 `plugins` 配置和连接器白名单（应为 `submit_stage`、`request_status`、`parent_notice_send`） |
| 查看时新增记录 | 查看 Skill 必须明确只读并复用原登记请求键，不应调用写入工具 |
| 通知正文被拒绝 | 通知正文只能由用户在可编辑字段提供，Agent 不应尝试 `ui_update` 改写只读正文 |

更多组件细节见[组件手册首页](README.md)；分阶段表单的通用机制见[高级功能](advanced.md)。
