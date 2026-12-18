/**
 * 模板登记、来源引用签发与展开。
 *
 * 来源引用是不透明短引用，只在签发主体与会话内有效；展开是纯函数，
 * 结果自带字段写权限，两个宿主据此判断 AI 更新是否越权。
 */
import { createHash, randomBytes } from 'node:crypto';

import { canonicalize } from './canonical.js';
import { type IUIError, type Result } from './errors.js';
import {
  type ActionDescriptor,
  type ActionRequest,
  type Component,
  type FieldMeta,
  type InlineView,
  type Issue,
  type Scope,
  type TemplateRef,
  type View,
  COMPONENT_TYPES,
  hasOwn,
  isPlainObject,
  isRestrictedPointer,
  validateActionDescriptors,
  validateComponentTree,
  validateDataValue,
  validateSchemaSubset,
} from './validate.js';

/** 模板定义：固定组件、动作与数据契约。 */
export interface TemplateDefinition {
  id: string;
  version: number;
  components: Component[];
  actions: ActionDescriptor[];
  schema: Record<string, unknown>;
  uiSchema: Record<string, unknown>;
}

/** 宿主登记的来源快照。 */
export interface SourceSnapshot {
  ref: string;
  templateId: string;
  templateVersion: number;
  templateFingerprint: string;
  sourceVersion: string;
  schema: Record<string, unknown>;
  uiSchema: Record<string, unknown>;
  initial: Record<string, unknown>;
  fieldMeta: FieldMeta[];
  issues: Issue[];
  actions: ActionRequest[];
  actionDescriptors: ActionDescriptor[];
  components: Component[];
  expiresAt: string;
  scope: Scope;
}

/** 签发来源引用的入参。 */
export interface IssueSourceInput {
  scope: Scope;
  template: TemplateRef;
  sourceVersion: string;
  schema: Record<string, unknown>;
  uiSchema: Record<string, unknown>;
  initial: Record<string, unknown>;
  fieldMeta: FieldMeta[];
  issues: Issue[];
  actions: ActionRequest[];
  actionDescriptors: ActionDescriptor[];
  now: Date;
}

/** 解析来源引用的上下文。 */
export interface ResolveSourceContext {
  scope: Scope;
  now: Date;
}

/** 展开结果。 */
export interface ExpandedSource {
  view: View;
  data: Record<string, unknown>;
  fields: { path: string; label: string; group?: string }[];
  actions: ActionDescriptor[];
  fingerprint: string;
}

/** 模板登记表的公开形状。 */
export interface SourceRegistry {
  register(def: TemplateDefinition): Result<void>;
  get(ref: TemplateRef): Result<TemplateDefinition>;
  size(): number;
}

interface IssuedRef {
  ref: string;
  scope: Scope;
  templateId: string;
  templateVersion: number;
  sourceVersion: string;
  schema: Record<string, unknown>;
  uiSchema: Record<string, unknown>;
  initial: Record<string, unknown>;
  fieldMeta: FieldMeta[];
  issues: Issue[];
  actions: ActionRequest[];
  actionDescriptors: ActionDescriptor[];
  components: Component[];
  expiresAt: string;
  expiresAtMs: number;
}

interface RegistryState {
  templates: Map<string, TemplateDefinition>;
  refs: Map<string, IssuedRef>;
}

const REGISTRY_STATES = new WeakMap<SourceRegistry, RegistryState>();

/** 简单可绑定组件：其写权限直接来自来源的字段元数据。 */
const SIMPLE_BINDABLE_TYPES = ['Choice', 'TextInput', 'NumberInput', 'DateInput'] as const;

function registryState(registry: SourceRegistry): RegistryState | undefined {
  return REGISTRY_STATES.get(registry);
}

function templateKey(id: string, version: number): string {
  return `${id}@${version}`;
}

/** 拆分 `id@version` 形式的模板引用。 */
function parseTemplateRef(ref: string): { id: string; version: number } | null {
  const separator = ref.lastIndexOf('@');
  if (separator <= 0 || separator === ref.length - 1) {
    return null;
  }
  const id = ref.slice(0, separator);
  const versionText = ref.slice(separator + 1);
  if (!/^[1-9][0-9]*$/.test(versionText)) {
    return null;
  }
  return { id, version: Number(versionText) };
}

