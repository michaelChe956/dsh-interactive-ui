---
name: kindergarten-enrollment
description: Use when the Agent needs to register a synthetic student in the local kindergarten test service and gather or confirm the required enrollment fields.
---

# 幼儿园合成登记

## 意图与边界

仅为本地隔离测试服务登记合成学生。通过同一 Studio Agent 的 UI Skill 呈现动态卡片，并只用 MCP 中实际暴露的登记工具完成登记。不得将真实儿童、监护人或生产业务数据送入此测试服务；不得把卡片确认当作业务授权。

## 收集并确认字段

向用户收集并核对以下登记值：

- `child_name`：合成学生姓名。
- `birth_date`：`YYYY-MM-DD` 格式。
- `class_name`：合成班级名称。
- `guardian_name`：监护人姓名。

每次业务登记生成一个新的、不透明 `request_id`，并在本次请求的结果核对期间保持不变；它不是身份或权限声明。不要要求用户提供 `user_id`、service identity 或 namespace。

用通用 UI Skill 的动态卡片能力呈现当前会话里的值与确认动作；不要使用固定提示词路由。每次首次登记请求必须按下文「全组件登记卡」结构调用 `ui_present`，实际覆盖全部 22 类组件。为使获准字段可投影，卡片数据将 `child_name`、`birth_date`、`class_name`、`guardian_name` 保持为顶层字段。确认动作是交回同一 Agent 的 `agent` 动作；`submit` 的 `read` 必须恰好包含 `["/child_name","/birth_date","/class_name","/guardian_name"]` 四条路径，不要加入 `/draft` 演示字段。`readPaths` 是宿主内部投影白名单的名称，不是 `ui_present.view.actions[]` 的公开字段；不能输出 `readPaths` 代替 `read`。不得把 `guardian_name` 改名、嵌套到别处或从未经用户确认的文本替代。

## 全组件登记卡（硬性要求）

用户首次提出新生入园登记（例如「你好，我想登记一名新生入园小朋友的信息」「开始登记」）时，必须先调用当前可见的 `ui_present` 创建「新生入园信息登记 · 全组件登记卡」。不要用文字回复代替卡片，也不要只创建四个字段的简单表单。

首张卡必须在实际 `view.components` 中包含协议组件目录的全部 22 类组件，缺一不可：

- 布局：`Stack`（根）、`Grid`、`Group`、`Tabs`、`Divider`
- 展示：`Text`、`Badge`、`Alert`、`Metric`、`Table`、`Chart`、`Receipt`
- 输入：`Choice`、`TextInput`、`NumberInput`、`DateInput`、`Form`
- 文件、校验与动作：`FileList`、`FileUpload`、`Issues`、`ActionBar`、`Button`

硬性约束：
- `view.modes` 同时包含 `inline` 与 `fullscreen`，根节点为 `Stack`；全屏入口使用 `expand`，返回使用 `collapse`。
- `child_name`、`birth_date`、`class_name`、`guardian_name` 必须位于 `data` 顶层并绑定到可编辑组件；`Form` 绑定 `/draft` 只承载补充演示字段，`upload` 只承载文件入口，二者都不得作为 `student_enroll` 参数。
- `view.actions[]` 必须包含 `expand`/`collapse`（`local`）、`submit`（`agent`，`read` 为上述四个顶层路径）和 `upload`（`agent`，仅用于文件入口）；`submit` 是唯一触发真实登记的动作。
- 下方是已通过 `IUI/1` 协议校验的完整结构骨架。保留所有组件 id、类型、绑定、字段权限、动作与 22 类覆盖；只按用户当前输入替换 `data` 的合成值及必要的展示文本；`draftReceipt` 是待提交预览，不代表真实结果。调用 `ui_present` 时必须传 JSON 对象，不要加代码围栏、不要字符串化、最外层闭合后不要追加字符。

