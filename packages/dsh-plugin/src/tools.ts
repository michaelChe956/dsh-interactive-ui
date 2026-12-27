/**
 * 模型侧工具面：ui_present、ui_update、ui_close（P04，原生与 Studio 共用）。
 *
 * 模型只能描述展示意图。本模块只做三件事：根调用门禁、把完整参数原样交给注入的命令接收方、
 * 把回执整理成模型可读的短文本与不含敏感字段的 meta。身份、会话与调用号一律取自执行上下文，
 * 不取自模型参数；卡片是否真的建起来由接收方（原生宿主或 Studio 桥接）决定。
 *
 * 这里不导入任何 DSH 运行时值（只有类型）：宿主登记工具只需要一个 ToolDefinition 形状的对象，
 * 参数校验与 JSON Schema 都在本模块内完成，因此本模块可以在没有安装 DSH 的环境里单测。
 */
import { canonicalize } from '@iui/protocol';
import type { IUIErrorCode } from '@iui/protocol';
import type { ContentBlock, JsonValue, JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';

export type { ContentBlock, JsonValue, ToolDefinition, ToolRunContext };

/** 本插件在 tool/result 的 meta 里留下的协议标记；客户端只认带这个标记的结果。 */
export const IUI_META_MARK = 'iui/1.0';

export const PRESENT_TOOL = 'ui_present';
export const UPDATE_TOOL = 'ui_update';
export const CLOSE_TOOL = 'ui_close';
export const SURFACE_TOOLS: readonly string[] = [PRESENT_TOOL, UPDATE_TOOL, CLOSE_TOOL];

export type SurfaceToolName = typeof PRESENT_TOOL | typeof UPDATE_TOOL | typeof CLOSE_TOOL;

/** 一次工具调用的可信上下文：全部取自宿主的执行上下文。 */
export interface CommandContext {
  callId: string;
  rootCallId: string | undefined;
  toolName: string;
  /** 调用它的 Agent 所在会话；没有 Agent 时为 undefined。 */
  sessionId: string | undefined;
  /** 该会话是否是子代理会话。 */
  sessionIsSubagent: boolean;
  signal: AbortSignal | undefined;
}

export interface ToolCommand {
  tool: SurfaceToolName;
  /** 该次工具调用的完整参数对象，原样透传。 */
  args: Record<string, unknown>;
}

/** 命令被宿主接收后的回执。 */
export interface CommandReceipt {
  surfaceId: string;
  revision: number;
  /** 创建这次卡片的工具调用号；更新与关闭的回执也带回它，客户端据此把结果归并到同一张卡。 */
  anchorCallId: string;
}

/** 命令被拒绝的原因：协议逻辑码加安全说明，不带任何业务数据。 */
export interface CommandFailure {
  code: IUIErrorCode;
  message: string;
  path?: string;
  detail?: string;
}

/** 命令被拒绝时抛出的错误；code 是协议逻辑码。 */
export class CommandRejectedError extends Error {
  readonly code: IUIErrorCode;
  readonly path: string | undefined;
  readonly detail: string | undefined;

  constructor(failure: CommandFailure) {
    super(failure.message);
    this.name = 'CommandRejectedError';
    this.code = failure.code;
    this.path = failure.path;
    this.detail = failure.detail;
  }
}

/**
 * 命令接收方：原生宿主与 Studio 桥接各提供一个实现。
 * 受理成功返回回执；拒绝时抛出带协议逻辑码的错误，模型看到的是失败结果而不是成功卡。
 */
export interface CommandSink {
  accept(command: ToolCommand, context: CommandContext): Promise<CommandReceipt>;
}

/** 根调用门禁的入参：根调用号可以缺省（宿主总会给出，测试与桥接侧可不给）。 */
export interface RootCallView {
  readonly callId: string;
  readonly rootCallId?: string | undefined;
  readonly agent?: ToolRunContext['agent'] | undefined;
  readonly parent?: unknown;
}

/** 根调用门禁：有 Agent、没有父调用、根调用号为空或等于本次调用号。 */
export function isRootCall(exec: RootCallView): boolean {
  return (
    exec.agent !== undefined &&
    exec.parent === undefined &&
    (exec.rootCallId === undefined || exec.rootCallId === exec.callId)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从执行上下文取命令所需的全部可信事实；模型参数里的同名字段一律不看。 */
export function commandContextOf(exec: ToolRunContext): CommandContext {
  return {
    callId: String(exec.callId),
    rootCallId: exec.rootCallId === undefined ? undefined : String(exec.rootCallId),
    toolName: exec.name,
    sessionId: exec.agent === undefined ? undefined : String(exec.agent.session.id),
    sessionIsSubagent: exec.agent?.session.header.origin === 'subagent',
    signal: exec.signal,
  };
}

function rejected(code: IUIErrorCode, message: string, extra: Pick<CommandFailure, 'path' | 'detail'> = {}): CommandRejectedError {
  return new CommandRejectedError({ code, message, ...extra });
}

function argsError(message: string, path: string): CommandRejectedError {
  return rejected('INVALID_FIELD', message, { path });
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '';
}

/** 回执的规范值：模型可读的短文本由 render 另行生成，这里只放可持久化的安全字段。 */
interface ToolValue {
  ok: true;
  surfaceId: string;
  revision: number;
  anchorCallId: string;
}

const VALUE_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    surfaceId: { type: 'string' },
    revision: { type: 'integer' },
    anchorCallId: { type: 'string' },
  },
  required: ['ok', 'surfaceId', 'revision', 'anchorCallId'],
  additionalProperties: false,
};

function valueOf(receipt: CommandReceipt): ToolValue {
  return {
    ok: true,
    surfaceId: receipt.surfaceId,
    revision: receipt.revision,
    anchorCallId: receipt.anchorCallId,
  };
}

function metaOf(kind: 'present' | 'update' | 'close', value: JsonValue): JsonValue {
  const record = isPlainObject(value) ? value : {};
  return {
    iui: IUI_META_MARK,
    kind,
    surfaceId: textOf(record.surfaceId),
    revision: typeof record.revision === 'number' ? record.revision : 0,
    anchorCallId: textOf(record.anchorCallId),
  };
}

/** 模型参数的结构校验：只看本工具声明的顶层键，完整判定留给宿主。 */
function checkArgs(tool: SurfaceToolName, args: unknown): Record<string, unknown> {
  if (!isPlainObject(args)) throw argsError('工具参数必须是普通对象', `/${tool}`);
  for (const key of ['tenantId', 'actorId', 'sessionId', 'callId', 'permissions', 'storagePath']) {
    if (Object.hasOwn(args, key)) {
      throw rejected('INVALID_FIELD', `模型不能指定身份、路径或权限：${key}`, { path: `/${tool}/${key}` });
    }
  }
  return args;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) throw argsError(`${key} 必须是非空字符串`, `/${key}`);
  return value;
}

