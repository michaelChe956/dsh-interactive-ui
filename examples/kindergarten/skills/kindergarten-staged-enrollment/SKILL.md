---
name: kindergarten-staged-enrollment
description: Use when the user asks to register a synthetic kindergarten enrollment; present one stage card at a time and submit each stage through the real submit_stage tool only after the user confirms that stage.
---

# 幼儿园三阶段合成登记

## 意图与边界

仅为本地隔离测试服务登记合成幼儿，分三个阶段收集字段：阶段 1 幼儿基本信息、阶段 2 监护人信息、阶段 3 健康与接送信息。每次提交调用真实 MCP 的 `submit_stage`，三阶段全部受理后才算登记完成。

本 Skill 自包含：四张卡的完整 JSON 骨架都在下文，不依赖任何其他登记 Skill，也不引用其他 Skill 的卡片结构。不得把真实儿童、真实监护人或生产数据送入本服务；不得把卡片确认当作业务授权；本 Skill 不做任何外部投递。

## 三个阶段与字段

| 阶段 | 字段 | JSON 类型 | 卡片输入组件 | 校验 |
|---|---|---|---|---|
| 1 · 幼儿基本信息 | `child_name` | string | `TextInput` | 去首尾空白后非空 |
| | `birth_date` | string | `DateInput` | `YYYY-MM-DD` |
| | `gender` | string | `Choice` | 枚举 `男` / `女` |
| | `class_name` | string | `Choice` | 枚举 `小班` / `中班` / `大班` |
| 2 · 监护人信息 | `guardian_name` | string | `TextInput` | 去首尾空白后非空 |
| | `guardian_relation` | string | `Choice` | 枚举 `父亲` / `母亲` / `其他监护人` |
| | `guardian_phone` | string | `TextInput` | 去首尾空白后非空（保持字符串，不得转数字） |
| | `siblings_count` | number | `NumberInput` | 非负整数，拒绝数字字符串 |
| 3 · 健康与接送信息 | `allergy_note` | string | `TextInput` | 去首尾空白后非空 |
| | `health_note` | string | `TextInput` | 去首尾空白后非空 |
| | `pickup_person` | string | `TextInput` | 去首尾空白后非空 |
| | `meal_preference` | string | `Choice` | 枚举 `普通餐` / `素食` / `清真餐` |

字段集合必须与当前阶段规格完全一致（不多不少），`fields` 的值类型按上表校验。

## 第一步：只展示阶段 1

用户发起登记（例如「我想登记一名新生」）时，**只**做一件事：用当前可见的 `ui_present` 呈现下面「阶段 1 卡」的骨架。

- 不调用任何业务工具（`submit_stage` / `request_status` 一律不调用）。
- 不用文字提问代替卡片。
- 不预建阶段 2 卡、阶段 3 卡或回执卡。
- 阶段 1 之前不调用 `request_status`，也不要求用户提供 `request_id`、`user_id`、服务身份或 namespace。

调用 `ui_present` 时传 JSON 对象，不加代码围栏、不字符串化、最外层闭合后不追加字符。

## 第二步：收到动作后才调用 submit_stage

收到 `IUI_AGENT_ACTION/1` 消息（恰好含 `actionId`、`baseRevision`、`operationId`、`projection`、`surfaceId`）后：

1. **只有** `actionId=submit_stage_N`（N=1/2/3）才进入本步骤。其他动作（例如 `upload`）一律不调用任何业务工具、不新建卡片、不改业务状态，只如实回复用户。
2. 消息里缺 `operationId` 时不调用 `submit_stage`，先向用户说明缺少动作标识。
3. 调用**本轮实际可见**的 `submit_stage`（Studio 可能加连接器前缀，以本轮工具清单为准，不猜别名、不用 catalog code 代替）。
4. **每张阶段卡的 `request_id` 固定为该卡第一次提交动作的 `operationId`。** 同一张卡在待核期间只认这一个键：用户再次点击同一张卡的提交按钮时，新消息里的 `operationId` 不作为新的 `request_id`——不重发、不换键、不另建流程（阶段 1 换键会新建一条流程与一条登记）。此时只能按原 `request_id` 查证，或请用户等待，不得用新键再提交一次。