```json
{"title":"新生入园信息登记 · 全组件登记卡","summary":"请核对并填写新生入园信息；确认后才调用真实登记服务。","view":{"modes":["inline","fullscreen"],"root":"main","components":[{"id":"main","type":"Stack","gap":12,"children":["badge","intro","caseGroup","requiredGroup","form","open","precheckHead","checks","confirm","draftReceipt","source","divider","tabs","uploadGroup","extraGroup","fsBack"]},{"id":"badge","type":"Badge","tone":"info","text":"全组件登记卡"},{"id":"intro","type":"Text","segments":[{"text":"✅ 请核对 ","strong":true},{"text":"新生入园信息登记"},{"text":"，带 * 的字段为登记必填项。"}]},{"id":"caseGroup","type":"Group","label":"📂 本场景案例","description":"2026 年秋季新生入园信息采集","children":["caseMeta","caseFiles"]},{"id":"caseMeta","type":"Text","tone":"muted","segments":[{"text":"编号 KG20261021001 · 阳光幼儿园 · 收集人 李老师"}]},{"id":"caseFiles","type":"FileList","label":"案例附件","files":[{"id":"f1","name":"新生入园信息登记表.xlsx","size":24576,"mimeType":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},{"id":"f2","name":"儿童预防接种证.jpg","size":102400,"mimeType":"image/jpeg"}]},{"id":"requiredGroup","type":"Group","label":"📝 登记必填信息","description":"确认后提交到真实 MCP 登记工具","children":["childName","birthDate","classChoice","guardianName"]},{"id":"childName","type":"TextInput","label":"幼儿姓名","bind":"/child_name","placeholder":"合成姓名"},{"id":"birthDate","type":"DateInput","label":"出生日期","bind":"/birth_date"},{"id":"classChoice","type":"Choice","label":"班级名称","bind":"/class_name","inline":true,"options":[{"value":"小班","label":"小班"},{"value":"中班","label":"中班"},{"value":"大班","label":"大班"}]},{"id":"guardianName","type":"TextInput","label":"监护人姓名","bind":"/guardian_name","placeholder":"合成监护人"},{"id":"form","type":"Form","bind":"/draft","writable":"user","label":"补充登记信息","badge":"已人工修改 {edited} 项","schema":{"type":"object","required":["phone"],"properties":{"phone":{"type":"string","title":"联系电话"},"pickupPerson":{"type":"string","title":"日常接送人"},"allergy":{"type":"string","title":"过敏史"},"needBus":{"type":"boolean","title":"需要校车接送"}}},"fieldMeta":[{"path":"/draft/phone","label":"联系电话","group":"补充信息","writable":"user"},{"path":"/draft/pickupPerson","label":"日常接送人","group":"补充信息","writable":"user"},{"path":"/draft/allergy","label":"过敏史","group":"补充信息","writable":"user"},{"path":"/draft/needBus","label":"需要校车接送","group":"补充信息","writable":"user"}]},{"id":"open","type":"Button","label":"⤢ 打开全屏核对","actionId":"expand","variant":"primary","showIn":["inline"]},{"id":"precheckHead","type":"Text","segments":[{"text":"🔍 实时预检","strong":true}]},{"id":"checks","type":"Issues","bind":"/draft","rules":[{"path":"phone","when":"empty","severity":"error","message":"✗ 联系电话为空"},{"path":"pickupPerson","when":"empty","severity":"warning","message":"! 日常接送人未填写"},{"path":"pickupPerson","when":"filled","severity":"info","message":"✓ 日常接送人已填写"},{"when":"always","severity":"info","message":"✓ 四个登记必填字段请确认"}],"verdict":{"score":{"full":100,"error":20,"warning":5},"blocked":"得分 {score} 分，存在 {errors} 项阻断项，请补齐。","warn":"得分 {score} 分，无阻断项，存在 {warnings} 项提醒。","pass":"得分 {score} 分，预检通过。"}},{"id":"confirm","type":"ActionBar","label":"提交将调用真实登记 MCP，请人工确认","children":["submitBtn","editBtn"]},{"id":"submitBtn","type":"Button","label":"✓ 确认提交","actionId":"submit","variant":"primary"},{"id":"editBtn","type":"Button","label":"打开全屏核对","actionId":"expand","showIn":["inline"]},{"id":"draftReceipt","type":"Receipt","label":"📤 登记回执预览","status":"pending","summary":"提交前预览；最终回执以真实 student_enroll 返回为准。","meta":"状态：待提交","items":[{"label":"提交前状态","value":"待提交"},{"label":"真实回执","value":"提交后由 MCP 返回"}]},{"id":"source","type":"Text","tone":"muted","segments":[{"text":"📎 合成测试数据；提交前不会调用 student_enroll。"}]},{"id":"divider","type":"Divider","label":"园务信息"},{"id":"tabs","type":"Tabs","label":"园务信息","options":[{"value":"tabQuota","label":"班级与名额"},{"value":"tabTrend","label":"报名趋势"}],"children":["tabQuota","tabTrend"]},{"id":"tabQuota","type":"Stack","gap":12,"children":["metrics","feeTable"]},{"id":"metrics","type":"Grid","columns":3,"gap":12,"children":["m1","m2","m3"]},{"id":"m1","type":"Metric","label":"招生名额","value":"50","unit":"人"},{"id":"m2","type":"Metric","label":"已报名","value":"12","unit":"人","delta":"较昨日 +3","trend":"up"},{"id":"m3","type":"Metric","label":"预检通过率","value":"92","unit":"%"},{"id":"feeTable","type":"Table","label":"收费标准","columns":["项目","标准","说明"],"headers":{"项目":"收费项目","标准":"标准","说明":"说明"},"sortable":true,"rows":[{"项目":"保教费","标准":"800 元/月","说明":"按月收取"},{"项目":"伙食费","标准":"18 元/天","说明":"按实际用餐天数结算"},{"项目":"校车费","标准":"300 元/学期","说明":"自愿申请"}],"pageSize":5},{"id":"tabTrend","type":"Stack","gap":12,"children":["chart","trendAlert"]},{"id":"chart","type":"Chart","label":"各班报名人数","chart":{"kind":"bar","categories":["小班","中班","大班"],"series":[{"name":"已报名","values":[12,9,7]},{"name":"计划名额","values":[20,18,15]}]}},{"id":"trendAlert","type":"Alert","tone":"info","label":"统计说明","text":"以上为演示数据，实际以园务系统为准。"},{"id":"uploadGroup","type":"Group","label":"📎 补充材料上传","children":["uploader"]},{"id":"uploader","type":"FileUpload","label":"补充材料","bind":"/uploads","actionId":"upload","accept":["application/pdf","image/*"],"multiple":true,"buttonText":"选择补充材料","description":"合成测试文件入口"},{"id":"extraGroup","type":"Group","label":"🧩 补充采集控件","children":["relation","transportModes","emergencyContact","heightCm","enrollDate","channel"]},{"id":"relation","type":"Choice","label":"与幼儿关系","bind":"/extra/relation","inline":true,"options":[{"value":"父亲","label":"父亲"},{"value":"母亲","label":"母亲"},{"value":"祖辈","label":"祖辈"},{"value":"其他","label":"其他"}]},{"id":"transportModes","type":"Choice","label":"接送方式（可多选）","bind":"/extra/transportModes","multi":true,"inline":true,"options":[{"value":"步行","label":"步行"},{"value":"私家车","label":"私家车"},{"value":"校车","label":"校车"},{"value":"祖辈接送","label":"祖辈接送"}]},{"id":"emergencyContact","type":"TextInput","label":"紧急联系人","bind":"/extra/emergencyContact","placeholder":"姓名与关系"},{"id":"heightCm","type":"NumberInput","label":"身高","bind":"/extra/heightCm","unit":"cm","min":50,"max":150,"step":0.5},{"id":"enrollDate","type":"DateInput","label":"预计入园日期","bind":"/extra/enrollDate"},{"id":"channel","type":"Choice","label":"信息来源（下拉选择）","bind":"/extra/channel","display":"select","options":[{"value":"园所公众号","label":"园所公众号"},{"value":"社区公告","label":"社区公告"},{"value":"亲友推荐","label":"亲友推荐"},{"value":"到园咨询","label":"到园咨询"}]},{"id":"fsBack","type":"Button","label":"返回对话","actionId":"collapse","showIn":["fullscreen"]}],"actions":[{"id":"expand","kind":"local"},{"id":"collapse","kind":"local"},{"id":"submit","kind":"agent","read":["/child_name","/birth_date","/class_name","/guardian_name"]},{"id":"upload","kind":"agent"}]},"data":{"child_name":"李小雨","birth_date":"2023-05-12","class_name":"中班","guardian_name":"李海","draft":{"phone":"13900139000","pickupPerson":"","allergy":"花生过敏","needBus":false},"extra":{"relation":"父亲","transportModes":["步行","校车"],"emergencyContact":"王秀兰（奶奶）","heightCm":98.5,"enrollDate":"2026-09-01","channel":"园所公众号"},"uploads":[]}}
```