function requireInteger(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw argsError(`${key} 必须是非负安全整数`, `/${key}`);
  }
  return value;
}

function requireObject(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = args[key];
  if (!isPlainObject(value)) throw argsError(`${key} 必须是对象`, `/${key}`);
  return value;
}

/* 参数原样透传给宿主：Studio 会核对命令载荷与模型工具调用逐字节一致，不能在这里改写参数。 */

const VIEW_SCHEMA: JsonSchemaNode = {
  type: 'object',
  description: '内联视图（JSON 对象，不是字符串）：{ modes, root, components, actions }',
  properties: {
    modes: { type: 'array', items: { type: 'string' }, description: '视图模式：inline / fullscreen' },
    root: { type: 'string', description: '根组件 ID' },
    components: { type: 'array', items: { type: 'object' }, description: '组件数组' },
    actions: { type: 'array', items: { type: 'object' }, description: '动作数组' },
  },
  required: ['modes', 'root', 'components', 'actions'],
};

const DATA_SCHEMA: JsonSchemaNode = {
  type: 'object',
  description: '初始数据对象（可选）',
};

async function dispatch(
  sink: CommandSink,
  exec: ToolRunContext,
  tool: SurfaceToolName,
  args: Record<string, unknown>,
): Promise<ToolValue> {
  if (!isRootCall(exec)) {
    throw rejected('ROOT_CALL_REQUIRED', '只能在根会话且没有父调用时使用交互卡片工具');
  }
  exec.signal.throwIfAborted();
  const receipt = await sink.accept({ tool, args }, commandContextOf(exec));
  if (
    typeof receipt.surfaceId !== 'string' ||
    receipt.surfaceId.length === 0 ||
    !Number.isSafeInteger(receipt.revision) ||
    receipt.revision < 0 ||
    typeof receipt.anchorCallId !== 'string' ||
    receipt.anchorCallId.length === 0
  ) {
    throw rejected('HOST_UNAVAILABLE', '宿主没有给出有效的卡片回执');
  }
  return valueOf(receipt);
}