参数映射：

| 参数 | 值来源 |
|---|---|
| `request_id` | 该卡**第一次**提交动作的 `operationId`，原样使用；同一张卡待核期间只认这一个键，再次点击得到的 `operationId` 不换键 |
| `stage` | 动作里的 N（1、2 或 3） |
| `flow_id` | 上一阶段返回的 `flow_id`；阶段 1 不传该字段 |
| `fields` | `projection` 中 `/stageN/<field>` 去掉 `/stageN/` 前缀后的键值，**保持 JSON 类型**（`siblings_count` 传数字，不加引号） |

`projection` 里出现演示路径（`/draft`、`/uploads`、`/extra`）时不要把它们塞进 `fields`；演示字段不是登记字段。`fields` 的键集合必须恰好等于当前阶段的四个字段名。

`request_id` 只是本次请求的幂等键，不是身份或权限声明；工具 schema 不接受 `user_id`、服务身份或 namespace，也不要自报主体。

## 第三步：按 next_stage 呈现下一张卡

`submit_stage` 成功返回 `next_stage` 时：

- 立即用 `ui_present` 呈现对应阶段的卡（阶段 2 卡 / 阶段 3 卡）。
- **不得改写 `next_stage` 的任何内容**：标题、摘要、字段名、字段标题、字段类型、选项清单、默认值一律取自返回值；`read` 路径逐字使用返回的 `read_paths`。
- 阶段 2 / 阶段 3 卡骨架里的 `{{next_stage.title}}`、`{{next_stage.summary}}`、`{{next_stage.submit_label}}` 是占位符，呈现前必须替换成 MCP 返回的对应原值（逐字，不改写、不润色、不自造）；字段标题、选项与默认值若与返回值不同，一律以返回值为准。
- 演示组件（`Grid`/`Metric`/`Table`/`Alert`/`Tabs`/`Chart`/`Form`/`FileUpload` 等）按本 Skill 内嵌的骨架生成，骨架里的演示数据与业务投影无关。
- 呈现后等待用户确认，**不自动推进**到下一阶段。
- 旧卡保留：不 `ui_update` 改旧卡、不 `ui_close`。

`submit_stage` 成功返回 `status:"completed"` 且带 `final_receipt` 时：呈现「回执卡」，**不再**调用 `submit_stage`，并按「成功与回执」一节宣告完成。

## 第四步：失败与未知结果

- 返回 `isError`（例如 `stage is out of order; expected stage N`、`fields must contain exactly ... for stage N`、`field <name> must be a number`）时，**如实报告错误并停止当前阶段**：不伪造成功、不跳阶段、不自造下一阶段字段、不立刻重发。
- 超时、断连或没有可核验结果时，状态是未知：不得宣称成功或失败。只用**同一个 `request_id`** 调用本轮实际可见的 `request_status` 作只读核对；只有它返回真实结果后才继续。查无结果或无权访问时，保留待核状态并告知用户不确定，**不自动重发、不换新 `request_id`**。
- **待核期间只查不写**：不再调用 `submit_stage`（用户再次点击同一张卡的提交按钮也不算新的一次提交），只用原 `request_id` 查证；阶段 1 待核时尤其不得用新的 `operationId` 再提交，那会新建流程与第二条登记。
- 阶段已被受理（已拿到该阶段的 `next_stage`）后**不得重复提交**同一阶段；重复提交同一 `request_id` 只会命中幂等冲突或顺序错误。

## 成功与回执

登记成功的唯一依据是真实的 `final_receipt`，有两种来源：

- `submit_stage` 阶段 3 直接返回的 `final_receipt`；
- 用**同一 `request_id`** 调用 `request_status` 查到的、含 `final_receipt` 的真实结果（此前结果未知的分支）。

