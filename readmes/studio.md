# 在 Harness Studio 中使用

Harness Studio 是受管工作台：插件、技能、业务 MCP、租户预设和前端渲染器都在工作台里统一配置。用户看到的卡片来自 Studio 的 Web 渲染包，运行时通过 Studio 的 DSH 桥接和 Agent 会话续接。

```motion bridge
```

## 1. 版本和组成

| 组件 | 作用 |
| --- | --- |
| 服务端镜像 | 安装 `@cadence-aria/dsh-iu-plugin@0.1.4`，提供 DSH 运行时桥接；0.1.4 修的是原生 Web 宿主按会话共用一条卡片事件流，Studio 用自己的会话 SSE，不受原生连接上限影响，也不需要为此更新前端供应包 |
| Web 前端 | 使用 `@iui/react` 渲染交互卡片、确认面板和全屏核对 |
| Skills 目录 | 通用 UI Skill 和三份幼儿园业务 Skill |
| MCP 连接器 | 通过受管凭据访问 `submit_stage`、`request_status`、`parent_notice_send` |
| 预设 | 把模型、允许的 Skills、MCP 连接器和租户权限组合起来；本案例只用一个业务预设 `kindergarten_collector` |

## 2. 部署与配置

使用 Harness Studio 仓库的 `server/Dockerfile.all-in-one`，构建时传入固定 npm 规格：

```sh
docker build --build-arg IUI_PLUGIN_PACKAGE=@cadence-aria/dsh-iu-plugin@0.1.4 \
  -f server/Dockerfile.all-in-one -t harness-studio:iui .
```

已有数据库升级前先阅读 Studio 的 `docs/config-spec.md`。至少确认两份迁移已经执行：交互卡片迁移和模型目录的 `scene_code`、`app_id` 迁移。即使不用某个模型，缺少模型目录列也会让查询模型列表返回 500。

配置顺序建议如下：

1. 启用默认模型提供方，确认模型列表可读；
2. 导入通用 UI Skill（随 npm 包，导入前按文件摘要核对）和三份业务 Skill（来自 [幼儿园案例](kindergarten.md)），每份使用新的不可变版本并启用；
3. 复用已有的幼儿园 MCP 连接器，把工具白名单改成 `submit_stage`、`request_status`、`parent_notice_send`，运行检查确认这三个工具；
4. 复用租户预设、发布并启用新版本，引用上面的 Skill 和 MCP 连接器；
5. 用实际返回的预设 ID 配置租户放行，**并保留原有的通用助手预设**，重启运行时；
6. 在工作台新建会话，选择幼儿园预设开始测试。

## 3. 在工作台里操作

1. 登录工作台，选择包含通用 UI Skill 和业务 Skill 的预设；
2. 用自然语言描述登记、查看或通知；
3. 登记时一次只出现当前阶段的卡片，输入字段可编辑，证据和校验问题会同步显示；
4. 点击按钮后，确认面板会展示将发送的字段；勾选适用警告并确认；
5. 等待 Agent 返回真实 MCP 回执卡。登记分三次提交才完成；查看功能只读，不会增加登记记录。

工作台的 **全屏核对** 与内联卡片共用同一份草稿；关闭全屏不会丢失未提交的修改。提交按钮在超限、校验阻断或权限不足时会禁用，修正数据后可以重新预检。

## 4. 后端 API 对照

工作台浏览器请求 Studio API（前缀通常为 `/api/v1`）：

| 操作 | 典型接口 |
| --- | --- |
| 读取预检 | `POST .../ui/surfaces/{id}/prepare` |
| 执行确认动作 | `POST .../ui/surfaces/{id}/actions`，请求带 `operationId`、`baseRevision` 和 `confirmationRef` |
| 查询动作状态 | `GET .../ui/surfaces/{id}/operations/{operationId}` |
| 读取/更新视图 | `GET/PATCH .../ui/surfaces/{id}` |
| 订阅会话事件 | 会话 SSE 流 |

注意 API 的代表字段：预检响应使用 `confirmation_ref`，提交时字段名为 `confirmationRef`；请求和状态中的大小写以实际 OpenAPI/源码为准。真正的 Agent 工具调用还发生在运行时和 MCP 之间，不在浏览器里直接执行。

## 5. 常见问题

- **模型目录 500**：先确认数据库迁移已完成，模型提供方记录存在，且提供方被启用。
- **卡片不出现**：检查当前预设是否加载了通用 UI Skill，前端渲染包是否与服务端插件兼容（版本号可不同），以及会话轨迹是否成功调用 `ui_present`。
- **点击后没有续接**：检查 Studio 的 UI 动作派发开关、API 与运行时是否共享 MySQL/Redis，以及预设是否被正确放行。
- **MCP 连接失败**：从 Studio 运行时容器测试 MCP 地址和凭据；不要在工作台前端配置文件里写真实 token。