收到 `actionId=upload` 的续接时，只回复用户通过输入框回形针或文件选择器上传补充材料，不调用任何 MCP 工具、不新建登记卡。收到 `actionId=submit` 时才按下面的真实 MCP 契约调用登记工具。

## MCP 调用契约

登记动作确认后，使用当前 Agent 实际可见、映射到服务原始 MCP 工具 `student_enroll` 的工具名。Studio 可能为原始工具名加连接器别名；不要猜别名，也不要把 catalog code 当作模型可见名。

调用 `student_enroll` 时只传以下五个参数，不附加其他身份或授权字段：

| 参数 | 值来源 |
|---|---|
| `request_id` | 本次登记生成并保持稳定的请求键 |
| `child_name` | 当前确认的合成学生姓名 |
| `birth_date` | 当前确认的 `YYYY-MM-DD` 日期 |
| `class_name` | 当前确认的合成班级名称 |
| `guardian_name` | 确认卡片获准投影的 `/guardian_name` 值，**原样传递，不 trim、不改大小写、不改写、不以模型推断替换** |

工具 schema 不接受 `user_id`、service identity 或 namespace。MCP 服务端通过 bearer、固定服务身份 `kindergarten-test-service`、固定 synthetic namespace `kindergarten-test-namespace` 及 `request_id` 所有权执行授权；不得要求模型自报主体、在提示词里绕过授权、调用本地文件/数据库或改走非 MCP 写路径。只读 `request_status` 同样受这条服务身份、namespace 与请求所有权链保护；其参数只有 `request_id`。

