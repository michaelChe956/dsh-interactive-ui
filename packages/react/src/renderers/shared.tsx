/**
 * 内置渲染器共用的工具与字段控件。
 *
 * 控件只认两样东西：获准切片里的当前值，和交到控件手上的 emit。改动一律发编辑或还原意图，由外壳复核后
 * 交给控制器；渲染器不另判格式，值合不合法由协议决定。被拒时播报控制器透传的说明：文字控件把原文留在
 * 控件里并按卡暂存（不裁剪、不回滚，标未保存，用户改对或还原后清除），其余控件撤回输入。
 * 已改标记跟随控制器的权威状态：外壳发放人工保护路径，单项还原、全量还原与远端撤掉保护都即时反映；
 * 宿主保存后没有带回保护标志时，只要字段上还是本人写的值就保留。
 */
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { canonicalize, type Component, type FieldMeta } from '@iui/protocol';
import {
  HumanTouchedContext,
  isPlainObject,
  refusedInput,
  setRefusedInput,
  type AddressSlice,
  type DeepReadonly,
  type RefusedInput,
  type RendererContext,
} from '../catalog.js';

/** 组件声明：协议固定属性加渲染器自有属性。 */
export type Props = Readonly<Component>;

export type Emit = RendererContext['emit'];

export const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(' ');

export const isText = (value: unknown): value is string => typeof value === 'string';
export const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export const optionalText = (value: unknown): boolean => value === undefined || isText(value);
export const optionalFlag = (value: unknown): boolean => value === undefined || typeof value === 'boolean';
export const isCount = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** 枚举属性：取允许值之一，否则用缺省值。 */
export function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  for (const candidate of allowed) {
    if (candidate === value) {
      return candidate;
    }
  }
  return fallback;
}

export function optionalPick<T extends string>(value: unknown, allowed: readonly T[]): boolean {
  return value === undefined || allowed.some((candidate) => candidate === value);
}

const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** 协议的受限 JSON Pointer：以斜杠开头，每一段非空、不含波浪号、不是原型链字段名。 */
export const isPointer = (value: unknown): value is string =>
  isText(value) &&
  value.startsWith('/') &&
  value
    .slice(1)
    .split('/')
    .every((segment) => segment.length > 0 && !segment.includes('~') && !FORBIDDEN_KEYS.includes(segment));

/** 把任意字符串转成可放进 HTML ID 的记号。 */
export const idToken = (value: string): string => value.replace(/[^A-Za-z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);

/** 空值的占位文字。 */
export const EMPTY = '—';

/** 展示一个数据值：空值为空串，基本类型转文字，结构化值转缩进 JSON；一律作为文本节点输出。 */
export function displayValue(value: DeepReadonly): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return '';
  }
}

/** 可编辑字段的当前值：地址在数据里不存在时按空值处理。 */
export const fieldValue = (address: AddressSlice): DeepReadonly => (address.exists ? address.value : undefined);

/** 文本控件的当前值：字符串原样，空值为空串，其余类型转成文字。 */
export function textOf(value: DeepReadonly): string {
  if (isText(value)) {
    return value;
  }
  return value === null || value === undefined ? '' : displayValue(value);
}

export function formatBytes(size: number): string {
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------- 问题清单与展示状态 ----------

export type Severity = 'error' | 'warning' | 'info';
export type Status = 'ok' | 'warn' | 'err';

const STATUSES: readonly Status[] = ['ok', 'warn', 'err'];
const SEVERITIES: readonly Severity[] = ['error', 'warning', 'info'];
export const SEVERITY_LABEL: Record<Severity, string> = { error: '错误', warning: '警告', info: '提示' };

export interface DeclaredIssue {
  readonly severity: Severity;
  readonly message: string;
  /** 问题指向的字段地址；没有时表示整张卡片或整张表单的问题。 */
  readonly path: string | undefined;
}

/** 组件声明里的问题清单；形状不对时返回 null，由 validateProps 拒绝。缺省严重级别为错误。 */
export function readIssues(value: unknown): readonly DeclaredIssue[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const issues: DeclaredIssue[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || !isText(item['message']) || item['message'] === '' || (item['path'] !== undefined && !isText(item['path']))) {
      return null;
    }
    const severity = SEVERITIES.find((candidate) => candidate === item['severity']);
    if (severity === undefined && item['severity'] !== undefined) {
      return null;
    }
    issues.push({ severity: severity ?? 'error', message: item['message'], path: item['path'] });
  }
  return issues;
}

