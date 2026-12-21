/**
 * 表单渲染器：把 Schema、UI Schema 与获准数据交给 JSON Forms。
 *
 * 外壳给出的切片是本表按声明展开的叶地址；这里把其中的值还原成 JSON Forms 的数据树，并登记一组自定义
 * 渲染器，把布局与各类控件映射到主题类名。控件仍只经 emit 发意图：编辑意图通过后才把新值交回 JSON Forms
 * 的数据与校验，被拒则让表单重新下发切片数据。JSON Forms 自己的 onChange 不采纳，数据的唯一来源是切片。
 */
import { createContext, useCallback, useContext, useId, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import type { FieldMeta } from '@iui/protocol';
import {
  JsonFormsDispatch,
  JsonFormsStateProvider,
  withJsonFormsArrayControlProps,
  withJsonFormsControlProps,
  withJsonFormsEnumProps,
  withJsonFormsLabelProps,
  withJsonFormsLayoutProps,
} from '@jsonforms/react';
import {
  Generate,
  isBooleanControl,
  isControl,
  isDateControl,
  isEnumControl,
  isIntegerControl,
  isNumberControl,
  isObjectArrayControl,
  isPrimitiveArrayControl,
  or,
  rankWith,
  uiTypeIs,
  type ArrayControlProps,
  type ControlElement,
  type ControlProps,
  type ErrorTranslator,
  type JsonFormsRendererRegistryEntry,
  type JsonSchema,
  type LabelProps,
  type LayoutProps,
  type OwnPropsOfEnum,
  type UISchemaElement,
} from '@jsonforms/core';
import {
  HumanTouchedContext,
  Unknown,
  isPlainObject,
  type AddressSlice,
  type DeepReadonly,
  type RendererDefinition,
  type RendererContext,
  type SurfaceIntent,
} from '../catalog.js';
import { TabList } from './layout.js';
import {
  CheckControl,
  ChoiceControl,
  DateControl,
  EditSpan,
  FieldFrame,
  NumberControl,
  ReadonlyField,
  choiceText,
  cx,
  declaredState,
  fieldValue,
  idToken,
  isNumber,
  isPointer,
  isText,
  optionalText,
  readIssues,
  refusal,
  resetField,
  textOf,
  useFieldBridge,
  issuesOf,
  type ControlSlot,
  type DeclaredIssue,
  type Emit,
  type FieldBridge,
  type Option,
  type Props,
} from './shared.js';

// ---------- 路径 ----------

/** 表单绑定在整份数据上的绝对地址前缀；绑定整份数据时为空串。 */
type Bind = string;

const isIndex = (segment: string): boolean => /^(0|[1-9][0-9]*)$/.test(segment);

/** JSON Forms 的点路径 → 协议绝对地址。属性名里的点会让两者对不上，这是已知的限制。 */
const toAbsolute = (bind: Bind, path: string): string => `${bind}/${path.split('.').join('/')}`;

/** 协议绝对地址 → JSON Forms 的点路径。 */
const toRelative = (bind: Bind, path: string): string => path.slice(bind.length + 1).split('/').join('.');

/** 绝对地址里绑定的相对段。 */
const relativeSegments = (bind: Bind, path: string): string[] => path.slice(bind.length + 1).split('/');

const lastSegment = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

// ---------- 数据与 Schema ----------

/** 切片值是深冻结的副本；交给 JSON Forms 前还原成可变的普通数据。 */
function thaw(value: DeepReadonly): unknown {
  if (Array.isArray(value)) {
    return value.map(thaw);
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = thaw(item);
    }
    return copy;
  }
  return value;
}

/** 把切片里的叶地址与值还原成 JSON Forms 的数据树；路径段是数字就建数组，否则建对象。 */
function formTree(addresses: readonly AddressSlice[], bind: Bind): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const address of addresses) {
    if (!address.exists) {
      continue;
    }
    const segments = relativeSegments(bind, address.path);
    let node: Record<string, unknown> = root;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      if (segment === undefined) {
        break;
      }
      if (index === segments.length - 1) {
        node[segment] = thaw(address.value);
        break;
      }
      const next: unknown = node[segment];
      if (!isPlainObject(next) && !Array.isArray(next)) {
        const created: Record<string, unknown> | unknown[] = isIndex(segments[index + 1] ?? '') ? [] : {};
        node[segment] = created;
        node = created as Record<string, unknown>;
      } else {
        node = next as Record<string, unknown>;
      }
    }
  }
  return root;
}

/** 沿绑定内的地址段在 Schema 里定位节点；数组节点进入 items 并跳过行号。 */
function schemaNodeAt(schema: unknown, segments: readonly string[]): unknown {
  let node: unknown = schema;
  for (const segment of segments) {
    if (!isPlainObject(node)) {
      return undefined;
    }
    let current: Record<string, unknown> = node;
    if (current['type'] === 'array' && isPlainObject(current['items'])) {
      current = current['items'];
      if (isIndex(segment)) {
        continue;
      }
    }
    const properties = current['properties'];
    if (!isPlainObject(properties) || !Object.prototype.hasOwnProperty.call(properties, segment)) {
      return undefined;
    }
    node = properties[segment];
  }
  return node;
}