两种来源同样处理：都要生成回执卡并宣告成功。`enrollment_id`、`recipient_id`、`receipt_id`、完成计数与 12 个业务字段都用返回值，不构造、不猜测、不用示例值冒充。

呈现回执卡时：

- 用真实 `enrollment_id` 与 `recipient_id` 替换回执卡中的占位符；真实值缺失时写「待补充」。
- 回执卡的 `actions` 为空数组，不含任何 `agent` 动作。
- 阶段卡里**不放**回执；回执只在 `final_receipt` 到达后单独创建一张新卡。

## 阶段 1 卡（完整骨架）

```json
{
  "title": "新生入园信息登记 · 阶段 1/3 · 幼儿基本信息",
  "summary": "请核对并填写阶段 1 的幼儿基本信息；确认后才调用真实 submit_stage（阶段 1）。",
  "view": {
    "modes": ["inline", "fullscreen"],
    "root": "main",
    "components": [
      {"id": "main", "type": "Stack", "gap": 12, "children": ["badge", "intro", "caseGroup", "stageGroup", "open", "precheckHead", "checks", "confirm", "source", "divider", "fsBack"]},
      {"id": "badge", "type": "Badge", "tone": "info", "text": "阶段 1/3 · 幼儿基本信息"},
      {"id": "intro", "type": "Text", "segments": [{"text": "✅ 请核对 ", "strong": true}, {"text": "阶段 1 · 幼儿基本信息"}, {"text": "，带 * 的字段为登记必填项。"}]},
      {"id": "caseGroup", "type": "Group", "label": "📂 本场景案例", "description": "2026 年秋季新生入园信息采集", "children": ["caseMeta", "caseFiles"]},
      {"id": "caseMeta", "type": "Text", "tone": "muted", "segments": [{"text": "编号 KG20261021001 · 阳光幼儿园 · 收集人 李老师"}]},
      {"id": "caseFiles", "type": "FileList", "label": "案例附件", "files": [{"id": "f1", "name": "新生入园信息登记表.xlsx", "size": 24576, "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}, {"id": "f2", "name": "儿童预防接种证.jpg", "size": 102400, "mimeType": "image/jpeg"}]},
      {"id": "stageGroup", "type": "Group", "label": "📝 阶段 1 · 幼儿基本信息", "description": "确认后提交到真实 submit_stage（阶段 1）", "children": ["childName", "birthDate", "genderChoice", "classChoice"]},
      {"id": "childName", "type": "TextInput", "label": "幼儿姓名", "bind": "/stage1/child_name", "writable": "user", "placeholder": "合成姓名"},
      {"id": "birthDate", "type": "DateInput", "label": "出生日期", "bind": "/stage1/birth_date", "writable": "user"},
      {"id": "genderChoice", "type": "Choice", "label": "性别", "bind": "/stage1/gender", "writable": "user", "inline": true, "options": [{"value": "男", "label": "男"}, {"value": "女", "label": "女"}]},
      {"id": "classChoice", "type": "Choice", "label": "班级", "bind": "/stage1/class_name", "writable": "user", "inline": true, "options": [{"value": "小班", "label": "小班"}, {"value": "中班", "label": "中班"}, {"value": "大班", "label": "大班"}]},
      {"id": "open", "type": "Button", "label": "⤢ 打开全屏核对", "actionId": "expand", "variant": "primary", "showIn": ["inline"]},
      {"id": "precheckHead", "type": "Text", "segments": [{"text": "🔍 实时预检", "strong": true}]},
      {"id": "checks", "type": "Issues", "bind": "/stage1", "rules": [{"path": "child_name", "when": "empty", "severity": "error", "message": "✗ 幼儿姓名为空"}, {"path": "birth_date", "when": "empty", "severity": "error", "message": "✗ 出生日期为空"}, {"path": "gender", "when": "empty", "severity": "warning", "message": "! 性别未选择"}, {"path": "class_name", "when": "empty", "severity": "error", "message": "✗ 班级名称为空"}, {"when": "always", "severity": "info", "message": "✓ 阶段 1 的四个字段请逐项确认"}], "verdict": {"score": {"full": 100, "error": 20, "warning": 5}, "blocked": "得分 {score} 分，存在 {errors} 项阻断项，请补齐。", "warn": "得分 {score} 分，无阻断项，存在 {warnings} 项提醒。", "pass": "得分 {score} 分，预检通过。"}},
      {"id": "confirm", "type": "ActionBar", "label": "提交将调用真实 submit_stage（阶段 1），请人工确认", "children": ["submitBtn", "editBtn"]},
      {"id": "submitBtn", "type": "Button", "label": "✓ 确认提交阶段 1", "actionId": "submit_stage_1", "variant": "primary"},
      {"id": "editBtn", "type": "Button", "label": "打开全屏核对", "actionId": "expand", "showIn": ["inline"]},
      {"id": "source", "type": "Text", "tone": "muted", "segments": [{"text": "📎 合成测试数据；确认前不会调用 submit_stage。"}]},
      {"id": "divider", "type": "Divider", "label": "园务信息"},
      {"id": "fsBack", "type": "Button", "label": "返回对话", "actionId": "collapse", "showIn": ["fullscreen"]}
    ],
    "actions": [
      {"id": "expand", "kind": "local"},
      {"id": "collapse", "kind": "local"},
      {"id": "submit_stage_1", "kind": "agent", "read": ["/stage1/child_name", "/stage1/birth_date", "/stage1/gender", "/stage1/class_name"]}
    ]
  },
  "data": {
    "stage1": {"child_name": "测试小沐", "birth_date": "2022-08-20", "gender": "女", "class_name": "小班"}
  }
}
```