/** 宿主声明的展示状态；缺省或非法时为 undefined。 */
export function readStatus(value: unknown): Status | undefined {
  return STATUSES.find((candidate) => candidate === value);
}

export const statusClass = (status: Status | undefined): string | undefined =>
  status === undefined ? undefined : `iui-field--${status}`;

/** 宿主在字段元数据上声明的展示状态（status）与已修改标记（edited）。 */
export interface FieldState {
  readonly status: Status | undefined;
  readonly edited: boolean;
}

export function declaredState(meta: FieldMeta | undefined): FieldState {
  const extra = (meta ?? {}) as Record<string, unknown>;
  return { status: readStatus(extra['status']), edited: extra['edited'] === true };
}

// ---------- 选项 ----------

export interface Option {
  readonly value: string;
  readonly label: string;
}

/** 选项清单：值与标签都是字符串且值不重复；不合法时返回 null。 */
export function readOptions(value: unknown): readonly Option[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const options: Option[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || !isText(item['value']) || !isText(item['label'])) {
      return null;
    }
    options.push({ value: item['value'], label: item['label'] });
  }
  return new Set(options.map((option) => option.value)).size === options.length ? options : null;
}

/** 选中项的文字：已知值换成选项标签，未知值原样列出，用顿号连接。 */
export function choiceText(options: readonly Option[], multi: boolean, value: DeepReadonly): string {
  const values = multi
    ? Array.isArray(value)
      ? value.map(String)
      : []
    : value === null || value === undefined
      ? []
      : [String(value)];
  const known = new Set(options.map((option) => option.value));
  return options
    .filter((option) => values.includes(option.value))
    .map((option) => option.label)
    .concat(values.filter((item) => !known.has(item)))
    .join('、');
}

// ---------- 字段意图 ----------

/** 一个字段控件的共同输入：地址、意图出口、本人修改状态与被拒收的输入。 */
export interface FieldBridge {
  readonly surfaceId: string;
  readonly path: string;
  readonly emit: Emit;
  announce(message: string): void;
  /**
   * 本人改过这个地址：显示已修改标记与还原入口。以控制器的保护标志为准；宿主保存后没有带回保护标志时，
   * 只要字段上还是本人写的值就保留，被还原、被舍弃或被远端替换后清除。
   */
  readonly edited: boolean;
  /** true：本人刚写入的值被受理；false：本人已还原。 */
  setEdited(edited: boolean): void;
  /** 最近一次被拒绝、但文字没有留在控件里的意图说明；没有时为 null。 */
  readonly transient: string | null;
  setTransient(message: string | null): void;
  /** 被控制器拒收、仍留在控件里的原文与说明；没有时为 undefined。 */
  readonly refused: RefusedInput | undefined;
  setRefused(input: RefusedInput | undefined): void;
}

/** 本人动手之前字段上的值，与本人最近一次写入并被受理的值。 */
interface Written {
  readonly before: unknown;
  /** 刚受理时为 FRESH：等渲染看到新值，把字段上现在的值记为本人写的值。 */
  readonly value: unknown;
}

const FRESH = Symbol('fresh');

/** 两个数据值是否相同：同一引用或标量相等；数组与对象按规范化 JSON 比较。 */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  return canonicalize(left) === canonicalize(right);
}

/**
 * 一个字段控件的桥：地址、意图出口与本人修改状态。value 是字段上现在的值，用来核对本人写的值是否还在。
 */