## 成功、拒绝与未知结果

- 只有 `student_enroll` 的真实 MCP 成功结果（或对相同 `request_id` 的真实 `request_status` 返回的已登记结果）才可作为登记成功依据。使用服务返回的真实 `enrollment_id`、`recipient_id` 和登记值；绝不构造、猜测或从示例拼接 ID。
- 若 MCP 明确返回拒绝，按返回错误如实告知，不宣称写入成功。仅可用 `ui_update` 将卡片更新为真实 MCP 返回结果所支持的状态与字段。
- 若超时、断连或没有可核验的 MCP 结果，状态是未知，不得宣称成功/失败，不得自动重发 `student_enroll`，也不得换新 `request_id`。通过当前 Agent 实际可见的 `request_status` 对**同一个** `request_id` 作只读核对；只在它返回真实登记结果后显示动态 ID 或更新卡片。若仍无可核验结果，保留待核状态并说明不确定，不制造补全数据。

任何 `ui_update` 都只能以刚收到的真实 `student_enroll` 或 `request_status` 结果为依据；没有结果时不更新业务结果，不伪造回执、ID、成功状态或提示语路由。

## 真实成功后的回执卡

`student_enroll` 真实成功后，必须保留原登记卡，并调用 `ui_present` 创建一张新的「新生入园登记回执」卡；不能直接把 `draftReceipt` 当作成功回执。回执卡至少包含 `Stack` + `Receipt`，`Receipt.status` 使用 `succeeded`，`meta` 写入真实 `enrollment_id` 与 `recipient_id`，`items` 写入本次真实确认/返回的四个字段；不确定或未返回的字段写「待补充」，不得伪造。结构参考（把尖括号占位替换为真实返回值与真实确认值）：

```json
{"title":"新生入园登记回执","summary":"已收到真实登记结果，请核对。","view":{"modes":["inline"],"root":"main","components":[{"id":"main","type":"Stack","gap":10,"children":["receipt","note"]},{"id":"receipt","type":"Receipt","label":"📤 新生入园登记回执","status":"succeeded","summary":"真实 student_enroll 已成功返回。","meta":"登记编号：<enrollment_id> · 收件人：<recipient_id>","items":[{"label":"幼儿姓名","value":"李小雨","highlight":true},{"label":"出生日期","value":"2023-05-12"},{"label":"班级名称","value":"中班"},{"label":"监护人姓名","value":"李海"}]},{"id":"note","type":"Text","tone":"muted","segments":[{"text":"以上回执来自真实 MCP 返回。"}]}],"actions":[]},"data":{}}
```

不要继续使用示例中的默认姓名、日期或 ID 冒充真实结果。
