# 幼儿园三功能完整案例

这个案例把「交互卡片 + 通用 UI Skill + 业务 Skill + MCP + 真实回执」串在一起，数据库和通知都使用本地合成测试服务。它演示三个功能：**入园登记**（使用全部组件）、**登记信息查看**（只读）、**家长通知**（写入本地测试收件箱）。

```motion pipeline
```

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

## 2. 登记：全组件登记卡

新建会话，发送：

> 请为虚构幼儿测小杏办理入园登记，出生日期 2022-08-20，班级小班，监护人测试家长。按入园登记技能展示完整的全组件登记卡，等我在卡片上确认后再登记。这是合成数据。

预期首轮不会调用 `student_enroll`，而是生成一张包含全部 22 类组件的登记卡（实际数量会因模型布局略有差异，图鉴实测首张为 41 个组件）。在卡片上：

1. 检查姓名、出生日期、班级和监护人；
2. 点「确认提交」；
3. 在确认面板核对字段并勾选警告；
4. 点「确认并执行」。

确认后，Agent 调用 `student_enroll`，生成回执卡，回执中的 `enrollment_id` 和 `recipient_id` 来自真实测试 MCP。只应该新增一条登记记录。

## 3. 查看：只读登记卡

在同一会话发送：

> 请查看刚才这条入园登记信息，按信息查看技能用原登记请求号查询并展示只读查看卡，不要重复登记。

预期 Agent 调用 `request_status`，传入**原来的登记请求键**，而不是新生成一个键。查看卡没有可编辑输入，也不会弹出确认面板；登记和通知记录数量不变。

## 4. 通知：确认后写入本地收件箱

发送：

> 请给刚才登记的家长发一条入园提醒，内容是「合成测试：入园资料已登记，请核对。」先展示通知确认卡，等我在卡片上确认后再写入本地收件箱。

预期先出现通知确认卡，包含原登记收件人和正文。确认后 Agent 调用 `parent_notice_send`，使用**独立于登记**的通知请求键，并返回通知 ID 与写入状态。确认前通知数为 0；确认后只增加一条本地收件箱记录，不会发送到真实家长。

## 5. 检查结果

本地测试 MCP 的状态文件默认在 `$HOME/.local/share/diu-kindergarten/state.json`。可以只查看合成记录数量和编号：

```sh
node -e '
const s = require(process.env.HOME + "/.local/share/diu-kindergarten/state.json");
console.log("登记", Object.keys(s.enrollments || {}).length,
            "请求", Object.keys(s.requests || {}).length,
            "通知", Object.keys(s.inbox || {}).length);
'
```

在真实宿主中也应核对会话轨迹：`student_enroll`、`request_status`、`parent_notice_send` 各调用了几次，是否都有用户确认。UI 回执成功只代表动作消息已受理，不能代替 MCP 的业务结果。

## 6. 常见状态

| 现象 | 排查方向 |
| --- | --- |
| 首轮生成卡片但没有确认按钮 | 检查业务 Skill 是否写了清晰的 `actionId` 和确认约束 |
| 改短字段后按钮仍禁用 | 确认 Studio 已同步 Web 渲染器或原生插件使用 `0.1.3`（超限重试自 `0.1.1` 起已修复）；预检错误应能重新触发 |
| 调用工具时没有 MCP 工具 | 检查 MCP 地址、token 文件、预设的 `plugins` 配置和连接器白名单 |
| 查看时新增记录 | 查看 Skill 必须明确只读并复用原登记请求键，不应调用写入工具 |
| 通知正文被拒绝 | 通知正文只能由用户在可编辑字段提供，Agent 不应尝试 `ui_update` 改写只读正文 |

更多组件细节见[组件手册首页](README.md)。