export function useFieldBridge(surfaceId: string, path: string, emit: Emit, announce: (message: string) => void, value: DeepReadonly): FieldBridge {
  const touched = useContext(HumanTouchedContext);
  const [written, setWritten] = useState<Written | null>(null);
  // 字段上还是本人写的值、且没有回到动手之前时保留标记：宿主保存后没有带回保护标志也成立；
  // 值回到动手前、被还原、被舍弃或被远端替换后清除。刚受理的写入等渲染看到新值再记下。
  const own =
    written !== null &&
    !sameValue(value, written.before) &&
    (written.value === FRESH || sameValue(value, written.value));
  useEffect(() => {
    if (written === null) return;
    if (written.value === FRESH) {
      if (own) setWritten({ before: written.before, value });
    } else if (!own) {
      setWritten(null);
    }
  });
  const setEdited = (edited: boolean): void =>
    setWritten((current) => (edited ? { before: current === null ? value : current.before, value: FRESH } : null));
  const [transient, setTransient] = useState<string | null>(null);
  // 重新挂载（例如内嵌切到全屏）时接上这张卡这个地址上被拒的原文。
  const [refused, setRefusedState] = useState<RefusedInput | undefined>(() => refusedInput(surfaceId, path));
  const setRefused = (input: RefusedInput | undefined): void => {
    setRefusedInput(surfaceId, path, input);
    setRefusedState(input);
  };
  return { surfaceId, path, emit, announce, edited: own || (touched?.includes(path) ?? false), setEdited, transient, setTransient, refused, setRefused };
}

/** 被拒绝的写意图的说明文字；通过时为 null。 */
export function refusal(result: unknown): string | null {
  if (!isPlainObject(result) || result['ok'] !== false) {
    return null;
  }
  const error = result['error'];
  if (isPlainObject(error) && isText(error['message'])) {
    return error['message'];
  }
  return result['reason'] === 'read-only' ? '当前内容只读' : '修改未通过校验';
}

/**
 * 处理一次写意图的结果。通过：记为本人修改并清掉被拒记录；已改标记随后由控制器的保护标志与字段上的值决定。
 * 被拒：播报控制器透传的说明。text 是文字控件交出去的原文——给了就把它留在控件里并按卡暂存
 * （标未保存，不裁剪、不回滚），由用户改对或还原后清除；只读拒绝或没有原文可留时调用 revert 撤回。
 */
export function settle(field: FieldBridge, result: unknown, text: string | null, revert: () => void): void {
  const refused = refusal(result);
  if (refused === null) {
    field.setTransient(null);
    field.setRefused(undefined);
    if (isPlainObject(result) && result['changed'] === true) {
      field.setEdited(true);
    }
    return;
  }
  field.announce(`修改被拒绝：${refused}`);
  if (text !== null && !(isPlainObject(result) && result['reason'] === 'read-only')) {
    field.setRefused({ text, message: refused });
    return;
  }
  field.setTransient(refused);
  revert();
}

/** 把字段还原到初值：只对本人的地址发还原意图，通过后清掉本人修改标记与被拒记录。 */
export function resetField(field: FieldBridge): void {
  const result = field.emit({ type: 'reset', path: field.path });
  const refused = refusal(result);
  if (refused !== null) {
    field.setTransient(refused);
    field.announce(`还原被拒绝：${refused}`);
    return;
  }
  field.setTransient(null);
  field.setRefused(undefined);
  field.setEdited(false);
}

/** 字段下显示的问题：宿主声明的问题、留在控件里的被拒输入的说明，以及最近一次被拒的意图说明。 */
export function issuesOf(declared: readonly DeclaredIssue[], field: Pick<FieldBridge, 'refused' | 'transient'>): readonly DeclaredIssue[] {
  const own: DeclaredIssue[] = [];
  if (field.refused !== undefined) {
    own.push({ severity: 'error', message: field.refused.message, path: undefined });
  }
  if (field.transient !== null) {
    own.push({ severity: 'error', message: field.transient, path: undefined });
  }
  return own.length === 0 ? declared : [...declared, ...own];
}

// ---------- 字段框架 ----------

interface FrameProps {
  /** 组件类型类名，如 iui-text-input：主题可按类型区分字段外观。 */
  readonly className?: string | undefined;
  readonly id: string;
  readonly labelId: string;
  readonly label: string;
  readonly path: string;
  readonly required: boolean;
  readonly hint: string | undefined;
  readonly issues: readonly DeclaredIssue[];
  readonly edited: boolean;
  /** 有被控制器拒收、仍留在控件里的输入。 */
  readonly unsaved: boolean;
  readonly onReset: (() => void) | undefined;
  readonly status: Status | undefined;
  /** 控件自带文字标签（单选、复选、可编辑文本）：标题只作读屏引用。 */
  readonly grouped: boolean;
  readonly children: (slot: ControlSlot) => ReactNode;
}

/** 字段框架交给控件的入参：说明与问题的 aria 引用，以及当前是否处于阻断状态。 */
export interface ControlSlot {
  readonly describedBy: string;
  readonly invalid: boolean;
}