/** 推断模板的根组件：未被任何组件引用的唯一节点。 */
function inferRoot(components: Component[]): string | null {
  const referenced = new Set<string>();
  for (const component of components) {
    for (const child of Array.isArray(component.children) ? component.children : []) {
      referenced.add(child);
    }
  }
  const roots = components.filter((component) => !referenced.has(component.id));
  if (roots.length === 1) {
    return roots[0]?.id ?? null;
  }
  return null;
}

/** 动作指纹只取标识、类别与读写路径，收窄准备策略不影响模板身份。 */
function fingerprintOf(
  components: Component[],
  actions: ActionRequest[],
  schema: unknown,
  uiSchema: unknown,
): string {
  const payload = {
    components,
    actions: actions.map((action) => ({
      id: action.id,
      kind: action.kind,
      read: action.read ?? [],
      write: action.write ?? [],
    })),
    schema,
    uiSchema,
  };
  return createHash('sha256').update(canonicalize(payload), 'utf8').digest('hex');
}

/**
 * 创建模板登记表。同一 `id@version` 只能登记一次，同一 `id` 的不同版本允许并存。
 */
export function createSourceRegistry(): SourceRegistry {
  const state: RegistryState = { templates: new Map(), refs: new Map() };
  const registry: SourceRegistry = {
    register(def: TemplateDefinition): Result<void> {
      const error = validateTemplateDefinition(def);
      if (error) {
        return { ok: false, error };
      }
      const key = templateKey(def.id, def.version);
      if (state.templates.has(key)) {
        return {
          ok: false,
          error: {
            code: 'DUPLICATE_CONFLICT',
            message: `模板已登记：${key}`,
            path: `/${key}`,
          },
        };
      }
      state.templates.set(key, def);
      return { ok: true, value: undefined };
    },
    get(ref: TemplateRef): Result<TemplateDefinition> {
      const parsed = parseTemplateRef(ref);
      if (!parsed) {
        return {
          ok: false,
          error: {
            code: 'INVALID_FIELD',
            message: `模板引用格式不合法：${ref}`,
            path: '/template',
          },
        };
      }
      const definition = state.templates.get(templateKey(parsed.id, parsed.version));
      if (!definition) {
        return {
          ok: false,
          error: {
            code: 'SOURCE_UNAVAILABLE',
            message: `模板不存在：${ref}`,
            detail: state.templates.has(templateKey(parsed.id, 0)) ? 'version_mismatch' : 'not_found',
          },
        };
      }
      return { ok: true, value: definition };
    },
    size(): number {
      return state.templates.size;
    },
  };
  REGISTRY_STATES.set(registry, state);
  return registry;
}

function validateTemplateDefinition(def: TemplateDefinition): IUIError | null {
  if (!def || typeof def !== 'object') {
    return { code: 'INVALID_FIELD', message: '模板定义必须是普通对象' };
  }
  if (typeof def.id !== 'string' || def.id.length === 0) {
    return { code: 'INVALID_FIELD', message: '模板 ID 必须是非空字符串', path: '/id' };
  }
  if (typeof def.version !== 'number' || !Number.isSafeInteger(def.version) || def.version < 1) {
    return { code: 'INVALID_FIELD', message: '模板版本必须是大于等于 1 的安全整数', path: '/version' };
  }
  if (!Array.isArray(def.components)) {
    return { code: 'INVALID_FIELD', message: '模板组件必须是数组', path: '/components' };
  }
  const root = inferRoot(def.components);
  if (root === null) {
    return { code: 'INVALID_FIELD', message: '模板必须只有一个根组件', path: '/components' };
  }
  const tree = validateComponentTree(def.components, root, '/components');
  if (!tree.ok) {
    return tree.error;
  }
  for (const component of def.components) {
    if (!isKnownComponentType(component.type)) {
      return {
        code: 'INVALID_FIELD',
        message: `模板含未知组件类型：${component.type}`,
        path: `/components/${component.id}/type`,
      };
    }
  }
  const descriptors = validateActionDescriptors(def.actions, '/actions');
  if (!descriptors.ok) {
    return descriptors.error;
  }
  const declared = new Set(descriptors.value.map((action) => action.id));
  for (const component of def.components) {
    if (component.actionId === undefined) {
      continue;
    }
    if (!declared.has(component.actionId)) {
      return {
        code: 'INVALID_FIELD',
        message: `模板组件引用了未声明的动作：${component.actionId}`,
        path: `/components/${component.id}/actionId`,
      };
    }
  }
  for (const action of descriptors.value) {
    const referenced = def.components.some((component) => component.actionId === action.id);
    if (!referenced) {
      return {
        code: 'INVALID_FIELD',
        message: `模板动作没有被任何组件引用：${action.id}`,
        path: '/actions',
      };
    }
  }
  const schemaError = validateSchemaSubset(def.schema, '/schema');
  if (schemaError) {
    return schemaError;
  }
  return validateSchemaSubset(def.uiSchema, '/uiSchema');
}