function textBlock(text: string): ContentBlock[] {
  return [{ type: 'text', text }];
}

interface ToolSpec {
  name: SurfaceToolName;
  description: string;
  parameters: JsonSchemaNode;
  check(args: Record<string, unknown>): void;
  render(args: unknown, value: JsonValue): ContentBlock[];
  metaKind: 'present' | 'update' | 'close';
}

const ANY_JSON: JsonSchemaNode = {};

const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: PRESENT_TOOL,
    description:
      '在当前会话正文里创建一张可交互的卡片（内联组件与数据）。用户可以直接在卡片上编辑、保存并继续对话。'
      + '何时使用：用户需要选择、确认、填写或核对内容时调用，例如让用户在几个选项里挑选、确认一项操作、填写表单或核对信息。'
      + '这时直接调用本工具，不要用文字罗列选项让用户回复，也不要自己写界面代码。'
      + '参数：title（标题）、summary（一句话摘要）、view（组件树：root、components、actions、modes）、'
      + 'data（初始数据，可选）。只能描述展示意图，不能指定身份、路径或权限。'
      + 'Form 的字段初值必须与 schema.type 一致：string 传字符串（纯数字编号也不能传数值），number/integer 传数值，boolean 传 true/false，未填写可省略或传 null。'
      + '每次调用只提交一个 JSON 对象，不使用代码围栏。'
      + 'view 和 data（如提供）直接传对象，不要字符串化；最外层对象闭合后不追加任何字符。'
      + '常用展示属性：Grid 用 columns 与 widths（列宽权重数组）控制列数与列宽；'
      + 'Choice 用 display: "select" 显示为下拉选择框；组件用 showIn: ["inline"] 或 ["fullscreen"] 只在对应视图模式显示。'
      + '卡片在本回合结束后仍保持开放；用户操作卡片并继续对话时保留这张卡片，不需要关闭。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '卡片标题，120 字符以内' },
        summary: { type: 'string', description: '一句话摘要，500 字符以内' },
        view: VIEW_SCHEMA,
        data: DATA_SCHEMA,
      },
      required: ['title', 'summary', 'view'],
    },
    check(args) {
      requireString(args, 'title');
      requireString(args, 'summary');
      requireObject(args, 'view');
      if (args.data !== undefined) requireObject(args, 'data');
    },
    render: (args, value) => {
      const title = isPlainObject(args) && typeof args.title === 'string' ? args.title : '';
      const record = isPlainObject(value) ? value : {};
      return textBlock(
        `卡片已创建：${title || '（无标题）'}（卡片 ${textOf(record.surfaceId)}，版本 ${String(record.revision)}）。`
        + '用户可以在卡片上操作；需要更新时用 ui_update 并带上这个卡片 ID 与版本。',
      );
    },
    metaKind: 'present',
  },
  {
    name: UPDATE_TOOL,
    description:
      '更新本会话里一张仍然开放的卡片中允许 AI 写入的值。'
      + '何时使用：卡片已经由 ui_present 创建，需要根据新的信息改动卡内允许 AI 写入的值时调用；'
      + '需要用户做新的选择或确认时，仍然用卡片上的动作，不要改用文字问答。'
      + '参数：surfaceId、baseRevision（卡片当前版本，取自最近一次创建或更新回执）、'
      + 'changes（[{ op: "set", path, value }] 或 [{ op: "reset", path }] 或 [{ op: "resetAll" }]）。'
      + '不能修改动作、权限、字段类型或用户改过的值；版本冲突时按错误说明里的当前版本重试，不要反复猜版本；'
      + '换模板请用 ui_present 另建一张卡。',
    parameters: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string', description: 'ui_present 回执里的卡片 ID' },
        baseRevision: { type: 'integer', description: '卡片当前版本，取自最近一次创建或更新回执' },
        changes: { ...ANY_JSON, description: '变更数组' },
      },
      required: ['surfaceId', 'baseRevision', 'changes'],
    },
    check(args) {
      requireString(args, 'surfaceId');
      requireInteger(args, 'baseRevision');
      const changes = args.changes;
      if (!Array.isArray(changes)) throw argsError('changes 必须是数组', '/changes');
    },
    render: (_args, value) => {
      const record = isPlainObject(value) ? value : {};
      return textBlock(`卡片 ${textOf(record.surfaceId)} 已更新到版本 ${String(record.revision)}。`);
    },
    metaKind: 'update',
  },
  {
    name: CLOSE_TOOL,
    description:
      '关闭本会话里一张仍然开放的展示卡，使其只读。'
      + '何时使用：只有用户明确要求关闭、或这张卡片已被新卡替代不再需要时才调用；'
      + '用户点了卡片动作并继续对话属于非终结流程，请保留原卡，不要关闭。'
      + '参数：surfaceId、baseRevision（卡片当前版本，取自最近一次创建或更新回执）、reason。'
      + '卡片上有用户改过的值（人工保护）或含业务写动作时不能关闭；版本冲突时不要反复猜版本重试；'
      + '不能撤销已经提交的业务操作。',
    parameters: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string', description: 'ui_present 回执里的卡片 ID' },
        baseRevision: { type: 'integer', description: '卡片当前版本，取自最近一次创建或更新回执' },
        reason: { type: 'string', description: '关闭原因' },
      },
      required: ['surfaceId', 'baseRevision', 'reason'],
    },
    check(args) {
      requireString(args, 'surfaceId');
      requireInteger(args, 'baseRevision');
      requireString(args, 'reason');
    },
    render: (_args, value) => {
      const record = isPlainObject(value) ? value : {};
      return textBlock(`卡片 ${textOf(record.surfaceId)} 已关闭（版本 ${String(record.revision)}）。`);
    },
    metaKind: 'close',
  },
];

