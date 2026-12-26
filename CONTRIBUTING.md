# 贡献指南

## 组件交付定义

新增或实质修改交互组件时，组件实现和用户使用文档是同一个交付物，必须在同一个 PR 中一起完成、一起评审。**不要把它当作单独的「开发 GitBook」任务**，也不要把文档留给后续补写。

一个组件完成的必要条件：

1. 协议类型/校验、渲染器和必要的测试完成；
2. 在 `readmes/components/<ComponentType>.md` 编写使用页：业务场景、完整可复制的 `ui_present` JSON 示例、**给业务开发者的 `skill` 示例**（如何写进 `SKILL.md` 使用该组件）、**给 Coding Agent 的 `prompt` 示例**（如何编写能正确渲染的 Skill）、属性表、交互与数据说明、常见错误、相关组件；
3. 在 `readmes/SUMMARY.md` 对应分类下登记该页；
4. 第一个 `json` 示例应是合法的完整 `ui_present` 参数，文档站会自动将它渲染成真实交互预览；
5. 组件页必须包含 `## 在业务 Skill 里怎么用` 下的 `skill` 代码块，以及 `## 给 Coding Agent 的 Skill 编写指令` 下的 `prompt` 代码块；`book:check` 会校验两者非空并提到该组件类型；
6. 提交前运行：

```sh
pnpm run book:check
```

如果改了协议、组件属性、动作或权限语义，同步更新受影响的组件页和指南。文档示例只能使用合成数据，不得包含真实凭据或生产个人信息；只有在业务工具返回真实结果时，回执才能标记业务成功。

## 本地预览阅读站

```sh
pnpm install --frozen-lockfile
pnpm run book:build
# 打开 book-dist/index.html，或用静态文件服务器访问 book-dist/
```

GitBook 内容根目录是 `readmes/`，目录入口是 `readmes/SUMMARY.md`。阅读站发布由 GitHub Actions 的 `Publish docs` 工作流完成。