function isKnownComponentType(type: string): boolean {
  return (COMPONENT_TYPES as readonly string[]).includes(type);
}

/**
 * 签发来源引用：只接受范围、模板与字段数据，不接受模型提供的引用。
 */
export function issueSourceRef(
  registry: SourceRegistry,
  input: IssueSourceInput,
): Result<{ ref: string; expiresAt: string }> {
  const state = registryState(registry);
  if (!state) {
    return { ok: false, error: { code: 'INVALID_FIELD', message: '登记表不是由 createSourceRegistry 创建的' } };
  }
  if (!isScope(input.scope)) {
    return { ok: false, error: { code: 'INVALID_FIELD', message: '范围必须包含租户、主体与会话', path: '/scope' } };
  }
  if (typeof input.sourceVersion !== 'string' || input.sourceVersion.length === 0) {
    return {
      ok: false,
      error: { code: 'INVALID_FIELD', message: '源版本必须是非空字符串', path: '/sourceVersion' },
    };
  }
  const template = registry.get(input.template);
  if (!template.ok) {
    return template;
  }
  const schemaError = validateSchemaSubset(input.schema, '/schema');
  if (schemaError) {
    return { ok: false, error: schemaError };
  }
  const uiSchemaError = validateSchemaSubset(input.uiSchema, '/uiSchema');
  if (uiSchemaError) {
    return { ok: false, error: uiSchemaError };
  }
  const initialError = validateDataValue(input.initial, '/initial');
  if (initialError) {
    return { ok: false, error: initialError };
  }
  const fieldError = validateFieldMeta(input.fieldMeta);
  if (fieldError) {
    return { ok: false, error: fieldError };
  }
  const templateActionIds = new Set(template.value.actions.map((action) => action.id));
  for (const action of input.actions) {
    if (!templateActionIds.has(action.id)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `来源动作不在已核准的模板内：${action.id}`,
          path: '/actions',
        },
      };
    }
  }
  const declaredIds = new Set(input.actions.map((action) => action.id));
  const descriptorIds = new Set(input.actionDescriptors.map((action) => action.id));
  if (declaredIds.size !== descriptorIds.size) {
    return {
      ok: false,
      error: {
        code: 'INVALID_FIELD',
        message: '来源动作与有效动作清单的标识集合不一致',
        path: '/actionDescriptors',
      },
    };
  }
  for (const id of declaredIds) {
    if (!descriptorIds.has(id)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `来源动作与有效动作清单的标识集合不一致：${id}`,
          path: '/actionDescriptors',
        },
      };
    }
  }
  const expiresAtMs = input.now.getTime() + 900000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const ref = `src_${randomBytes(12).toString('hex')}`;
  state.refs.set(ref, {
    ref,
    scope: { ...input.scope },
    templateId: template.value.id,
    templateVersion: template.value.version,
    sourceVersion: input.sourceVersion,
    schema: input.schema,
    uiSchema: input.uiSchema,
    initial: input.initial,
    fieldMeta: input.fieldMeta,
    issues: input.issues,
    actions: input.actions,
    actionDescriptors: input.actionDescriptors,
    components: template.value.components,
    expiresAt,
    expiresAtMs,
  });
  return { ok: true, value: { ref, expiresAt } };
}

function isScope(scope: Scope): boolean {
  return (
    typeof scope === 'object' &&
    scope !== null &&
    typeof scope.tenantId === 'string' &&
    scope.tenantId.length > 0 &&
    typeof scope.actorId === 'string' &&
    scope.actorId.length > 0 &&
    typeof scope.sessionId === 'string' &&
    scope.sessionId.length > 0
  );
}