## 阶段 2 卡（完整骨架）

`data.stage2` 的四个初值必须逐字换成 `next_stage.defaults` 的返回值；`read` 逐字使用 `next_stage.read_paths`；`prevTable` 的 `rows` 换成阶段 1 用户已确认的真实值。骨架里的 `{{next_stage.title}}`、`{{next_stage.summary}}`、`{{next_stage.submit_label}}` 必须替换成 MCP 返回的对应原值（逐字，不改写、不润色）；字段标题与选项若与返回值不同，也一律以返回值为准。

```json
{
  "title": "{{next_stage.title}}",
  "summary": "{{next_stage.summary}}",
  "view": {
    "modes": ["inline", "fullscreen"],
    "root": "main",
    "components": [
      {"id": "main", "type": "Stack", "gap": 12, "children": ["badge", "intro", "stageGroup", "metrics", "prevTable", "alert", "open", "confirm", "source", "fsBack"]},
      {"id": "badge", "type": "Badge", "tone": "info", "text": "{{next_stage.title}}"},
      {"id": "intro", "type": "Text", "segments": [{"text": "✅ 请核对 ", "strong": true}, {"text": "阶段 2 · 监护人信息"}, {"text": "；本卡只含阶段 2 的四个字段。"}]},
      {"id": "stageGroup", "type": "Group", "label": "📝 阶段 2 · 监护人信息", "description": "确认后提交到真实 submit_stage（阶段 2）", "children": ["guardianName", "guardianRelation", "guardianPhone", "siblingsCount"]},
      {"id": "guardianName", "type": "TextInput", "label": "监护人姓名", "bind": "/stage2/guardian_name", "writable": "user", "placeholder": "合成监护人"},
      {"id": "guardianRelation", "type": "Choice", "label": "与幼儿关系", "bind": "/stage2/guardian_relation", "writable": "user", "inline": true, "options": [{"value": "父亲", "label": "父亲"}, {"value": "母亲", "label": "母亲"}, {"value": "其他监护人", "label": "其他监护人"}]},
      {"id": "guardianPhone", "type": "TextInput", "label": "联系电话", "bind": "/stage2/guardian_phone", "writable": "user", "placeholder": "合成联系电话（保持字符串）"},
      {"id": "siblingsCount", "type": "NumberInput", "label": "兄弟姐妹数量", "bind": "/stage2/siblings_count", "writable": "user", "unit": "个", "min": 0, "step": 1},
      {"id": "metrics", "type": "Grid", "columns": 2, "gap": 12, "children": ["mStage", "mFields"]},
      {"id": "mStage", "type": "Metric", "label": "当前阶段", "value": "2/3"},
      {"id": "mFields", "type": "Metric", "label": "本阶段字段", "value": "4", "unit": "项"},
      {"id": "prevTable", "type": "Table", "label": "阶段 1 已确认值", "columns": ["字段", "值"], "headers": {"字段": "字段", "值": "值"}, "sortable": true, "rows": [{"字段": "幼儿姓名", "值": "测试小沐"}, {"字段": "出生日期", "值": "2022-08-20"}, {"字段": "性别", "值": "女"}, {"字段": "班级", "值": "小班"}], "pageSize": 5},
      {"id": "alert", "type": "Alert", "tone": "warning", "label": "合成数据与确认约束", "text": "以上为合成测试数据；确认前不调用 MCP 写入，阶段 1 的值已由用户确认。"},
      {"id": "open", "type": "Button", "label": "⤢ 打开全屏核对", "actionId": "expand", "variant": "primary", "showIn": ["inline"]},
      {"id": "confirm", "type": "ActionBar", "label": "提交将调用真实 submit_stage（阶段 2），请人工确认", "children": ["submitBtn", "editBtn"]},
      {"id": "submitBtn", "type": "Button", "label": "{{next_stage.submit_label}}", "actionId": "submit_stage_2", "variant": "primary"},
      {"id": "editBtn", "type": "Button", "label": "打开全屏核对", "actionId": "expand", "showIn": ["inline"]},
      {"id": "source", "type": "Text", "tone": "muted", "segments": [{"text": "📎 合成测试数据；确认前不会调用 submit_stage。"}]},
      {"id": "fsBack", "type": "Button", "label": "返回对话", "actionId": "collapse", "showIn": ["fullscreen"]}
    ],
    "actions": [
      {"id": "expand", "kind": "local"},
      {"id": "collapse", "kind": "local"},
      {"id": "submit_stage_2", "kind": "agent", "read": ["/stage2/guardian_name", "/stage2/guardian_relation", "/stage2/guardian_phone", "/stage2/siblings_count"]}
    ]
  },
  "data": {
    "stage2": {"guardian_name": "林海", "guardian_relation": "父亲", "guardian_phone": "138-0000-0000", "siblings_count": 1}
  }
}
```

