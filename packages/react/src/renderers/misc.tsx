/**
 * 附件与核对渲染器：FileList、FileUpload、Issues、ActionBar、Button、Receipt。
 *
 * 附件只显示宿主给的文件引用；选择与打开都是本地动作：组件发出 local-action 意图，由宿主决定做什么，
 * 再把新的文件引用经数据或视图送回来。动作类组件每个只能发出自己声明的那个 actionId；整卡提交、
 * 全量还原与重新校验由外壳独占，不是组件意图。
 */
import { useContext, useId, useSyncExternalStore, type ReactElement } from 'react';
import { Unknown, isPlainObject, refusedCount, subscribeRefusedInputs, type RendererContext, type RendererDefinition } from '../catalog.js';
import { ActionOutletContext, actionReasonLabels, type ActionState } from '../ActionOutlet.js';
import {
  EMPTY,
  PushButton,
  cx,
  formatBytes,
  isNumber,
  isPointer,
  isText,
  optionalFlag,
  optionalPick,
  optionalText,
  pick,
  readIssues,
  type ButtonVariant,
  type DeclaredIssue,
  type Props,
} from './shared.js';

/** 发出组件自己声明的动作；动作类别由外壳根据当前描述符判定。 */
interface ActionRef {
  readonly actionId?: string | undefined;
}
function emitAction(props: ActionRef, ctx: RendererContext, payload: unknown): unknown {
  if (props.actionId === undefined) return undefined;
  const safePayload = isPlainObject(payload) ? (payload as Record<string, unknown>) : undefined;
  return ctx.emit({ type: 'action', actionId: props.actionId, ...(safePayload === undefined ? {} : { payload: safePayload }) });
}

interface ActionButtonProps {
  readonly ctx: RendererContext;
  readonly actionId: string | undefined;
  readonly payload?: unknown | undefined;
  readonly className?: string | undefined;
  readonly label: string;
  readonly icon?: string | undefined;
  readonly description?: string | undefined;
  readonly variant?: ButtonVariant | undefined;
  readonly disabled?: boolean | undefined;
  readonly loading?: boolean | undefined;
  readonly title?: string | undefined;
  readonly describedBy?: string | undefined;
  readonly onAccepted?: (() => void) | undefined;
}

function ActionButton({ ctx, actionId, payload, description, disabled, loading, title, onAccepted, ...props }: ActionButtonProps): ReactElement {
  const outlet = useContext(ActionOutletContext);
  const state: ActionState = actionId === undefined || outlet === null ? { phase: 'idle' } : outlet.stateOf(actionId);
  const unavailable = state.phase === 'unavailable';
  // 预检被数据阻断（必填项缺失、取值不符）或数据超出宿主限额都不是永久不可用：用户改完数据后应能再次触发动作。
  const recoverable =
    unavailable &&
    (state.code === 'VALIDATION_BLOCKED' || state.code === 'INVALID_FIELD' || state.code === 'LIMIT_EXCEEDED');
  const busy = state.phase === 'preparing' || state.phase === 'executing';
  const awaiting = state.phase === 'awaiting-confirmation';
  const reason = unavailable
    ? state.message !== undefined && state.message !== ''
      ? state.message
      : state.reason === undefined
        ? undefined
        : actionReasonLabels[state.reason]
    : undefined;
  return (
    <>
      <PushButton
        {...props}
        description={description}
        disabled={disabled || (unavailable && !recoverable) || awaiting}
        loading={loading || busy}
        title={reason ?? title}
        onClick={() => {
          const accepted = emitAction({ actionId }, ctx, payload);
          if (accepted !== undefined) onAccepted?.();
        }}
      />
      {reason === undefined ? null : <span className="iui-action-button__reason" role="status">{reason}</span>}
    </>
  );
}

// ---------- 附件 ----------

interface FileItem {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string | undefined;
  readonly size: number | undefined;
}