function validateFieldMeta(fieldMeta: FieldMeta[]): IUIError | null {
  if (!Array.isArray(fieldMeta)) {
    return { code: 'INVALID_FIELD', message: '字段元数据必须是数组', path: '/fieldMeta' };
  }
  const seen = new Set<string>();
  for (let index = 0; index < fieldMeta.length; index += 1) {
    const field = fieldMeta[index];
    if (!field || typeof field !== 'object') {
      return { code: 'INVALID_FIELD', message: '字段元数据必须是普通对象', path: `/fieldMeta/${index}` };
    }
    if (!isRestrictedPointer(field.path)) {
      return {
        code: 'INVALID_FIELD',
        message: `字段路径不是受限 JSON Pointer：${String(field.path)}`,
        path: `/fieldMeta/${index}/path`,
      };
    }
    if (seen.has(field.path)) {
      return {
        code: 'INVALID_FIELD',
        message: `字段路径重复：${field.path}`,
        path: `/fieldMeta/${index}/path`,
      };
    }
    seen.add(field.path);
    if (typeof field.label !== 'string' || field.label.length === 0) {
      return {
        code: 'INVALID_FIELD',
        message: '字段标签必须是非空字符串',
        path: `/fieldMeta/${index}/label`,
      };
    }
    if (!['none', 'user', 'ai', 'both'].includes(field.writable)) {
      return {
        code: 'INVALID_FIELD',
        message: `字段写权限取值不合法：${String(field.writable)}`,
        path: `/fieldMeta/${index}/writable`,
      };
    }
  }
  return null;
}

/**
 * 解析来源引用：逐字段比对范围，检查有效期与模板版本。
 */
export function resolveSource(
  registry: SourceRegistry,
  ctx: ResolveSourceContext,
  ref: string,
): Result<SourceSnapshot> {
  const state = registryState(registry);
  if (!state) {
    return { ok: false, error: { code: 'INVALID_FIELD', message: '登记表不是由 createSourceRegistry 创建的' } };
  }
  const issued = state.refs.get(ref);
  if (!issued) {
    return {
      ok: false,
      error: { code: 'SOURCE_UNAVAILABLE', message: '来源引用不存在', detail: 'not_found' },
    };
  }
  if (
    issued.scope.tenantId !== ctx.scope.tenantId ||
    issued.scope.actorId !== ctx.scope.actorId ||
    issued.scope.sessionId !== ctx.scope.sessionId
  ) {
    return {
      ok: false,
      error: { code: 'SOURCE_UNAVAILABLE', message: '来源引用与当前范围不匹配', detail: 'scope_mismatch' },
    };
  }
  if (ctx.now.getTime() >= issued.expiresAtMs) {
    return {
      ok: false,
      error: { code: 'SOURCE_UNAVAILABLE', message: '来源引用已过期', detail: 'expired' },
    };
  }
  const template = registry.get(templateKey(issued.templateId, issued.templateVersion));
  if (!template.ok) {
    return {
      ok: false,
      error: { code: 'SOURCE_UNAVAILABLE', message: '模板版本不存在', detail: 'version_mismatch' },
    };
  }
  const declaredIds = new Set(issued.actions.map((action) => action.id));
  const descriptorIds = new Set(issued.actionDescriptors.map((action) => action.id));
  if (declaredIds.size !== descriptorIds.size || [...declaredIds].some((id) => !descriptorIds.has(id))) {
    return {
      ok: false,
      error: {
        code: 'INVALID_FIELD',
        message: '来源动作与有效动作清单的标识集合不一致',
        path: '/actionDescriptors',
      },
    };
  }
  const snapshot: SourceSnapshot = {
    ref: issued.ref,
    templateId: issued.templateId,
    templateVersion: issued.templateVersion,
    templateFingerprint: fingerprintOf(
      template.value.components,
      template.value.actions,
      template.value.schema,
      template.value.uiSchema,
    ),
    sourceVersion: issued.sourceVersion,
    schema: issued.schema,
    uiSchema: issued.uiSchema,
    initial: issued.initial,
    fieldMeta: issued.fieldMeta,
    issues: issued.issues,
    actions: issued.actions,
    actionDescriptors: issued.actionDescriptors,
    components: template.value.components,
    expiresAt: issued.expiresAt,
    scope: issued.scope,
  };
  return { ok: true, value: snapshot };
}