## 阶段 3 卡（完整骨架）

`data.stage3` 的四个初值逐字换成 `next_stage.defaults` 的返回值；`read` 逐字使用 `next_stage.read_paths`。骨架里的 `{{next_stage.title}}`、`{{next_stage.summary}}`、`{{next_stage.submit_label}}` 必须替换成 MCP 返回的对应原值（逐字，不改写、不润色）；字段标题与选项若与返回值不同，也一律以返回值为准。`/draft` 与 `/uploads` 是演示数据，不进入 `read`，也不进入 `submit_stage` 的 `fields`。

阶段 3 卡的 `FileUpload` **不声明 `actionId`**：它只是一块附件展示区，没有选择入口，所以本卡没有 `upload` 动作。附件只能通过宿主授权的会话材料入口上传，卡片本身不接收文件、不搬运字节；宿主把用户已在会话里上传的文件引用写回 `/uploads` 后，卡片才显示新条目。不要用 `agent` 动作冒充文件上传：宿主会拒绝携带文件选择载荷的 `agent` 动作（普通 `agent` 动作不接受额外输入），因此这里不声明任何上传动作。

```json
{
  "title": "{{next_stage.title}}",
  "summary": "{{next_stage.summary}}",
  "view": {
    "modes": ["inline", "fullscreen"],
    "root": "main",
    "components": [
      {"id": "main", "type": "Stack", "gap": 12, "children": ["badge", "intro", "stageGroup", "tabs", "open", "confirm", "source", "fsBack"]},
      {"id": "badge", "type": "Badge", "tone": "info", "text": "{{next_stage.title}}"},
      {"id": "intro", "type": "Text", "segments": [{"text": "✅ 请核对 ", "strong": true}, {"text": "阶段 3 · 健康与接送信息"}, {"text": "；本卡只含阶段 3 的四个字段。"}]},
      {"id": "stageGroup", "type": "Group", "label": "📝 阶段 3 · 健康与接送信息", "description": "确认后提交到真实 submit_stage（阶段 3）", "children": ["allergyNote", "healthNote", "pickupPerson", "mealChoice"]},
      {"id": "allergyNote", "type": "TextInput", "label": "过敏说明", "bind": "/stage3/allergy_note", "writable": "user", "placeholder": "合成过敏说明"},
      {"id": "healthNote", "type": "TextInput", "label": "健康说明", "bind": "/stage3/health_note", "writable": "user", "placeholder": "合成健康说明"},
      {"id": "pickupPerson", "type": "TextInput", "label": "接送人", "bind": "/stage3/pickup_person", "writable": "user", "placeholder": "合成接送人"},
      {"id": "mealChoice", "type": "Choice", "label": "餐食偏好", "bind": "/stage3/meal_preference", "writable": "user", "inline": true, "options": [{"value": "普通餐", "label": "普通餐"}, {"value": "素食", "label": "素食"}, {"value": "清真餐", "label": "清真餐"}]},
      {"id": "tabs", "type": "Tabs", "label": "健康与接送", "options": [{"value": "tabHealth", "label": "健康信息"}, {"value": "tabPickup", "label": "接送信息"}], "children": ["tabHealth", "tabPickup"]},
      {"id": "tabHealth", "type": "Stack", "gap": 12, "children": ["demoChart", "demoAlert"]},
      {"id": "demoChart", "type": "Chart", "label": "各班健康备注条数（演示）", "chart": {"kind": "bar", "categories": ["小班", "中班", "大班"], "series": [{"name": "演示数值", "values": [6, 4, 5]}]}},
      {"id": "demoAlert", "type": "Alert", "tone": "info", "label": "演示数据", "text": "以上为演示统计，不参与登记写入。"},
      {"id": "tabPickup", "type": "Stack", "gap": 12, "children": ["draftForm", "uploadGroup"]},
      {"id": "draftForm", "type": "Form", "bind": "/draft", "writable": "user", "label": "补充接送信息", "badge": "已人工修改 {edited} 项", "schema": {"type": "object", "required": ["phone"], "properties": {"phone": {"type": "string", "title": "联系电话"}, "pickupPerson": {"type": "string", "title": "日常接送人"}, "allergy": {"type": "string", "title": "过敏史"}, "needBus": {"type": "boolean", "title": "需要校车接送"}}}, "fieldMeta": [{"path": "/draft/phone", "label": "联系电话", "group": "补充信息", "writable": "user"}, {"path": "/draft/pickupPerson", "label": "日常接送人", "group": "补充信息", "writable": "user"}, {"path": "/draft/allergy", "label": "过敏史", "group": "补充信息", "writable": "user"}, {"path": "/draft/needBus", "label": "需要校车接送", "group": "补充信息", "writable": "user"}]},
      {"id": "uploadGroup", "type": "Group", "label": "📎 补充材料", "children": ["uploader"]},
      {"id": "uploader", "type": "FileUpload", "label": "补充材料", "bind": "/uploads", "accept": ["application/pdf", "image/*"], "multiple": true, "description": "附件展示区：文件经会话材料入口上传，宿主写回 /uploads 后此处显示"},
      {"id": "open", "type": "Button", "label": "⤢ 打开全屏核对", "actionId": "expand", "variant": "primary", "showIn": ["inline"]},
      {"id": "confirm", "type": "ActionBar", "label": "提交将调用真实 submit_stage（阶段 3），请人工确认", "children": ["submitBtn", "editBtn"]},
      {"id": "submitBtn", "type": "Button", "label": "{{next_stage.submit_label}}", "actionId": "submit_stage_3", "variant": "primary"},
      {"id": "editBtn", "type": "Button", "label": "打开全屏核对", "actionId": "expand", "showIn": ["inline"]},
      {"id": "source", "type": "Text", "tone": "muted", "segments": [{"text": "📎 合成测试数据；确认前不会调用 submit_stage。"}]},
      {"id": "fsBack", "type": "Button", "label": "返回对话", "actionId": "collapse", "showIn": ["fullscreen"]}
    ],
    "actions": [
      {"id": "expand", "kind": "local"},
      {"id": "collapse", "kind": "local"},
      {"id": "submit_stage_3", "kind": "agent", "read": ["/stage3/allergy_note", "/stage3/health_note", "/stage3/pickup_person", "/stage3/meal_preference"]}
    ]
  },
  "data": {
    "stage3": {"allergy_note": "无", "health_note": "无", "pickup_person": "测试家长", "meal_preference": "普通餐"},
    "draft": {"phone": "13900139000", "pickupPerson": "测试家长", "allergy": "无", "needBus": false},
    "uploads": []
  }
}
```

