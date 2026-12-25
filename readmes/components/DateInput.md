# DateInput 日期输入

需要用户给出一个日期或日期时间时使用：出生日期、预约日期、到访时间。同一组件有两种形态：`date` 选日期，`date-time` 填带时区的完整时刻。

## 基础用法

入园助手请家长核对孩子的姓名与出生日期。用户在卡片里改完，点「确认提交」后，姓名与出生日期随动作投影回到 Agent，Agent 再据此调用登记服务。

```json
{
  "title": "新生入园信息登记",
  "summary": "请核对孩子姓名与出生日期，确认后再提交登记。",
  "view": {
    "modes": ["inline"],
    "root": "main",
    "components": [
      { "id": "main", "type": "Stack", "children": ["child_name", "birth_date", "submit"] },
      { "id": "child_name", "type": "TextInput", "label": "孩子姓名", "bind": "/child_name", "writable": "user", "required": true },
      { "id": "birth_date", "type": "DateInput", "label": "出生日期", "bind": "/birth_date", "writable": "user", "min": "2015-01-01", "max": "2026-12-31", "description": "按出生证明填写" },
      { "id": "submit", "type": "Button", "label": "确认提交", "actionId": "submit" }
    ],
    "actions": [
      { "id": "submit", "kind": "agent", "read": ["/child_name", "/birth_date"] }
    ]
  },
  "data": { "child_name": "林小满", "birth_date": "2022-08-20" }
}
```

## 属性

| 属性 | 类型/可选值 | 必填或默认 | 含义 |
| --- | --- | --- | --- |
| `id` | 字符串 | 必填 | 组件唯一标识；`root`、`children`、`actionId` 都用它互相引用，规则见 [组件解剖](../anatomy.md) |
| `type` | 固定为 `DateInput` | 必填 | 组件类型，决定渲染成日期输入 |
| `label` | 字符串 | 可选，缺省显示「未命名字段」 | 字段名，显示在输入框上方 |
| `bind` | 受限 JSON Pointer，如 `/birth_date` | 必填 | 绑定的数据路径；必须在 `data` 里已经存在 |
| `writable` | `user` / `ai` / `both` / `none` | 可选，缺省 `user` | 谁可以改这个值，见下文「只读与权限」 |
| `description` | 字符串 | 可选 | 字段下方的说明文字 |
| `required` | 布尔 | 可选，缺省 `false` | 标成必填，显示星号并写入原生必填属性 |
| `format` | `date` / `date-time` | 可选，缺省 `date` | `date` 是日历选择，`date-time` 是带时区的时刻文本 |
| `min` | 字符串，`YYYY-MM-DD` | 可选；`format` 为 `date-time` 时不生效 | 可选日期的最早一天 |
| `max` | 字符串，`YYYY-MM-DD` | 可选；`format` 为 `date-time` 时不生效 | 可选日期的最晚一天 |
| `status` | `ok` / `warn` / `err` | 可选 | 字段的展示状态，例如标红 |
| `issues` | 数组，元素为 `{ "severity": "error", "message": "…" }` | 可选 | 声明的问题清单，显示在字段下方；`severity` 可取 `error` / `warning` / `info`，省略时按 `error` 处理 |
| `actionId` | 字符串 | 可选 | 引用 `view.actions` 里的动作 id；输入框本身不发动作，这个属性一般留给按钮用 |

## 交互与数据

### 日期与日期时间的差异

| | `format: "date"`（缺省） | `format: "date-time"` |
| --- | --- | --- |
| 控件 | 原生日期控件，用户从日历里选 | 一段可编辑文本，直接键入完整时刻 |
| 值格式 | `2022-08-20` | `2022-08-20T09:30:00+08:00` |
| 写回时机 | 选中或清空就写回 | 失去焦点才写回；单行里按回车会失焦，等于提交 |
| `min` / `max` | 约束日历里可选的范围 | 不生效，不做范围校验 |
| 清空 | 写回 `null` | 写回 `null` |

- 原生日期控件给不出秒与时区偏移，所以 `date-time` 改用可编辑文本：内容原样写回，不裁剪、不改写，前后多余的空格也会一起存进去。
- `date-time` 的占位提示是 `YYYY-MM-DDTHH:mm:ss±HH:mm`：秒要写，末尾的 `Z` 或 `±HH:mm` 也要写，缺一不可。用东八区就写 `+08:00`。
- `date-time` 的文本不能换行；粘贴进来的富文本只取其中的文字。
- 写入被拒时，`date-time` 的原文同样留在控件里并标成「未保存」，不会被自动抹掉；字段右上角出现还原按钮，点它就回到原值。

要收「日期 + 时间」，把 `format` 写成 `date-time` 即可，其余属性与 `date` 形态一样：

```text
{ "id": "visit_at", "type": "DateInput", "label": "到访时间", "bind": "/visit_at", "writable": "user", "format": "date-time" }
```

### 值格式与写回时机

- 写回的是字符串：`"2022-08-20"`、`"2022-08-20T09:30:00+08:00"`。初值也要给字符串，不要给数字或时间戳。
- 用户清空控件时写回 `null`，不是空字符串。
- 协议对这条绑定路径按字符串类型接收，`date-time` 的文本形状（秒、时区偏移）不会在这里校验；要让宿主强制形状，可以在同一张卡里用 `Form` 绑到同一条路径，并在它的 schema 上写 `format: "date-time"`，协议的取值格式校验只作用在表单的绑定子树上。

### 只读与权限

- `writable` 缺省是 `user`：用户在卡片里可以直接改。
- `none` 与 `ai` 在卡片里按只读展示：值仍然会出现在动作投影里，但用户改不了。`ai` 是留给 Agent 用 `ui_update` 回写的位置，`none` 表示只展示、不回写。
- 只读时按原样文字展示：日期仍是 `2022-08-20`，日期时间仍是带偏移的完整串。

### 常见错误

- 要收「日期 + 时间」却忘了写 `format: "date-time"`：用户只能选到日期，时间丢失，收到的值里没有时刻。
- `date-time` 写成 `2022-08-20 09:30`：少了秒、少了时区偏移。规范写法是 `2022-08-20T09:30:00+08:00`，中间的 `T` 是大写。
- 给 `date-time` 设 `min` / `max` 期待它限范围：这一形态不读这两个属性，范围约束不会生效；需要范围就用 `date` 形态，或者在业务侧校验。
- `min` / `max` 写成 `2022/08/20` 这种斜杠格式：原生日期控件只认 `YYYY-MM-DD`，认不出的值会被控件忽略。
- 初值写成数字：这个绑定路径的声明类型是字符串，协议按现值类型判断后续变更，用户改成日期字符串后会被拒（报「变更值类型不符」）。
- `date-time` 里刚敲完就点确认：这段文本是失焦时才写回的。点确认按钮会让输入框先失焦再触发动作，正常不会丢；要用回车提交时，按回车同样会失焦写回。
- `format` 写成 `datetime` 之类的名字：只认 `date` 与 `date-time`，写错时这一项的属性校验不通过，卡片上落成「无法显示的内容」。

### 相关组件

- [文本输入](TextInput.md)：身份证号、单号这类固定格式的编号。
- [数字输入](NumberInput.md)：与日期一起出现的数量，如预约人数。

动作的种类与 `read` 的语义见 [动作与回执](../actions.md)。