/** 按内容缓存对象：快照每次读取都是新副本，内容不变时要把同一个对象交给 JSON Forms。 */
function contentKey(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function cached<T>(cache: Map<string, T>, key: string, build: () => T): T {
  if (key === '') {
    return build();
  }
  let hit = cache.get(key);
  if (hit === undefined) {
    hit = build();
    if (cache.size >= 64) {
      cache.clear();
    }
    cache.set(key, hit);
  }
  return hit;
}

const schemaCache = new Map<string, JsonSchema>();

/** 就地删除 Schema 副本里某个取值的 format 关键字。 */
function dropFormat(node: unknown, format: string): void {
  if (!isPlainObject(node)) {
    return;
  }
  if (node['format'] === format) {
    delete node['format'];
  }
  for (const key of ['properties', 'items']) {
    const child = node[key];
    if (isPlainObject(child)) {
      if (key === 'items') {
        dropFormat(child, format);
      } else {
        for (const sub of Object.values(child)) {
          dropFormat(sub, format);
        }
      }
    }
  }
}

interface Labels {
  readonly schema: unknown;
  readonly bind: Bind;
  readonly labels: readonly (readonly [string, string])[];
}

/** 给 JSON Forms 的 Schema：按字段元数据补上标题；标签就是地址本身的条目（物化缺省）不算。 */
function labelledSchema(props: Props, bind: Bind): JsonSchema {
  const labels: Array<[string, string]> = [];
  for (const meta of props.fieldMeta ?? []) {
    if (isText(meta.label) && meta.label !== meta.path) {
      labels.push([meta.path, meta.label]);
    }
  }
  const input: Labels = { schema: props.schema, bind, labels };
  return cached(
    schemaCache,
    contentKey(input),
    () => {
      const copy = JSON.parse(JSON.stringify(props.schema)) as Record<string, unknown>;
      for (const [path, label] of labels) {
        const node = schemaNodeAt(copy, relativeSegments(bind, path));
        if (isPlainObject(node) && node['title'] === undefined) {
          node['title'] = label;
        }
      }
      // 协议的 decimal 不是 JSON Forms 认识的格式（金额按十进制字符串处理）：去掉，免得校验器每次编译都告警。
      dropFormat(copy, 'decimal');
      return copy as JsonSchema;
    },
  );
}

// ---------- UI Schema ----------

/** JSON Forms 的 UI Schema 节点。 */
type UiNode = Record<string, unknown>;

const LAYOUT_TYPES: readonly string[] = ['VerticalLayout', 'HorizontalLayout', 'Group', 'Categorization'];

const isUiNode = (value: unknown): value is UiNode => isPlainObject(value) && isText(value['type']);

/** 布局节点：类型是四种布局之一，且 elements 是数组。 */
const isLayoutNode = (node: UiNode): boolean => LAYOUT_TYPES.includes(node['type'] as string) && Array.isArray(node['elements']);

const elementsOf = (node: UiNode): UiNode[] => (Array.isArray(node['elements']) ? node['elements'].filter(isUiNode) : []);

/** 控件节点上的选项（协议允许 format、readonly、hidden、disabled、multi）。 */
function optionsOf(uischema: UISchemaElement | undefined): Record<string, unknown> {
  const options = (uischema as { options?: unknown } | undefined)?.options;
  return isPlainObject(options) ? options : {};
}

const control = (scope: string): ControlElement => ({ type: 'Control', scope });

/** scope 形如 #/properties/name 或 #/name 时取出属性名。 */
function scopeKey(scope: unknown): string | undefined {
  if (!isText(scope)) {
    return undefined;
  }
  return /^#\/(?:properties\/)?([^/]+)$/.exec(scope)?.[1];
}

/**
 * 缺省布局：顶层字段按 Schema 顺序排成控件；字段元数据带分组时按首次出现顺序分成 Group，未分组的排在最前。
 * 根不是对象时交给 JSON Forms 的默认生成器。
 */
function defaultUiSchema(schema: unknown, bind: Bind, metas: ReadonlyMap<string, FieldMeta>): UiNode {
  if (!isPlainObject(schema)) {
    return Generate.uiSchema(schema as JsonSchema, 'VerticalLayout', undefined, schema as JsonSchema) as unknown as UiNode;
  }
  const properties = isPlainObject(schema['properties']) ? Object.keys(schema['properties']) : [];
  if (properties.length === 0) {
    return Generate.uiSchema(schema as JsonSchema, 'VerticalLayout', undefined, schema as JsonSchema) as unknown as UiNode;
  }
  const ungrouped: ControlElement[] = [];
  const groups: Array<{ label: string; elements: ControlElement[] }> = [];
  for (const key of properties) {
    const group = metas.get(`${bind}/${key}`)?.group;
    const element = control(`#/properties/${key}`);
    if (isText(group) && group !== '') {
      let bucket = groups.find((entry) => entry.label === group);
      if (bucket === undefined) {
        bucket = { label: group, elements: [] };
        groups.push(bucket);
      }
      bucket.elements.push(element);
    } else {
      ungrouped.push(element);
    }
  }
  const elements: UiNode[] = [];
  if (ungrouped.length > 0) {
    elements.push({ type: 'VerticalLayout', elements: ungrouped });
  }
  for (const bucket of groups) {
    elements.push({ type: 'Group', label: bucket.label, elements: bucket.elements });
  }
  return { type: 'VerticalLayout', elements };
}

/**
 * 协议的 uiSchema 是具名节点映射（如 { 'ui:amount': { type: 'Control', scope: '#/amount' } }）：
 * 布局节点直接当根；控件节点按它指向的属性（没有 scope 时按名字里冒号后的部分）并进缺省布局。
 */
function mergeNamedUiSchema(generated: UiNode, named: ReadonlyArray<readonly [string, UiNode]>): UiNode {
  const root = named.map(([, node]) => node).find(isLayoutNode);
  if (root !== undefined) {
    return root;
  }
  const targets = new Map<string, UiNode>();
  for (const [name, node] of named) {
    if (node['type'] !== 'Control') {
      continue;
    }
    const key = scopeKey(node['scope']) ?? (name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name);
    targets.set(key, { ...node, scope: `#/properties/${key}` });
  }
  if (targets.size === 0) {
    return generated;
  }
  const replace = (node: UiNode): UiNode => {
    const elements = elementsOf(node);
    if (elements.length === 0) {
      return node;
    }
    return {
      ...node,
      elements: elements.map((child) => {
        const key = child['type'] === 'Control' ? scopeKey(child['scope']) : undefined;
        return key !== undefined && targets.has(key) ? (targets.get(key) as UiNode) : replace(child);
      }),
    };
  };
  return replace(generated);
}

const uiSchemaCache = new Map<string, UiNode>();

interface LayoutInput {
  readonly uiSchema: unknown;
  readonly schema: unknown;
  readonly bind: Bind;
  readonly groups: readonly (readonly [string, string])[];
}

/** 交给 JSON Forms 的 UI Schema：宿主给了布局就用布局，否则按分组元数据生成。 */
function resolveUiSchema(props: Props, schema: unknown, bind: Bind, metas: ReadonlyMap<string, FieldMeta>): UiNode {
  const groups: Array<[string, string]> = [];
  for (const meta of props.fieldMeta ?? []) {
    if (isText(meta.group)) {
      groups.push([meta.path, meta.group]);
    }
  }
  const input: LayoutInput = { uiSchema: props.uiSchema, schema, bind, groups };
  return cached(
    uiSchemaCache,
    contentKey(input),
    () => {
      const generated = defaultUiSchema(schema, bind, metas);
      const uiSchema = props.uiSchema;
      if (uiSchema === undefined) {
        return generated;
      }
      if (isUiNode(uiSchema) && isLayoutNode(uiSchema)) {
        return uiSchema;
      }
      if (!isPlainObject(uiSchema)) {
        return generated;
      }
      return mergeNamedUiSchema(
        generated,
        Object.entries(uiSchema).flatMap(([name, node]) => (isUiNode(node) ? [[name, node] as const] : [])),
      );
    },
  );
}

// ---------- 表单上下文 ----------

interface FormBridge {
  /** 所属卡片的标识：被拒的输入按卡暂存。 */
  readonly surfaceId: string;
  readonly bind: Bind;
  readonly idPrefix: string;
  /** 叶地址 → 获准切片。 */
  readonly addresses: ReadonlyMap<string, AddressSlice>;
  /** 绝对地址 → 字段元数据。 */
  readonly metas: ReadonlyMap<string, FieldMeta>;
  /** 绝对地址 → 宿主声明的问题。 */
  readonly issues: ReadonlyMap<string, readonly DeclaredIssue[]>;
  readonly emptyText: string;
  readonly resetTitle: string;
  /** 发意图；编辑通过后把新值交回 JSON Forms（handleChange），被拒则让表单重新下发切片数据。 */
  emit(intent: SurfaceIntent, handleChange: ((path: string, value: unknown) => void) | undefined): unknown;
  announce(message: string): void;
}

const FormContext = createContext<FormBridge | null>(null);

function useForm(): FormBridge {
  const form = useContext(FormContext);
  if (form === null) {
    throw new Error('表单控件只能渲染在 Form 里');
  }
  return form;
}

// ---------- 校验文案 ----------

const TYPE_NAMES: Record<string, string> = { string: '文本', number: '数字', integer: '整数', boolean: '是或否', array: '列表', object: '对象', null: '空值' };

/** 把 ajv 的校验错误翻成中文；没有覆盖到的关键字保留原文。 */
const translateError: ErrorTranslator = (error) => {
  const params = (error.params ?? {}) as Record<string, unknown>;
  const limit = params['limit'];
  switch (error.keyword) {
    case 'required':
      return '必填';
    case 'type':
      return `应为${TYPE_NAMES[String(params['type'])] ?? '正确的类型'}`;
    case 'enum':
      return '不在可选项内';
    case 'const':
      return '与要求的值不一致';
    case 'minimum':
      return `不能小于 ${String(limit)}`;
    case 'exclusiveMinimum':
      return `必须大于 ${String(limit)}`;
    case 'maximum':
      return `不能大于 ${String(limit)}`;
    case 'exclusiveMaximum':
      return `必须小于 ${String(limit)}`;
    case 'minLength':
      return `至少 ${String(limit)} 个字符`;
    case 'maxLength':
      return `最多 ${String(limit)} 个字符`;
    case 'minItems':
      return `至少 ${String(limit)} 项`;
    case 'maxItems':
      return `最多 ${String(limit)} 项`;
    case 'pattern':
    case 'format':
      return '格式不正确';
    default:
      return error.message || '校验未通过';
  }
};

const I18N = { locale: 'zh-CN', translateError };

// ---------- 控件共用的外框 ----------

interface FieldParts {
  readonly form: FormBridge;
  readonly abs: string;
  readonly address: AddressSlice;
  readonly field: FieldBridge;
  readonly id: string;
  readonly labelId: string;
  readonly value: DeepReadonly;
}

interface FieldShellProps {
  readonly control: ControlProps;
  /** 控件自带文字标签（单选、复选、可编辑文本）。 */
  readonly grouped: boolean;
  readonly readonlyText: (value: DeepReadonly) => string;
  readonly children: (parts: FieldParts, slot: ControlSlot) => ReactNode;
}

const isEmpty = (value: DeepReadonly): boolean => value === null || value === undefined || value === '';

/** 一条控件收到的校验文字拆成条目。 */
function schemaErrors(errors: string): string[] {
  return [...new Set(errors.split('\n').map((message) => message.trim()).filter(Boolean))];
}

/** 字段标题：UI Schema 或 Schema 给了就用，否则取地址最后一段。 */
function fieldLabel(label: string | undefined, abs: string): string {
  return isText(label) && label !== '' ? label : lastSegment(abs);
}

/** 字段说明：Schema 的 description 加上元数据的来源。 */
function fieldHint(description: string | undefined, meta: FieldMeta | undefined): string | undefined {
  const origin = isText(meta?.origin) && meta.origin !== '' ? `来源：${meta.origin}` : undefined;
  return [description, origin].filter(isText).join('；') || undefined;
}

/**
 * 表单控件的共同外框：按地址查获准切片，本人不可写或 UI Schema 标了只读、禁用时只读展示；
 * Schema 校验错误只在本人改过或已有值时显示，必填的空字段靠必填标记提示。
 */
function FieldShell({ control: field, grouped, readonlyText, children }: FieldShellProps): ReactElement | null {
  const form = useForm();
  const abs = toAbsolute(form.bind, field.path);
  const address = form.addresses.get(abs);
  const state = useFieldBridge(form.surfaceId, abs, (intent) => form.emit(intent, field.handleChange), form.announce, address === undefined ? undefined : fieldValue(address));
  const options = optionsOf(field.uischema);
  if (field.visible === false || options['hidden'] === true || address === undefined) {
    return null;
  }
  const meta = form.metas.get(abs);
  const declared = declaredState(meta);
  const edited = state.edited || declared.edited;
  // 空值按约定表示未填写：非必填字段不显示 Schema 校验错误，必填字段只提示必填。
  const empty = isEmpty(field.data);
  const touched = edited || !empty;
  // 控制器已按协议拒写时只显示它透传的说明，不再叠加 JSON Forms 自己的格式校验。
  const schemaIssues: DeclaredIssue[] = !touched || state.refused !== undefined
    ? []
    : empty
      ? field.required === true
        ? [{ severity: 'error', message: '必填', path: undefined }]
        : []
      : schemaErrors(field.errors).map((message) => ({ severity: 'error' as const, message, path: undefined }));
  const issues = issuesOf(form.issues.get(abs) ?? [], state).concat(schemaIssues);
  const hint = fieldHint(field.description, meta);
  const label = fieldLabel(field.label, abs);
  const id = `${form.idPrefix}-f-${idToken(field.path)}`;
  const parts: FieldParts = { form, abs, address, field: state, id, labelId: `${id}-label`, value: fieldValue(address) };
  if (!address.writable || !field.enabled || field.readonly === true) {
    return <ReadonlyField path={abs} label={label} text={readonlyText(parts.value)} hint={hint} status={declared.status} />;
  }
  return (
    <FieldFrame
      id={parts.id}
      labelId={parts.labelId}
      label={label}
      path={abs}
      required={field.required === true}
      hint={hint}
      issues={issues}
      edited={edited}
      unsaved={state.refused !== undefined}
      onReset={() => resetField(state)}
      status={declared.status}
      grouped={grouped}
    >
      {(slot) => children(parts, slot)}
    </FieldFrame>
  );
}

/** 枚举值不是字符串时（数字枚举），控件用文字比较，发意图前换回原类型。 */
function typedField(field: FieldBridge, origin: ReadonlyMap<string, unknown>): FieldBridge {
  const restore = (value: unknown): unknown =>
    Array.isArray(value) ? value.map((item) => origin.get(String(item)) ?? item) : origin.get(String(value)) ?? value;
  const emit: Emit = (intent) =>
    field.emit(intent.type === 'edit' ? { type: 'edit', path: intent.path, value: restore(intent.value) } : intent);
  return { ...field, emit };
}

// ---------- 控件渲染器 ----------

const TextRenderer = withJsonFormsControlProps(function TextRenderer(field: ControlProps): ReactElement | null {
  return (
    <FieldShell control={field} grouped readonlyText={textOf}>
      {(parts, slot) => (
        <EditSpan
          field={parts.field}
          id={parts.id}
          labelId={parts.labelId}
          slot={slot}
          value={parts.value}
          required={field.required === true}
          placeholder={parts.form.emptyText}
          multiline={optionsOf(field.uischema)['multi'] === true}
          list={false}
        />
      )}
    </FieldShell>
  );
});

const EnumRenderer = withJsonFormsEnumProps(function EnumRenderer(field: ControlProps & OwnPropsOfEnum): ReactElement | null {
  const listed = field.options ?? [];
  const origin = new Map<string, unknown>(listed.map((option) => [String(option.value), option.value]));
  const options: Option[] = listed.map((option) => ({ value: String(option.value), label: option.label }));
  return (
    <FieldShell control={field} grouped readonlyText={(value) => choiceText(options, false, value)}>
      {(parts, slot) => (
        <ChoiceControl
          field={typedField(parts.field, origin)}
          labelId={parts.labelId}
          slot={slot}
          value={parts.value}
          options={options}
          multi={false}
          inline={options.length <= 4}
        />
      )}
    </FieldShell>
  );
});

const BooleanRenderer = withJsonFormsControlProps(function BooleanRenderer(field: ControlProps): ReactElement | null {
  return (
    <FieldShell control={field} grouped readonlyText={(value) => (value === null || value === undefined ? '' : value ? '是' : '否')}>
      {(parts, slot) => <CheckControl field={parts.field} id={parts.id} labelId={parts.labelId} slot={slot} value={parts.value} required={false} />}
    </FieldShell>
  );
});

/** date 字段用原生日期控件；date-time 不在这里，落到文本渲染器（可编辑完整偏移的文本）。 */
const DateRenderer = withJsonFormsControlProps(function DateRenderer(field: ControlProps): ReactElement | null {
  return (
    <FieldShell control={field} grouped={false} readonlyText={textOf}>
      {(parts, slot) => (
        <div className="iui-field__value">
          <DateControl field={parts.field} id={parts.id} slot={slot} value={parts.value} required={field.required === true} min={undefined} max={undefined} />
        </div>
      )}
    </FieldShell>
  );
});

const NumberRenderer = withJsonFormsControlProps(function NumberRenderer(field: ControlProps): ReactElement | null {
  const schema = isPlainObject(field.schema) ? field.schema : {};
  return (
    <FieldShell control={field} grouped={false} readonlyText={(value) => (isNumber(value) ? String(value) : textOf(value))}>
      {(parts, slot) => (
        <div className="iui-field__value">
          <NumberControl
            field={parts.field}
            id={parts.id}
            slot={slot}
            value={parts.value}
            required={field.required === true}
            min={isNumber(schema['minimum']) ? schema['minimum'] : undefined}
            max={isNumber(schema['maximum']) ? schema['maximum'] : undefined}
            step={undefined}
            integer={schema['type'] === 'integer'}
            unit={undefined}
          />
        </div>
      )}
    </FieldShell>
  );
});

/** 基本类型数组：元素有枚举就是多选复选框，否则是按分隔符输入的文字列表。 */
const PrimitiveArrayRenderer = withJsonFormsControlProps(function PrimitiveArrayRenderer(field: ControlProps): ReactElement | null {
  const items = isPlainObject(field.schema) && isPlainObject(field.schema['items']) ? field.schema['items'] : {};
  const values: unknown[] = Array.isArray(items['enum']) ? items['enum'] : [];
  const origin = new Map<string, unknown>(values.map((value) => [String(value), value]));
  const options: Option[] = values.map((value) => ({ value: String(value), label: String(value) }));
  const multi = options.length > 0;
  return (
    <FieldShell control={field} grouped={multi} readonlyText={(value) => (multi ? choiceText(options, true, value) : textOf(value))}>
      {(parts, slot) =>
        multi ? (
          <ChoiceControl field={typedField(parts.field, origin)} labelId={parts.labelId} slot={slot} value={parts.value} options={options} multi inline={false} />
        ) : (
          <EditSpan
            field={parts.field}
            id={parts.id}
            labelId={parts.labelId}
            slot={slot}
            value={parts.value}
            required={field.required === true}
            placeholder={parts.form.emptyText}
            multiline={false}
            list
          />
        )
      }
    </FieldShell>
  );
});

/** 对象数组：现有行逐行展开成一组字段；增删行不是组件意图，所以不提供增删入口。 */
const ObjectArrayRenderer = withJsonFormsArrayControlProps(function ObjectArrayRenderer(field: ArrayControlProps): ReactElement | null {
  const form = useForm();
  if (field.visible === false || optionsOf(field.uischema)['hidden'] === true) {
    return null;
  }
  // 渲染器清单不逐层传递：嵌套分发直接取 JSON Forms 上下文里登记的那一份。
  // JSON Forms 给数组控件的 schema 是行 Schema；拿不到时退回到数组 Schema 的 items。
  const items =
    isPlainObject(field.schema) && isPlainObject(field.schema['properties'])
      ? field.schema
      : isPlainObject(field.arraySchema) && isPlainObject(field.arraySchema['items'])
        ? field.arraySchema['items']
        : undefined;
  const abs = toAbsolute(form.bind, field.path);
  const title = fieldLabel(field.label, abs);
  const rows = Array.isArray(field.data) ? field.data : [];
  if (items === undefined || rows.length === 0) {
    return <p className="iui-form__empty">暂无{title}</p>;
  }
  const properties = isPlainObject(items['properties']) ? Object.keys(items['properties']) : [];
  return (
    <div className="iui-form__rows">
      {rows.map((_, index) => (
        <div key={index} className="iui-form__group">
          <div className="iui-form__group-header">
            <span className="iui-form__group-title">{`${title} ${index + 1}`}</span>
          </div>
          <div className="iui-form__fields">
            {properties.map((key, position) => (
              <JsonFormsDispatch
                key={key}
                uischema={control(`#/properties/${key}`)}
                schema={items as JsonSchema}
                path={`${field.path}.${index}`}
                enabled={field.enabled}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
});

// ---------- 布局渲染器 ----------

function dispatchLayout(props: LayoutProps): ReactNode {
  const elements = elementsOf(props.uischema as unknown as UiNode);
  return elements.map((element, index) => (
    <JsonFormsDispatch key={index} uischema={element as unknown as UISchemaElement} schema={props.schema} path={props.path} enabled={props.enabled} />
  ));
}

/** 纵向布局：字段直接排进字段网格。 */
const VerticalLayoutRenderer = withJsonFormsLayoutProps(function VerticalLayoutRenderer(props: LayoutProps): ReactElement | null {
  if (props.visible === false) {
    return null;
  }
  return <div className="iui-form__fields">{dispatchLayout(props)}</div>;
});

/** 横向布局：一行内并排，放不下时换行。 */
const HorizontalLayoutRenderer = withJsonFormsLayoutProps(function HorizontalLayoutRenderer(props: LayoutProps): ReactElement | null {
  if (props.visible === false) {
    return null;
  }
  return <div className="iui-form__row">{dispatchLayout(props)}</div>;
});

/** 分组：标题、字段数，再排字段网格。 */
const GroupLayoutRenderer = withJsonFormsLayoutProps(function GroupLayoutRenderer(props: LayoutProps): ReactElement | null {
  if (props.visible === false) {
    return null;
  }
  const count = elementsOf(props.uischema as unknown as UiNode).length;
  return (
    <div className="iui-form__group">
      <div className="iui-form__group-header">
        <span className="iui-form__group-title">{props.label ?? ''}</span>
        <span className="iui-form__group-count">{count} 项</span>
      </div>
      <div className="iui-form__fields">{dispatchLayout(props)}</div>
    </div>
  );
});

/** 分类页签：页签条与当前面板都在本组件内，面板带 tabpanel 语义。 */
const CategorizationLayoutRenderer = withJsonFormsLayoutProps(function CategorizationLayoutRenderer(props: LayoutProps): ReactElement | null {
  const prefix = useId();
  const [active, setActive] = useState(0);
  if (props.visible === false) {
    return null;
  }
  const categories = elementsOf(props.uischema as unknown as UiNode);
  if (categories.length === 0) {
    return null;
  }
  const current = Math.min(active, categories.length - 1);
  return (
    <div className="iui-form__categories">
      <TabList
        tabs={categories.map((category, index) => ({ id: String(index), label: isText(category['label']) ? category['label'] : `页签 ${index + 1}` }))}
        active={current}
        onSelect={setActive}
        label={props.label}
        idPrefix={prefix}
        panelId={(index) => `${prefix}-panel-${index}`}
      />
      <div role="tabpanel" id={`${prefix}-panel-${current}`} aria-labelledby={`${prefix}-tab-${current}`}>
        {dispatchLayout({ ...props, uischema: (categories[current] as UiNode) as unknown as UISchemaElement })}
      </div>
    </div>
  );
});

/** 说明文字。 */
const LabelRenderer = withJsonFormsLabelProps(function LabelRenderer(props: LabelProps): ReactElement | null {
  if (props.visible === false) {
    return null;
  }
  return <p className="iui-form__text">{props.text}</p>;
});

/** 登记给 JSON Forms 的渲染器：全部映射到主题类名，不引入任何外部样式。 */
const RENDERERS: JsonFormsRendererRegistryEntry[] = [
  { tester: rankWith(10, uiTypeIs('Categorization')), renderer: CategorizationLayoutRenderer },
  { tester: rankWith(6, uiTypeIs('Group')), renderer: GroupLayoutRenderer },
  { tester: rankWith(5, uiTypeIs('HorizontalLayout')), renderer: HorizontalLayoutRenderer },
  { tester: rankWith(5, uiTypeIs('VerticalLayout')), renderer: VerticalLayoutRenderer },
  { tester: rankWith(5, uiTypeIs('Label')), renderer: LabelRenderer },
  { tester: rankWith(10, isObjectArrayControl), renderer: ObjectArrayRenderer },
  { tester: rankWith(8, isPrimitiveArrayControl), renderer: PrimitiveArrayRenderer },
  { tester: rankWith(6, isEnumControl), renderer: EnumRenderer },
  { tester: rankWith(5, isBooleanControl), renderer: BooleanRenderer },
  { tester: rankWith(5, isDateControl), renderer: DateRenderer },
  { tester: rankWith(5, or(isNumberControl, isIntegerControl)), renderer: NumberRenderer },
  { tester: rankWith(1, isControl), renderer: TextRenderer },
];

// ---------- 表单 ----------

interface FormViewArgs {
  readonly props: Props;
  readonly ctx: RendererContext;
  readonly addresses: readonly AddressSlice[];
}

/** 表单绑定子树里的人工修改路径数；没有上下文时返回 undefined，保留声明原文。 */
function editedCountOf(touched: readonly string[] | undefined, bind: Bind): number | undefined {
  if (touched === undefined) return undefined;
  if (bind === '') return touched.length;
  return touched.filter((path) => path === bind || path.startsWith(`${bind}/`)).length;
}

function formHeader(props: Props, titleId: string, editedCount: number | undefined): ReactNode {
  const title = isText(props.label) && props.label !== '' ? props.label : undefined;
  const badgeRaw = isText(props.badge) && props.badge !== '' ? props.badge : undefined;
  const badge = badgeRaw === undefined || editedCount === undefined ? badgeRaw : badgeRaw.replaceAll('{edited}', String(editedCount));
  const hint = isText(props.hint) && props.hint !== '' ? props.hint : undefined;
  if (title === undefined && badge === undefined && hint === undefined) {
    return null;
  }
  return (
    <div className="iui-form__header">
      {title === undefined ? null : (
        <span className="iui-form__title" id={titleId}>
          {title}
        </span>
      )}
      {badge === undefined ? null : <span className="iui-form__badge">{badge}</span>}
      {hint === undefined ? null : <span className="iui-form__hint">{hint}</span>}
    </div>
  );
}

function FormView({ props, ctx, addresses }: FormViewArgs): ReactElement {
  const bind: Bind = props.bind ?? '';
  const [sync, setSync] = useState(0);
  const touched = useContext(HumanTouchedContext);
  const editedCount = editedCountOf(touched, bind);
  const titleId = `${ctx.idPrefix}-title`;
  const index = useMemo(() => new Map(addresses.map((address) => [address.path, address] as const)), [addresses]);
  const metas = useMemo(() => new Map((props.fieldMeta ?? []).map((meta) => [meta.path, meta] as const)), [props.fieldMeta]);
  const issues = useMemo(() => {
    const byPath = new Map<string, DeclaredIssue[]>();
    for (const issue of readIssues(props.issues) ?? []) {
      if (issue.path === undefined) {
        continue;
      }
      byPath.set(issue.path, [...(byPath.get(issue.path) ?? []), issue]);
    }
    return byPath;
  }, [props.issues]);
  const formIssues = (readIssues(props.issues) ?? []).filter((issue) => issue.path === undefined);
  const schema = labelledSchema(props, bind);
  const uischema = resolveUiSchema(props, props.schema, bind, metas);
  const data = useMemo(() => formTree(addresses, bind), [addresses, bind, sync]);
  const emit = useCallback<FormBridge['emit']>(
    (intent, handleChange) => {
      const result = ctx.emit(intent);
      if (intent.type === 'edit') {
        if (refusal(result) !== null) {
          // 被拒：换一份数据树，让 JSON Forms 收回到切片里的值。
          setSync((count) => count + 1);
        } else {
          handleChange?.(toRelative(bind, intent.path), intent.value);
        }
      }
      return result;
    },
    [ctx.emit, bind],
  );
  const bridge = useMemo<FormBridge>(
    () => ({
      surfaceId: ctx.surfaceId,
      bind,
      idPrefix: ctx.idPrefix,
      addresses: index,
      metas,
      issues,
      emptyText: isText(props.emptyText) && props.emptyText !== '' ? props.emptyText : '—',
      resetTitle: isText(props.resetTitle) && props.resetTitle !== '' ? props.resetTitle : '还原为原值',
      emit,
      announce: ctx.announce,
    }),
    [bind, ctx.surfaceId, ctx.idPrefix, ctx.announce, index, metas, issues, props.emptyText, props.resetTitle, emit],
  );
  // 根布局只含布局块（缺省布局：未分组字段 + 各分组）时直接把这些块放进正文，
  // 正文里就是「字段网格 | 分组」并排，不再多包一层。
  const rootBlocks = isLayoutNode(uischema) && uischema['type'] === 'VerticalLayout' ? elementsOf(uischema) : [];
  const flattened = rootBlocks.length > 0 && rootBlocks.every(isLayoutNode);
  return (
    <FormContext.Provider value={bridge}>
      <div className={cx('iui-form', ctx.mode === 'fullscreen' && 'iui-form--wide')}>
        {formHeader(props, titleId, editedCount)}
        {formIssues.length === 0 ? null : (
          <div className="iui-form__issues">
            {formIssues.map((issue, index) => (
              <div key={index} className={`iui-field__issue iui-field__issue--${issue.severity}`}>
                {issue.message}
              </div>
            ))}
          </div>
        )}
        <div className="iui-form__body">
          <JsonFormsStateProvider initState={{ core: { data, schema, uischema }, renderers: RENDERERS, readonly: false, i18n: I18N }}>
            {flattened ? (
              rootBlocks.map((block, index) => (
                <JsonFormsDispatch key={index} uischema={block as unknown as UISchemaElement} schema={schema} path="" enabled={true} />
              ))
            ) : (
              <JsonFormsDispatch uischema={uischema as unknown as UISchemaElement} schema={schema} path="" enabled={true} />
            )}
          </JsonFormsStateProvider>
        </div>
      </div>
    </FormContext.Provider>
  );
}

/** 只读表单的字段标题：字段元数据的标签，其次 Schema 的 title，最后是地址最后一段。 */
function readonlyLabel(props: Props, path: string, meta: FieldMeta | undefined): string {
  if (meta !== undefined && isText(meta.label) && meta.label !== path) {
    return meta.label;
  }
  const node = schemaNodeAt(props.schema, relativeSegments(props.bind ?? '', path));
  return isPlainObject(node) && isText(node['title']) ? node['title'] : lastSegment(path);
}

function ReadonlyForm({ props, addresses }: FormViewArgs): ReactElement {
  const metas = new Map((props.fieldMeta ?? []).map((meta) => [meta.path, meta] as const));
  const titleId = `${props.id}-title`;
  const touched = useContext(HumanTouchedContext);
  const editedCount = editedCountOf(touched, props.bind ?? '');
  return (
    <div className="iui-form">
      {formHeader(props, titleId, editedCount)}
      <div className="iui-form__body">
        <div className="iui-form__fields">
          {addresses.map((address) => {
            const meta = metas.get(address.path);
            return (
              <ReadonlyField
                key={address.path}
                path={address.path}
                label={readonlyLabel(props, address.path, meta)}
                text={textOf(fieldValue(address))}
                hint={fieldHint(undefined, meta)}
                status={declaredState(meta).status}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

export const FORM: RendererDefinition = {
  type: 'Form',
  version: '1.0.0',
  validateProps: (props) =>
    (props.bind === undefined || props.bind === '' || isPointer(props.bind)) &&
    isPlainObject(props.schema) &&
    (props.schema['properties'] === undefined || isPlainObject(props.schema['properties'])) &&
    (props.schema['items'] === undefined || isPlainObject(props.schema['items'])) &&
    readIssues(props.issues) !== null &&
    optionalText(props.badge) &&
    optionalText(props.hint) &&
    optionalText(props.emptyText) &&
    optionalText(props.resetTitle),
  render: (props, ctx) => {
    const slice = ctx.state.data;
    return slice.kind === 'form' ? <FormView props={props} ctx={ctx} addresses={slice.addresses} /> : <Unknown text="无法显示的表单" />;
  },
  readonlyFallback: (props, ctx) => {
    const slice = ctx.state.data;
    return <ReadonlyForm props={props} ctx={ctx} addresses={slice.kind === 'form' ? slice.addresses : []} />;
  },
};