/** 文件引用清单：每项至少有名字；形状不对时返回 null。 */
function readFiles(value: unknown): readonly FileItem[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const files: FileItem[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || !isText(item['name'])) {
      return null;
    }
    const size = item['size'];
    files.push({
      id: isText(item['id']) ? item['id'] : item['name'],
      name: item['name'],
      mimeType: isText(item['mimeType']) ? item['mimeType'] : undefined,
      size: isNumber(size) && size >= 0 ? size : undefined,
    });
  }
  return files;
}

const extension = (name: string): string => {
  const match = /\.([A-Za-z0-9]{1,4})$/.exec(name);
  return match?.[1]?.toUpperCase() ?? 'FILE';
};

interface FileListProps {
  readonly label: string | undefined;
  readonly files: readonly FileItem[];
  /** 申请打开某个文件引用。 */
  readonly open: ((file: FileItem) => void) | undefined;
}

function FileListView({ label, files, open }: FileListProps): ReactElement {
  const titleId = useId();
  return (
    <div className="iui-file-list">
      {label === undefined ? null : (
        <div className="iui-file-list__title" id={titleId}>
          {label}
        </div>
      )}
      {files.length === 0 ? (
        <p className="iui-file-list__empty">暂无附件</p>
      ) : (
        <ul className="iui-file-list__items" aria-labelledby={label === undefined ? undefined : titleId}>
          {files.map((file, index) => (
            <li key={`${file.id}:${index}`} className="iui-file-list__item">
              <span className="iui-file-list__icon" aria-hidden="true">
                {extension(file.name)}
              </span>
              <span className="iui-file-list__body">
                <span className="iui-file-list__name">{file.name}</span>
                <span className="iui-file-list__meta">
                  {[file.size === undefined ? '' : formatBytes(file.size), file.mimeType ?? ''].filter(Boolean).join(' · ')}
                </span>
              </span>
              {open === undefined ? null : (
                <button type="button" className="iui-file-list__open" aria-label={`打开${file.name}`} onClick={() => open(file)}>
                  打开
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 绑定到文件引用数组时取切片里的值，否则取声明里的静态清单。 */
function filesOf(props: Props, ctx: RendererContext): readonly FileItem[] | null {
  const slice = ctx.state.data;
  const source = slice.kind === 'value' && slice.address.exists ? slice.address.value : props.files;
  return readFiles(source === undefined ? [] : source);
}

export const FILE_LIST: RendererDefinition = {
  type: 'FileList',
  version: '1.0.0',
  validateProps: (props) => readFiles(props.files ?? []) !== null && (props.bind === undefined || isPointer(props.bind)),
  render: (props, ctx) => {
    const files = filesOf(props, ctx);
    if (files === null) {
      return <Unknown text="无法显示的附件" />;
    }
    return (
      <FileListView
        label={isText(props.label) && props.label !== '' ? props.label : undefined}
        files={files}
        open={props.actionId === undefined ? undefined : (file) => void emitAction(props, ctx, { fileId: file.id, name: file.name })}
      />
    );
  },
};

const ACCEPT_ITEM = /^[A-Za-z0-9!#&.*_+/-]{1,64}$/;

export const FILE_UPLOAD: RendererDefinition = {
  type: 'FileUpload',
  version: '1.0.0',
  validateProps: (props) =>
    (props.bind === undefined || isPointer(props.bind)) &&
    optionalText(props.buttonText) &&
    (props.accept === undefined || (Array.isArray(props.accept) && props.accept.every((pattern) => isText(pattern) && ACCEPT_ITEM.test(pattern)))) &&
    optionalFlag(props.multiple) &&
    optionalFlag(props.busy) &&
    (props.maxFiles === undefined || isNumber(props.maxFiles)),
  render: (props, ctx) => {
    const files = filesOf(props, ctx);
    if (files === null) {
      return <Unknown text="无法显示的附件" />;
    }
    const label = isText(props.label) && props.label !== '' ? props.label : undefined;
    const labelId = `${ctx.idPrefix}-label`;
    const hintId = `${ctx.idPrefix}-hint`;
    const accept = Array.isArray(props.accept) ? props.accept.filter(isText) : [];
    const busy = props.busy === true;
    // 选择入口只在声明了本地动作时出现：选文件必须经宿主的授权入口。
    const canPick = props.actionId !== undefined && !busy && (props.maxFiles === undefined || (isNumber(props.maxFiles) && files.length < props.maxFiles));
    const hint = [accept.length > 0 ? `支持：${accept.join('、')}` : '', isText(props.description) ? props.description : ''].filter(Boolean).join('；');
    return (
      <div className="iui-file-upload">
        {label === undefined ? null : (
          <span className="iui-file-upload__label" id={labelId}>
            {label}
          </span>
        )}
        {props.actionId === undefined ? null : (
          <ActionButton
            ctx={ctx}
            actionId={isText(props.actionId) ? props.actionId : undefined}
            payload={{ accept, multiple: props.multiple === true }}
            className="iui-file-upload__trigger"
            label={isText(props.buttonText) && props.buttonText !== '' ? props.buttonText : '选择文件'}
            icon="↑"
            disabled={!canPick}
            loading={busy}
            describedBy={hint === '' ? undefined : hintId}
          />
        )}
        {hint === '' ? null : (
          <span className="iui-file-upload__hint" id={hintId}>
            {hint}
          </span>
        )}
        <FileListView label={undefined} files={files} open={undefined} />
      </div>
    );
  },
};

// ---------- Issues ----------

/** 属性选择器里的字符串：受限指针不含引号与反斜杠，这里只是兜底。 */
const cssString = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** 把焦点移到同一张卡片里这个地址上的控件；找不到时只播报。 */
function locateField(path: string, surface: HTMLElement | null, announce: (message: string) => void): void {
  const field = surface?.querySelector<HTMLElement>(`[data-iui-path="${cssString(path)}"]`);
  const control = field?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, [contenteditable="true"], button');
  if (control === undefined || control === null) {
    announce(`找不到字段 ${path}`);
    return;
  }
  control.focus();
  announce(`已定位到 ${path}`);
}

const RULE_WHENS = ['empty', 'filled', 'always'] as const;
type RuleWhen = (typeof RULE_WHENS)[number];
const RULE_SEVERITIES: readonly DeclaredIssue['severity'][] = ['error', 'warning', 'info'];
const RULE_FORBIDDEN = ['__proto__', 'constructor', 'prototype'];

/** 实时规则：按绑定对象里的相对路径判定 empty / filled，always 恒成立。 */
interface IssueRule {
  readonly path: string | undefined;
  readonly when: RuleWhen;
  readonly severity: DeclaredIssue['severity'];
  readonly message: string;
}

/** 实时规则里的相对受限路径：不带前导斜杠、段非空、不含波浪号、不是原型链字段名。 */
function isRelativePath(value: unknown): value is string {
  return (
    isText(value) &&
    value.length > 0 &&
    value.split('/').every((segment) => segment.length > 0 && !segment.includes('~') && !RULE_FORBIDDEN.includes(segment))
  );
}

/** 组件声明里的实时规则；形状不对时返回 null，由 validateProps 拒绝。缺省 when 为 always、severity 为 error。 */
function readRules(value: unknown): readonly IssueRule[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const rules: IssueRule[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const when = item['when'] ?? 'always';
    if (!RULE_WHENS.includes(when as RuleWhen)) return null;
    const severity =
      RULE_SEVERITIES.find((candidate) => candidate === item['severity']) ??
      (item['severity'] === undefined ? 'error' : undefined);
    if (severity === undefined) return null;
    const message = item['message'];
    if (!isText(message) || message === '') return null;
    const path = item['path'];
    if (path !== undefined && !isRelativePath(path)) return null;
    if (when !== 'always' && path === undefined) return null;
    rules.push({ path, when: when as RuleWhen, severity, message });
  }
  return rules;
}

/** 实时结论：按阻断项 / 提醒数量选模板，可带分数扣减；形状不对时返回 null，由 validateProps 拒绝。 */
interface IssueVerdict {
  readonly blocked: string | undefined;
  readonly warn: string | undefined;
  readonly pass: string | undefined;
  readonly score: { readonly full: number; readonly error: number; readonly warning: number } | undefined;
}

function readVerdict(value: unknown): IssueVerdict | null | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  const readTemplate = (raw: unknown): string | undefined | null =>
    raw === undefined ? undefined : isText(raw) && raw !== '' ? raw : null;
  const blocked = readTemplate(value['blocked']);
  const warn = readTemplate(value['warn']);
  const pass = readTemplate(value['pass']);
  if (blocked === null || warn === null || pass === null) return null;
  if (blocked === undefined && warn === undefined && pass === undefined) return null;
  let score: IssueVerdict['score'];
  if (value['score'] !== undefined) {
    const raw = value['score'];
    if (!isPlainObject(raw)) return null;
    const full = raw['full'];
    const error = raw['error'];
    const warning = raw['warning'];
    if (!isNumber(full) || !isNumber(error) || !isNumber(warning) || full < 0 || error < 0 || warning < 0) return null;
    score = { full, error, warning };
  }
  return { blocked, warn, pass, score };
}

/** 按相对路径读取绑定对象里的值；路径或绑定不存在时按未找到处理。 */
function relativeValue(root: unknown, path: string | undefined): { found: boolean; value: unknown } {
  if (path === undefined) return { found: true, value: root };
  let node: unknown = root;
  for (const segment of path.split('/')) {
    if (!isPlainObject(node) || !Object.prototype.hasOwnProperty.call(node, segment)) {
      return { found: false, value: undefined };
    }
    node = node[segment];
  }
  return { found: true, value: node };
}

/** 实时规则按当前数据求值；空值与表单口径一致：缺失、null、undefined 与空串。 */
function evaluateRules(rules: readonly IssueRule[], bound: unknown, bind: string | undefined): DeclaredIssue[] {
  const issues: DeclaredIssue[] = [];
  for (const rule of rules) {
    if (rule.when !== 'always') {
      const found = relativeValue(bound, rule.path);
      const empty = !found.found || found.value === null || found.value === undefined || found.value === '';
      if (rule.when === 'empty' ? !empty : empty) continue;
    }
    issues.push({
      severity: rule.severity,
      message: rule.message,
      path: rule.path === undefined || bind === undefined ? undefined : `${bind}/${rule.path}`,
    });
  }
  return issues;
}

export const ISSUES: RendererDefinition = {
  type: 'Issues',
  version: '1.0.0',
  validateProps: (props) => {
    const rulesOK = props.rules === undefined || (props.bind !== undefined && readRules(props.rules) !== null);
    return (
      (props.items === undefined || readIssues(props.items) !== null) &&
      (props.bind === undefined || isPointer(props.bind)) &&
      optionalFlag(props.locate) &&
      rulesOK &&
      readVerdict(props.verdict) !== null
    );
  },
  render: (props, ctx) => {
    const slice = ctx.state.data;
    const bound = slice.kind === 'value' && slice.address.exists ? slice.address.value : undefined;
    const bind = isPointer(props.bind) ? props.bind : undefined;
    const declared = readRules(props.rules) ?? [];
    const liveItems = props.rules === undefined ? undefined : evaluateRules(declared, bound, bind);
    const source = bound === undefined ? props.items : bound;
    const legacy = props.rules === undefined ? (readIssues(source === undefined ? [] : source) ?? []) : [];
    const staticItems = props.rules === undefined ? [] : (readIssues(props.items) ?? []);
    const issues = liveItems === undefined ? legacy : [...liveItems, ...staticItems];
    const label = isText(props.label) && props.label !== '' ? props.label : undefined;
    const titleId = `${ctx.idPrefix}-title`;
    const locate = props.locate === true;
    const verdict = readVerdict(props.verdict) ?? undefined;
    let verdictText: string | undefined;
    if (verdict !== undefined) {
      const errors = issues.filter((issue) => issue.severity === 'error').length;
      const warnings = issues.filter((issue) => issue.severity === 'warning').length;
      const template = errors > 0 ? verdict.blocked : warnings > 0 ? verdict.warn : verdict.pass;
      if (template !== undefined) {
        const score =
          verdict.score === undefined
            ? undefined
            : Math.max(0, verdict.score.full - errors * verdict.score.error - warnings * verdict.score.warning);
        verdictText = template
          .replaceAll('{errors}', String(errors))
          .replaceAll('{warnings}', String(warnings))
          .replaceAll('{score}', score === undefined ? '' : String(score));
      }
    }
    return (
      <div className="iui-issues" role="list" aria-labelledby={label === undefined ? undefined : titleId}>
        {label === undefined ? null : (
          <div className="iui-issues__title" id={titleId}>
            {label}
          </div>
        )}
        {issues.length === 0 ? (
          <div className="iui-issues__empty">没有需要处理的问题</div>
        ) : (
          issues.map((issue: DeclaredIssue, index) => (
            <div key={`${issue.severity}:${issue.message}:${index}`} className={cx('iui-issue', `iui-issue--${issue.severity}`)} role="listitem">
              {issue.message}
              {locate && isText(issue.path) ? (
                <button
                  type="button"
                  className="iui-issue__locate"
                  aria-label={`定位：${issue.message}`}
                  onClick={(event) => locateField(issue.path as string, event.currentTarget.closest('.iui-surface'), ctx.announce)}
                >
                  定位
                </button>
              ) : null}
            </div>
          ))
        )}
        {verdictText === undefined ? null : <div className="iui-issues__verdict">{verdictText}</div>}
      </div>
    );
  },
};

// ---------- ActionBar / Button ----------

export const ACTION_BAR: RendererDefinition = {
  type: 'ActionBar',
  version: '1.0.0',
  validateProps: (props) => optionalText(props.actionLabel) && optionalFlag(props.requireSubmittable),
  render: (props, ctx) => {
    const card = ctx.state.card;
    const note = isText(props.label) && props.label !== '' ? props.label : undefined;
    // 有被控制器拒收、仍留在控件里的输入时，不能拿已保存的旧值去预检或提交。
    const refused = Number(
      useSyncExternalStore(subscribeRefusedInputs, () => String(refusedCount(ctx.surfaceId)), () => '0'),
    );
    const submittable = (props.requireSubmittable === false || card.canSubmit) && refused === 0;
    const statusId = `${ctx.idPrefix}-status`;
    const notes = [card.unsaved ? '有未保存的修改' : '', refused > 0 ? '有未保存的输入' : ''].filter(Boolean);
    return (
      <div className="iui-action-bar">
        {note === undefined ? null : <span className="iui-action-bar__note">{note}</span>}
        {notes.length === 0 ? null : (
          <span className="iui-action-bar__status" role="status" id={statusId}>
            {notes.join('，')}
          </span>
        )}
        {props.actionId === undefined ? null : (
          <ActionButton
            ctx={ctx}
            actionId={isText(props.actionId) ? props.actionId : undefined}
            className="iui-action-bar__primary"
            variant="primary"
            label={isText(props.actionLabel) && props.actionLabel !== '' ? props.actionLabel : '继续'}
            disabled={!submittable}
            describedBy={notes.length === 0 ? undefined : statusId}
          />
        )}
      </div>
    );
  },
};

const BUTTON_VARIANTS: readonly ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger'];

export const BUTTON: RendererDefinition = {
  type: 'Button',
  version: '1.0.0',
  validateProps: (props) =>
    isText(props.actionId) &&
    props.actionId !== '' &&
    isText(props.label) &&
    props.label !== '' &&
    optionalText(props.icon) &&
    optionalText(props.description) &&
    optionalPick(props.variant, BUTTON_VARIANTS) &&
    optionalFlag(props.disabled) &&
    optionalFlag(props.loading) &&
    (props.payload === undefined || isPlainObject(props.payload)),
  render: (props, ctx) => (
    <ActionButton
      ctx={ctx}
      actionId={isText(props.actionId) ? props.actionId : undefined}
      payload={props.payload}
      label={props.label ?? ''}
      icon={isText(props.icon) ? props.icon : undefined}
      description={isText(props.description) ? props.description : undefined}
      variant={pick(props.variant, BUTTON_VARIANTS, 'secondary')}
      disabled={props.disabled === true}
      loading={props.loading === true}
      onAccepted={() => ctx.announce(`已受理：${String(props.label)}`)}
    />
  ),
};

// ---------- Receipt ----------

const RECEIPT_STATUSES = ['pending', 'succeeded', 'partial', 'failed', 'unknown'] as const;
type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];
const RECEIPT_NAME: Record<ReceiptStatus, string> = { pending: '处理中', succeeded: '成功', partial: '部分生效', failed: '失败', unknown: '结果待核对' };
const RECEIPT_GLYPH: Record<ReceiptStatus, string> = { pending: '…', succeeded: '✓', partial: '◐', failed: '×', unknown: '?' };

interface ReceiptItem {
  readonly label: string;
  readonly value: string;
  readonly highlight: boolean;
}

function readReceiptItems(value: unknown): readonly ReceiptItem[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const items: ReceiptItem[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || !isText(item['label'])) {
      return null;
    }
    const raw = item['value'];
    if (raw !== null && !isText(raw) && !isNumber(raw) && typeof raw !== 'boolean') {
      return null;
    }
    items.push({ label: item['label'], value: raw === null ? EMPTY : String(raw), highlight: item['highlight'] === true });
  }
  return items;
}

export const RECEIPT: RendererDefinition = {
  type: 'Receipt',
  version: '1.0.0',
  validateProps: (props) =>
    optionalPick(props.status, RECEIPT_STATUSES) && optionalText(props.summary) && optionalText(props.meta) && optionalText(props.actionLabel) && readReceiptItems(props.items) !== null,
  render: (props, ctx) => {
    const status = pick(props.status, RECEIPT_STATUSES, 'succeeded');
    const titleId = `${ctx.idPrefix}-title`;
    const items = readReceiptItems(props.items) ?? [];
    const label = isText(props.label) && props.label !== '' ? props.label : '处理回执';
    return (
      <section className={cx('iui-receipt', `iui-receipt--${status}`)} aria-labelledby={titleId}>
        <div className="iui-receipt__header">
          <span className="iui-receipt__icon" aria-hidden="true">
            {RECEIPT_GLYPH[status]}
          </span>
          <span className="iui-receipt__title" id={titleId}>
            {label}
          </span>
          <span className="iui-receipt__status">{RECEIPT_NAME[status]}</span>
        </div>
        <div className="iui-receipt__body">
          {isText(props.summary) ? <p className="iui-receipt__summary">{props.summary}</p> : null}
          {items.length === 0 ? null : (
            <dl className="iui-receipt__items">
              {items.map((item, index) => (
                <div key={`${item.label}:${index}`} className={cx('iui-receipt__item', item.highlight && 'iui-receipt__item--highlight')}>
                  <dt className="iui-receipt__item-label">{item.label}</dt>
                  <dd className="iui-receipt__item-value">{item.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {isText(props.meta) ? <p className="iui-receipt__meta">{props.meta}</p> : null}
          {props.actionId === undefined ? null : (
            <div className="iui-receipt__footer">
              <ActionButton
                ctx={ctx}
                actionId={isText(props.actionId) ? props.actionId : undefined}
                variant="ghost"
                label={isText(props.actionLabel) && props.actionLabel !== '' ? props.actionLabel : '查看详情'}
                icon="→"
                onAccepted={() => undefined}
              />
            </div>
          )}
        </div>
      </section>
    );
  },
};

export const REVIEW: readonly RendererDefinition[] = [FILE_LIST, FILE_UPLOAD, ISSUES, ACTION_BAR, BUTTON, RECEIPT];