/**
 * 登记三个工具。不注册 ui_execute，也不重复注册短问答（继续沿用宿主的 ask_user_question）。
 * 工具结果里的 meta 只放协议标记、卡片 ID、版本与锚定调用号。
 */
export function registerTools(
  ctx: { tools: { register(definition: ToolDefinition): unknown } },
  sink: CommandSink,
): () => void {
  const disposers = TOOL_SPECS.map((spec) => {
    const definition: ToolDefinition = {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: {
        schema: VALUE_SCHEMA,
        render: (args, value) => spec.render(args, value),
        presentationMeta: (_args, value) => metaOf(spec.metaKind, value),
      },
      async execute(args, exec) {
        const checked = checkArgs(spec.name, args);
        spec.check(checked);
        return dispatch(sink, exec, spec.name, checked);
      },
    };
    const dispose = ctx.tools.register(definition);
    return () => {
      if (typeof dispose === 'function') dispose();
    };
  });
  return () => {
    for (const dispose of disposers.splice(0)) dispose();
  };
}

/** 三个工具的定义，按登记顺序；供宿主自检与测试读取。 */
export function toolDefinitions(sink: CommandSink): ToolDefinition[] {
  const registered: ToolDefinition[] = [];
  registerTools({ tools: { register: (definition) => { registered.push(definition); } } }, sink);
  return registered;
}

/** 把工具参数按规范 JSON 序列化；不可规范化时返回 null（发送前本地判定用）。 */
export function canonicalArgs(args: unknown): string | null {
  try {
    return canonicalize(args);
  } catch {
    return null;
  }
}
