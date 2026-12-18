# 变更提案：独立交互消息插件

## Why

用户已确认的 [完整设计 v1.1](../../../cadence/designs/2026-12-18_技术方案_通用交互消息插件与双宿主设计_v1.1.md)（SHA-256 3f0211f921a6b1f79e2c54d3aca694269721ef1f0c3a1ae168a239e699ee282a）需要在两个宿主兑现相同的可操作消息。以用户提供的智能填单原型 HTML 的实际渲染为可重放标尺，避免只交付抽象控件，或把业务逻辑固化到插件。

## What Changes

- 提供受限的交互消息目录、可恢复的草稿、动作确认和审计契约。
- 让 DSH Web 能作为独立安装目标；Studio 使用同一核心和 React 组件，经受管 ACP 进程桥接。
- 完整还原填单示例的 HTML 中的对话填单、全屏核对及相关操作；以分析和批量示例证明可替换业务。
- 非目标：整站替换宿主、复制原型的模拟写入、加载任意脚本、跨宿主共享凭据。本批为实施前规划，生产写入依赖获准提供方。

## Capabilities

### New Capabilities

- `interactive-surfaces`：卡片、状态、写入与受控动作。
- `dual-host-delivery`：双宿主集成、恢复和分发。
- `prototype-parity`：完整视觉、交互及业务替换验收。

### Modified Capabilities

无既有主规范变更。

## Impact

新增独立插件、协议和适配包以及示例；消费方涉及 Studio 的 Go 运行时、MySQL、REST、SSE、Web 与部署配置。既有普通消息及问答保持兼容。独立仓库内按同路径交付冻结的 change 副本；当前工作区以 OpenSpec 根目录为编辑入口。