/** 字段外框里共用的标题、必填标记与未保存标记。 */
function title(label: string, required: boolean, unsaved: boolean): ReactNode {
  return (
    <>
      {label}
      {required ? (
        <>
          <span className="iui-field__required" aria-hidden="true">
            *
          </span>
          <span className="iui-visually-hidden">（必填）</span>
        </>
      ) : null}
      {unsaved ? <span className="iui-field__unsaved">未保存</span> : null}
    </>
  );
}

/**
 * 字段的外框：还原入口、标题、控件、说明与问题；说明与问题经 aria-describedby 关联到控件。
 * 状态类来自宿主声明（ok / warn / err），is-edited 表示本人改过，is-unsaved 表示有被拒收、尚未保存的输入。
 * 本人改过或有被拒输入时都给还原入口。
 */
export function FieldFrame({ className, id, labelId, label, path, required, hint, issues, edited, unsaved, onReset, status, grouped, children }: FrameProps): ReactElement {
  const hintId = hint === undefined ? '' : `${id}-hint`;
  const issueIds = issues.map((_, index) => `${id}-issue-${index}`);
  const slot: ControlSlot = {
    describedBy: [hintId, ...issueIds].filter(Boolean).join(' '),
    invalid: issues.some((issue) => issue.severity === 'error'),
  };
  return (
    <div
      className={cx('iui-field', className, statusClass(status), edited && 'is-edited', unsaved && 'is-unsaved')}
      data-iui-path={path}
      data-iui-unsaved={unsaved ? 'true' : undefined}
    >
      {(edited || unsaved) && onReset !== undefined ? (
        <button type="button" className="iui-field__reset" title="还原为原值" aria-label={`还原${label}`} onClick={onReset}>
          ↺
        </button>
      ) : null}
      {grouped ? (
        <span className="iui-field__label" id={labelId}>
          {title(label, required, unsaved)}
        </span>
      ) : (
        <label className="iui-field__label" htmlFor={id}>
          {title(label, required, unsaved)}
        </label>
      )}
      {children(slot)}
      {hint === undefined ? null : (
        <span className="iui-field__hint" id={hintId}>
          {hint}
        </span>
      )}
      {issues.map((issue, index) => (
        <div key={`${issue.severity}:${issue.message}:${index}`} className={cx('iui-field__issue', `iui-field__issue--${issue.severity}`)} id={issueIds[index]}>
          {SEVERITY_LABEL[issue.severity]}：{issue.message}
        </div>
      ))}
    </div>
  );
}

interface ReadonlyFieldProps {
  readonly className?: string | undefined;
  readonly path: string;
  readonly label: string;
  readonly text: string;
  readonly hint: string | undefined;
  readonly status: Status | undefined;
}

/** 只读字段：与可编辑字段同一外框，值不可编辑，没有任何控件。 */
export function ReadonlyField({ className, path, label, text, hint, status }: ReadonlyFieldProps): ReactElement {
  const labelId = useId();
  return (
    <div className={cx('iui-field', className, 'iui-field--readonly', statusClass(status))} data-iui-path={path}>
      <span className="iui-field__label" id={labelId}>
        {label}
      </span>
      <span
        className={cx('iui-field__value', 'iui-field__value--text', text === '' && 'iui-field__value--empty')}
        contentEditable={false}
        suppressContentEditableWarning
        aria-labelledby={labelId}
        data-placeholder={EMPTY}
      >
        {text}
      </span>
      {hint === undefined ? null : <span className="iui-field__hint">{hint}</span>}
    </div>
  );
}

// ---------- 按钮 ----------

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface PushButtonProps {
  readonly className?: string | undefined;
  readonly label: string;
  readonly icon?: string | undefined;
  /** 第二行副文本。 */
  readonly description?: string | undefined;
  readonly variant?: ButtonVariant | undefined;
  readonly disabled?: boolean | undefined;
  /** 处理中：禁用并带忙碌标记，图标位置换成转圈。 */
  readonly loading?: boolean | undefined;
  readonly title?: string | undefined;
  readonly describedBy?: string | undefined;
  readonly onClick: () => void;
}