/**
 * 展开来源：把模板组件、动作、初始数据与字段元数据组合成视图。
 *
 * 写权限随视图一起给出，展开后的视图可独立判断 AI 更新是否越权。
 */
export function expand(source: SourceSnapshot): ExpandedSource {
  const components = source.components.map((component) => ({ ...component }));
  const simpleByBind = new Map<string, Component>();
  for (const component of components) {
    if (SIMPLE_BINDABLE_TYPES.includes(component.type as (typeof SIMPLE_BINDABLE_TYPES)[number])) {
      if (typeof component.bind === 'string') {
        simpleByBind.set(component.bind, component);
      }
    }
  }
  const formById = new Map<string, Component>();
  for (const component of components) {
    if (component.type === 'Form') {
      formById.set(component.id, component);
    }
  }
  for (const field of source.fieldMeta) {
    const simple = simpleByBind.get(field.path);
    if (simple) {
      simple.writable = field.writable;
      continue;
    }
    const form = findFormForPath(components, field.path);
    if (!form) {
      continue;
    }
    const metadata: FieldMeta = { path: field.path, label: field.label, writable: field.writable };
    if (field.group !== undefined) {
      metadata.group = field.group;
    }
    if (field.origin !== undefined) {
      metadata.origin = field.origin;
    }
    const existing = form.fieldMeta ?? [];
    form.fieldMeta = [...existing, metadata];
  }
  const view: InlineView = {
    modes: ['inline', 'fullscreen'],
    root: inferRoot(components) ?? components[0]?.id ?? 'template',
    components,
    actions: orderActions(source.actions, source.actionDescriptors),
  };
  const fields = source.fieldMeta.flatMap((field) =>
    expandFieldPaths(source.initial, field.path).map((path) => {
      const expanded: { path: string; label: string; group?: string } = { path, label: field.label };
      if (field.group !== undefined) {
        expanded.group = field.group;
      }
      return expanded;
    }),
  );
  return {
    view,
    data: source.initial,
    fields,
    actions: source.actionDescriptors,
    fingerprint: fingerprintOf(source.components, source.actions, source.schema, source.uiSchema),
  };
}

/** 按数据中的数组行展开字段路径。 */
function expandFieldPaths(data: unknown, path: string): string[] {
  const expanded = expandSegments(data, path.slice(1).split('/'), '');
  return expanded.length > 0 ? expanded : [path];
}

function expandSegments(data: unknown, segments: string[], prefix: string): string[] {
  if (segments.length === 0) {
    return prefix === '' ? [] : [prefix];
  }
  const head = segments[0];
  const rest = segments.slice(1);
  if (head === undefined) {
    return [];
  }
  if (Array.isArray(data)) {
    const index = Number(head);
    if (!Number.isInteger(index) || index < 0 || index >= data.length) {
      return [];
    }
    return expandSegments(data[index], rest, `${prefix}/${head}`);
  }
  if (!isPlainObject(data) || !hasOwn(data, head)) {
    return [];
  }
  const value = data[head];
  const path = `${prefix}/${head}`;
  if (Array.isArray(value)) {
    if (rest.length === 0 || value.length === 0 || !value.every((item) => isPlainObject(item))) {
      return [path];
    }
    const expanded: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      expanded.push(...expandSegments(value[index], rest, `${path}/${index}`));
    }
    return expanded;
  }
  return expandSegments(value, rest, path);
}

/** 找到能承载该字段路径的表单组件：绑定子树包含该路径的第一个表单。 */
function findFormForPath(components: Component[], path: string): Component | undefined {
  for (const component of components) {
    if (component.type !== 'Form') {
      continue;
    }
    const prefix = typeof component.bind === 'string' ? component.bind : '';
    if (prefix === '' || path.startsWith(`${prefix}/`)) {
      return component;
    }
  }
  return undefined;
}

/** 有效动作按来源声明顺序排列。 */
function orderActions(
  actions: ActionRequest[],
  descriptors: ActionDescriptor[],
): ActionDescriptor[] {
  const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const ordered: ActionDescriptor[] = [];
  for (const action of actions) {
    const descriptor = byId.get(action.id);
    if (descriptor) {
      ordered.push(descriptor);
    }
  }
  for (const descriptor of descriptors) {
    if (!ordered.includes(descriptor)) {
      ordered.push(descriptor);
    }
  }
  return ordered;
}