## 回执卡（完整骨架）

只在阶段 3 真实返回 `final_receipt` 后创建。把占位符换成 `final_receipt` 的真实返回值；缺失或不确定的字段写「待补充」，不要用示例值冒充。

```json
{
  "title": "新生入园登记回执",
  "summary": "阶段 3 已由真实 submit_stage 完成；以下回执取自真实 final_receipt。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      {"id": "main", "type": "Stack", "gap": 10, "children": ["receipt", "note"]},
      {"id": "receipt", "type": "Receipt", "label": "📤 新生入园登记回执", "status": "succeeded", "summary": "真实 submit_stage 阶段 3 已返回 final_receipt。", "meta": "登记编号：{{enrollment_id}} · 收件人：{{recipient_id}}", "items": [{"label": "登记编号", "value": "{{enrollment_id}}", "highlight": true}, {"label": "监护人收件人", "value": "{{recipient_id}}"}, {"label": "幼儿姓名", "value": "{{child_name}}"}, {"label": "出生日期", "value": "{{birth_date}}"}, {"label": "性别", "value": "{{gender}}"}, {"label": "班级", "value": "{{class_name}}"}, {"label": "监护人姓名", "value": "{{guardian_name}}"}, {"label": "与幼儿关系", "value": "{{guardian_relation}}"}, {"label": "联系电话", "value": "{{guardian_phone}}"}, {"label": "兄弟姐妹数量", "value": "{{siblings_count}}"}, {"label": "过敏说明", "value": "{{allergy_note}}"}, {"label": "健康说明", "value": "{{health_note}}"}, {"label": "接送人", "value": "{{pickup_person}}"}, {"label": "餐食偏好", "value": "{{meal_preference}}"}]},
      {"id": "note", "type": "Text", "tone": "muted", "segments": [{"text": "以上回执来自真实 MCP 返回；登记请求键：{{request_id}}。"}]}
    ],
    "actions": []
  },
  "data": {}
}
```

## 演示路径与投影边界

- 每张阶段卡的 `read` 恰好四条，且只包含本阶段 `/stageN/<field>` 四条路径。
- `/draft`、`/uploads` 只能出现在演示组件（`Form`、`FileUpload`）上，**不得**进入任何动作的 `read`，也不得进入 `submit_stage` 的 `fields`。
- 阶段 3 卡不声明任何上传动作：附件只经宿主授权的会话材料入口进入，卡片不接收文件；收到任何 `upload` 或其他非 `submit_stage_N` 动作，都不调用业务工具、不新建卡片。
- 演示组件的展示文字、统计数值、案例附件是演示数据，永不进入业务投影。
- 每张阶段卡的 `expand`/`collapse` 是 `local` 动作，只切换全屏与行内视图，不触发任何业务工具。