/** 全部内置按钮共用的结构：[图标][主体[文字][副文本]]；图标只作装饰，可访问名称是文字。 */
export function PushButton({
  label,
  icon,
  description,
  variant = 'secondary',
  disabled = false,
  loading = false,
  className,
  title,
  describedBy,
  onClick,
}: PushButtonProps): ReactElement {
  return (
    <button
      type="button"
      className={cx('iui-button', `iui-button--${variant}`, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-describedby={describedBy}
      title={title}
      onClick={onClick}
    >
      {loading ? (
        <span className="iui-button__spinner" aria-hidden="true" />
      ) : icon === undefined ? null : (
        <span className="iui-button__icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="iui-button__body">
        <span className="iui-button__label">{label}</span>
        {description === undefined ? null : <span className="iui-button__description">{description}</span>}
      </span>
    </button>
  );
}

// ---------- 控件 ----------

/**
 * 组字控件与外壳之间的归属登记：谁开始组字，谁才有资格取消这次组字。
 * 同一地址上可能同时挂着几个控件（远端只隐藏其中一个时），别的控件卸载与这次组字无关。
 */
export interface CompositionOwnership {
  /** 控件开始组字：登记这个控件实例是这次组字的主人。 */
  claim(path: string, owner: number): void;
  /** 控件卸载：只有这次组字的主人才取消它。 */
  release(path: string, owner: number): void;
}

export const CompositionOwnershipContext = createContext<CompositionOwnership | null>(null);

/** 控件实例的组字归属号：每次挂载一个。 */
let ownerSeq = 0;

/**
 * 控件与这次组字的关系：开始组字时登记自己是主人，卸载时只有主人自己才取消这次组字。
 * 编辑器不在树上就没有 composition-end，控制器会一直把该地址当作组字中；
 * 取消只清状态，不写入任何文字，已经确认的草稿不受影响。
 */
function useCompositionOwnership(field: FieldBridge): { claim(): void } {
  const [owner] = useState(() => ++ownerSeq);
  const ownership = useContext(CompositionOwnershipContext);
  const path = field.path;
  useEffect(
    () => () => {
      ownership?.release(path, owner);
    },
    [ownership, path, owner],
  );
  return { claim: () => ownership?.claim(path, owner) };
}

type ChangeEvent = FormEvent<HTMLInputElement | HTMLTextAreaElement>;

interface ControlProps {
  readonly field: FieldBridge;
  readonly id: string;
  readonly slot: ControlSlot;
  readonly value: DeepReadonly;
  readonly required: boolean;
}

interface TextProps extends ControlProps {
  readonly placeholder: string | undefined;
  readonly maxLength: number | undefined;
  readonly minLength: number | undefined;
  readonly inputMode: 'text' | 'email' | 'url' | 'tel' | 'search' | undefined;
  readonly multiline: boolean;
  readonly rows: number | undefined;
}

/** 输入框共用的属性：受控值、读屏引用与输入法组合意图；输入时先记草稿，再交给 commit 发意图。 */
function useTextInput(field: FieldBridge, source: string, commit: (text: string) => void) {
  const [draft, setDraft] = useState(source);
  const [synced, setSynced] = useState(source);
  const { claim } = useCompositionOwnership(field);
  // 外部换了值（远端更新、还原）时让草稿跟上；本人输入后切片与草稿一致，不触发。
  if (source !== synced) {
    setSynced(source);
    setDraft(source);
  }
  const composing = useRef(false);
  return {
    draft,
    revert: () => setDraft(source),
    handlers: {
      onCompositionStart: () => {
        composing.current = true;
        claim();
        field.emit({ type: 'composition-start', path: field.path });
      },
      onCompositionUpdate: (event: ChangeEvent) => {
        setDraft(event.currentTarget.value);
        field.emit({ type: 'composition-update', path: field.path, text: event.currentTarget.value });
      },
      onCompositionEnd: (event: ChangeEvent) => {
        composing.current = false;
        const text = event.currentTarget.value;
        setDraft(text);
        settle(
          field,
          field.emit({ type: 'composition-end', path: field.path, text }),
          null,
          () => setDraft(source),
        );
      },
      onInput: (event: ChangeEvent) => {
        if (composing.current) {
          setDraft(event.currentTarget.value);
          return;
        }
        setDraft(event.currentTarget.value);
        commit(event.currentTarget.value);
      },
    },
  };
}

/** 文本输入：输入法组合期间只同步草稿与组合意图，结束后才作为一次编辑落下。 */
export function TextControl({ field, id, slot, value, required, placeholder, maxLength, minLength, inputMode, multiline, rows }: TextProps): ReactElement {
  const source = textOf(value);
  const { draft, revert, handlers } = useTextInput(field, source, (text) => {
    settle(field, field.emit({ type: 'edit', path: field.path, value: text === '' ? null : text }), null, revert);
  });
  const shared = {
    id,
    value: draft,
    required,
    autoComplete: 'off',
    className: multiline ? 'iui-textarea' : 'iui-input',
    'aria-describedby': slot.describedBy,
    'aria-invalid': slot.invalid || field.transient !== null ? true : undefined,
    maxLength,
    minLength,
    placeholder,
    onBlur: () => field.emit({ type: 'blur', path: field.path }),
    ...handlers,
  };
  return multiline ? <textarea {...shared} rows={rows ?? 3} /> : <input {...shared} type="text" inputMode={inputMode} />;
}

const NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

interface NumberProps extends ControlProps {
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly step: number | undefined;
  readonly integer: boolean;
  readonly unit: string | undefined;
}

/** 数字输入：文字由控件自己解析，不是合法数字或越界时不发意图，只在字段下说明。 */
export function NumberControl({ field, id, slot, value, required, min, max, step, integer, unit }: NumberProps): ReactElement {
  const source = isNumber(value) ? String(value) : '';
  const { draft, revert, handlers } = useTextInput(field, source, (text) => {
    const trimmed = text.trim();
    const parsed = Number(trimmed);
    let result: { value: number | null } | { problem: string } = { value: null };
    if (trimmed !== '') {
      if (!NUMBER_PATTERN.test(trimmed) || (integer && !Number.isInteger(parsed))) {
        result = { problem: integer ? '请输入整数' : '请输入有效的数字' };
      } else if (min !== undefined && parsed < min) {
        result = { problem: `不能小于 ${min}` };
      } else if (max !== undefined && parsed > max) {
        result = { problem: `不能大于 ${max}` };
      } else {
        result = { value: parsed };
      }
    }
    if ('problem' in result) {
      field.setTransient(result.problem);
      field.announce(result.problem);
      return;
    }
    settle(field, field.emit({ type: 'edit', path: field.path, value: result.value }), null, revert);
  });
  return (
    <>
      <input
        id={id}
        className="iui-input"
        type="text"
        inputMode={integer ? 'numeric' : 'decimal'}
        value={draft}
        required={required}
        step={step}
        min={min}
        max={max}
        autoComplete="off"
        aria-describedby={slot.describedBy}
        aria-invalid={slot.invalid || field.transient !== null ? true : undefined}
        onBlur={() => field.emit({ type: 'blur', path: field.path })}
        {...handlers}
      />
      {unit === undefined ? null : (
        <span className="iui-field__unit" aria-hidden="true">
          {unit}
        </span>
      )}
    </>
  );
}

interface DateProps extends ControlProps {
  readonly min: string | undefined;
  readonly max: string | undefined;
}

/**
 * 日期输入：原生日期控件，值是 YYYY-MM-DD，清空时写回 null。
 * 日期时间不走这里：原生控件给不出秒与时区，改用可编辑文本（EditSpan）原样写回完整偏移。
 */
export function DateControl({ field, id, slot, value, required, min, max }: DateProps): ReactElement {
  const source = isText(value) ? value : '';
  const { draft, revert, handlers } = useTextInput(field, source, (text) => {
    settle(field, field.emit({ type: 'edit', path: field.path, value: text === '' ? null : text }), null, revert);
  });
  return (
    <input
      id={id}
      className="iui-input"
      type="date"
      value={draft}
      required={required}
      min={min}
      max={max}
      autoComplete="off"
      aria-describedby={slot.describedBy}
      aria-invalid={slot.invalid || field.transient !== null ? true : undefined}
      onBlur={() => field.emit({ type: 'blur', path: field.path })}
      {...handlers}
    />
  );
}

interface EditProps extends ControlProps {
  readonly labelId: string;
  readonly placeholder: string;
  readonly multiline: boolean;
  /** 多值：数组与文字之间按分隔符互相转换。 */
  readonly list: boolean;
}

const LIST_SEPARATOR = '，';

/**
 * 可编辑文本：值直接写在 contenteditable 元素里，失焦才提交，交出去的是不裁剪、不改写的原文
 * （清空写回 null）。编辑期间不动 DOM，光标与输入法组合由浏览器保管；失焦后或外部换值时再按切片同步。
 * 控制器按格式拒写时原文留在控件里并按卡暂存（见 settle），重新挂载也接得上。
 * 空值留空，占位文字由 data-placeholder 经样式显示。
 */
export function EditSpan({ field, id, labelId, slot, value, required, placeholder, multiline, list }: EditProps): ReactElement {
  const source = list
    ? Array.isArray(value)
      ? value.filter(isText).join(LIST_SEPARATOR)
      : ''
    : textOf(value);
  const { claim } = useCompositionOwnership(field);
  // 被拒的原文优先于切片里的旧值。
  const shown = field.refused === undefined ? source : field.refused.text;
  const ref = useRef<HTMLSpanElement>(null);
  const focused = useRef(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null || focused.current || node.textContent === shown) {
      return;
    }
    node.textContent = shown;
  });
  const revert = (): void => {
    const node = ref.current;
    if (node !== null) {
      node.textContent = shown;
    }
  };
  const commit = (): void => {
    const node = ref.current;
    if (node === null) {
      return;
    }
    // 粘贴进来的富文本只取文字：把 DOM 收回到纯文字，文字本身不动。
    const raw = node.textContent ?? '';
    if (node.childElementCount > 0) {
      node.textContent = raw;
    }
    const next = list ? (raw.trim() === '' ? [] : raw.split(/[,，、]/).map((item) => item.trim()).filter(Boolean)) : raw === '' ? null : raw;
    settle(field, field.emit({ type: 'edit', path: field.path, value: next }), list ? null : raw, revert);
  };
  return (
    <span
      ref={ref}
      id={id}
      className={cx('iui-field__value', 'iui-field__value--edit', multiline && 'iui-field__value--multiline')}
      role="textbox"
      aria-multiline={multiline}
      aria-labelledby={labelId}
      aria-describedby={slot.describedBy}
      aria-required={required || undefined}
      aria-invalid={slot.invalid || field.transient !== null || field.refused !== undefined ? true : undefined}
      contentEditable
      suppressContentEditableWarning
      spellCheck={false}
      data-placeholder={placeholder}
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={() => {
        focused.current = false;
        field.emit({ type: 'blur', path: field.path });
        commit();
      }}
      onKeyDown={(event) => {
        if (!multiline && event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        }
      }}
      onCompositionStart={() => {
        claim();
        field.emit({ type: 'composition-start', path: field.path });
      }}
      onCompositionUpdate={(event) => field.emit({ type: 'composition-update', path: field.path, text: event.currentTarget.textContent ?? '' })}
      onCompositionEnd={(event) => {
        const raw = event.currentTarget.textContent ?? '';
        settle(field, field.emit({ type: 'composition-end', path: field.path, text: raw }), list ? null : raw, revert);
      }}
    />
  );
}

/** 选项组的外观；下拉只用于单选，多选仍是复选框组。 */
export type ChoiceDisplay = 'radio' | 'select';

interface ChoiceProps {
  readonly field: FieldBridge;
  readonly labelId: string;
  readonly slot: ControlSlot;
  readonly value: DeepReadonly;
  readonly options: readonly Option[];
  readonly multi: boolean;
  readonly inline: boolean;
  readonly display?: ChoiceDisplay | undefined;
}

/**
 * 下拉选择：触发器按钮加一个 listbox 弹层，不用原生 select。
 * 触发器保留焦点，方向键移动高亮、Enter 或空格选中的一项会写回，Esc 或点击别处收起。
 */
function SelectControl({
  field,
  labelId,
  slot,
  selected,
  options,
  unknown,
}: {
  readonly field: FieldBridge;
  readonly labelId: string;
  readonly slot: ControlSlot;
  readonly selected: string | undefined;
  readonly options: readonly Option[];
  readonly unknown: readonly string[];
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const current = options.find((option) => option.value === selected);
  const pick = (option: Option): void => {
    setOpen(false);
    if (option.value !== selected) {
      settle(field, field.emit({ type: 'edit', path: field.path, value: option.value }), null, () => undefined);
    }
  };
  const show = (): void => {
    const index = options.findIndex((option) => option.value === selected);
    setActive(index < 0 ? 0 : index);
    setOpen(true);
  };
  return (
    <div className="iui-field__value">
      <div className="iui-select" data-open={open ? 'true' : undefined}>
        <button
          type="button"
          className="iui-select__trigger"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-labelledby={labelId}
          aria-describedby={slot.describedBy}
          aria-invalid={slot.invalid ? true : undefined}
          onClick={() => (open ? setOpen(false) : show())}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && open) {
              event.preventDefault();
              setOpen(false);
              return;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (!open) {
                show();
                return;
              }
              const step = event.key === 'ArrowDown' ? 1 : -1;
              setActive((index) => (index + step + options.length) % options.length);
              return;
            }
            if ((event.key === 'Enter' || event.key === ' ') && open) {
              event.preventDefault();
              const option = options[active];
              if (option !== undefined) pick(option);
            }
          }}
        >
          <span className={cx('iui-select__value', current === undefined && 'iui-select__value--placeholder')}>{current?.label ?? '请选择'}</span>
          <span className="iui-select__arrow" aria-hidden="true">
            ▾
          </span>
        </button>
        {open ? (
          <ul className="iui-select__list" role="listbox" aria-labelledby={labelId}>
            {options.map((option, index) => (
              <li
                key={option.value}
                role="option"
                aria-selected={option.value === selected}
                className={cx('iui-select__option', index === active && 'is-active', option.value === selected && 'is-selected')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(option)}
              >
                {option.label}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {unknown.length === 0 ? null : (
        <div className="iui-field__issue iui-field__issue--warning">当前值不在可选项内：{unknown.join('、')}</div>
      )}
    </div>
  );
}

/** 选项组：单选用单选框或下拉框、多选用复选框；当前值不在选项内时照实说明，不替它选中任何一项。 */
export function ChoiceControl({ field, labelId, slot, value, options, multi, inline, display = 'radio' }: ChoiceProps): ReactElement {
  const values = multi
    ? Array.isArray(value)
      ? value.filter(isText)
      : []
    : value === null || value === undefined
      ? []
      : [String(value)];
  const known = new Set(options.map((option) => option.value));
  const unknown = values.filter((item) => !known.has(item));
  const choose = (option: Option): void => {
    if (multi) {
      const next = values.includes(option.value) ? values.filter((item) => item !== option.value) : [...values, option.value];
      settle(field, field.emit({ type: 'edit', path: field.path, value: next }), null, () => undefined);
      return;
    }
    settle(field, field.emit({ type: 'edit', path: field.path, value: option.value }), null, () => undefined);
  };
  if (display === 'select' && !multi) {
    const picked = values[0];
    return (
      <SelectControl
        field={field}
        labelId={labelId}
        slot={slot}
        selected={picked !== undefined && known.has(picked) ? picked : undefined}
        options={options}
        unknown={unknown}
      />
    );
  }
  return (
    <div className="iui-field__value">
      <div
        role={multi ? 'group' : 'radiogroup'}
        aria-labelledby={labelId}
        aria-describedby={slot.describedBy}
        aria-invalid={slot.invalid ? true : undefined}
        className={cx('iui-choice__options', inline && 'iui-choice__options--inline')}
      >
        {options.map((option) => (
          <label key={option.value} className="iui-choice__option">
            <input
              type={multi ? 'checkbox' : 'radio'}
              name={labelId}
              value={option.value}
              checked={values.includes(option.value)}
              onChange={() => choose(option)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      {unknown.length === 0 ? null : (
        <div className="iui-field__issue iui-field__issue--warning">当前值不在可选项内：{unknown.join('、')}</div>
      )}
    </div>
  );
}

interface CheckProps extends ControlProps {
  readonly labelId: string;
}

/** 布尔字段：一个复选框，标题经 aria-labelledby 关联。 */
export function CheckControl({ field, id, labelId, slot, value }: CheckProps): ReactElement {
  return (
    <div className="iui-field__value">
      <input
        id={id}
        className="iui-check"
        type="checkbox"
        checked={value === true}
        aria-labelledby={labelId}
        aria-describedby={slot.describedBy}
        onChange={(event) =>
          settle(field, field.emit({ type: 'edit', path: field.path, value: event.currentTarget.checked }), null, () => undefined)
        }
      />
    </div>
  );
}
