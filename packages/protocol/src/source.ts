/**
 * 模板登记、来源引用签发与展开。
 *
 * 登记表持有不可变内容：登记、签发与解析都会深拷贝并冻结，调用方改不动内部状态。
 * 展开是纯函数，结果自带字段写权限，两个宿主据此判断 AI 更新是否越权。
 */
import { canonicalize } from './canonical.js';
import { type IUIError, type Result } from './errors.js';
import { sha256Hex } from './sha256.js';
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
  type Writable,
  COMPONENT_TYPES,
  hasOwn,
  isPlainObject,
  isRestrictedPointer,
  resolvePointer,
  validateActionDescriptors,
  validateComponentRules,
  validateComponentTree,
  validateDataValue,
  validateSchemaSubset,
  validateUiSchemaSubset,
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
  templateFingerprint: string;
  expiresAt: string;
  expiresAtMs: number;
}

interface RegistryState {
  templates: Map<string, TemplateDefinition>;
  versions: Map<string, number[]>;
  refs: Map<string, IssuedRef>;
}

const REGISTRY_STATES = new WeakMap<SourceRegistry, RegistryState>();

/** 简单可绑定组件：其写权限直接来自来源的字段元数据。 */
const SIMPLE_BINDABLE_TYPES = ['Choice', 'TextInput', 'NumberInput', 'DateInput'] as const;

/** 可声明写权限的组件类型：只有这些组件接受 writable。 */
function isBindableComponent(type: string): boolean {
  return type === 'Form' || (SIMPLE_BINDABLE_TYPES as readonly string[]).includes(type);
}

/**
 * 收集同一路径的写权限声明。
 *
 * 组件声明与来源字段元数据对同一路径必须给出相同权限，否则签发时拒绝。
 */
function collectWritableDeclarations(
  components: Component[],
  fieldMeta: FieldMeta[],
  declarations: Map<string, Writable>,
): IUIError | null {
  const add = (path: string, writable: Writable, source: string): IUIError | null => {
    const existing = declarations.get(path);
    if (existing !== undefined && existing !== writable) {
      return {
        code: 'INVALID_FIELD',
        message: `同一路径的写权限声明冲突：${path}`,
        path: `${source}${path}`,
      };
    }
    declarations.set(path, writable);
    return null;
  };
  for (const component of components) {
    if (component.writable !== undefined && typeof component.bind === 'string') {
      const error = add(component.bind, component.writable, `/components/${component.id}/writable`);
      if (error) {
        return error;
      }
    }
    for (const field of component.fieldMeta ?? []) {
      const error = add(field.path, field.writable, `/components/${component.id}/fieldMeta`);
      if (error) {
        return error;
      }
    }
  }
  for (const field of fieldMeta) {
    const error = add(field.path, field.writable, '/fieldMeta');
    if (error) {
      return error;
    }
  }
  return null;
}

/** 深拷贝：登记表只保存自己的副本，调用方改不动已登记内容。 */
function deepCopy<T>(value: T): T {
  return structuredClone(value);
}

/** 深冻结：已登记、已签发与已解析的内容都不可变。 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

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

/** 模板指纹：模板组件、模板动作、Schema 与 UI Schema 的规范化摘要。 */
function templateFingerprintOf(definition: TemplateDefinition): string {
  return sha256Hex(
    canonicalize({
      components: definition.components,
      actions: definition.actions,
      schema: definition.schema,
      uiSchema: definition.uiSchema,
    }),
  );
}

/**
 * 创建模板登记表。同一 `id@version` 只能登记一次，同一 `id` 的不同版本允许并存。
 */
export function createSourceRegistry(): SourceRegistry {
  const state: RegistryState = { templates: new Map(), versions: new Map(), refs: new Map() };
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
      state.templates.set(key, deepFreeze(deepCopy(def)));
      const versions = state.versions.get(def.id) ?? [];
      versions.push(def.version);
      state.versions.set(def.id, versions.sort((left, right) => left - right));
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
      if (definition) {
        return { ok: true, value: definition };
      }
      const known = state.versions.get(parsed.id);
      return {
        ok: false,
        error: {
          code: 'SOURCE_UNAVAILABLE',
          message: `模板不存在：${ref}`,
          detail: known ? 'version_mismatch' : 'not_found',
        },
      };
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
  const tree = validateComponentTree(def.components, root, '/components', {
    inlineBytes: Number.MAX_SAFE_INTEGER,
    expandedBytes: Number.MAX_SAFE_INTEGER,
    nodes: Number.MAX_SAFE_INTEGER,
    fields: Number.MAX_SAFE_INTEGER,
    depth: Number.MAX_SAFE_INTEGER,
    actions: Number.MAX_SAFE_INTEGER,
    rowsPerPage: Number.MAX_SAFE_INTEGER,
    sourceRefTtlMs: 0,
    confirmationTtlMs: 0,
    draftTtlMs: 0,
    readonlyTtlMs: 0,
  });
  if (!tree.ok) {
    return tree.error;
  }
  for (const component of def.components) {
    if (!(COMPONENT_TYPES as readonly string[]).includes(component.type)) {
      return {
        code: 'INVALID_FIELD',
        message: `模板含未知组件类型：${component.type}`,
        path: `/components/${component.id}/type`,
      };
    }
    const ruleError = validateComponentRules(component, `/components/${component.id}`);
    if (ruleError) {
      return ruleError;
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
  return validateUiSchemaSubset(def.uiSchema, '/uiSchema');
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
  const uiSchemaError = validateUiSchemaSubset(input.uiSchema, '/uiSchema');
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
  const conflict = collectWritableDeclarations(
    template.value.components,
    input.fieldMeta,
    new Map<string, Writable>(),
  );
  if (conflict) {
    return { ok: false, error: conflict };
  }
  const registeredActions = new Map(template.value.actions.map((action) => [action.id, action]));
  const seenActionIds = new Set<string>();
  for (const action of input.actions) {
    if (seenActionIds.has(action.id)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `来源动作 ID 重复：${action.id}`,
          path: '/actions',
        },
      };
    }
    seenActionIds.add(action.id);
    const registered = registeredActions.get(action.id);
    if (!registered) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `来源动作不在已核准的模板内：${action.id}`,
          path: '/actions',
        },
      };
    }
    if (registered.kind !== action.kind) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `来源动作的类别超出模板登记：${action.id}`,
          path: '/actions',
        },
      };
    }
    for (const key of ['read', 'write'] as const) {
      const allowed = registered[key];
      const requested = action[key];
      if (requested === undefined) {
        continue;
      }
      if (allowed === undefined) {
        return {
          ok: false,
          error: {
            code: 'INVALID_FIELD',
            message: `来源动作的 ${key} 超出模板登记：${action.id}`,
            path: '/actions',
          },
        };
      }
      for (const pointer of requested) {
        if (!allowed.includes(pointer)) {
          return {
            ok: false,
            error: {
              code: 'INVALID_FIELD',
              message: `来源动作的 ${key} 超出模板登记：${action.id}`,
              path: '/actions',
            },
          };
        }
      }
    }
  }
  for (const component of template.value.components) {
    if (component.actionId === undefined) {
      continue;
    }
    if (!seenActionIds.has(component.actionId)) {
      return {
        ok: false,
        error: {
          code: 'ACTION_UNAVAILABLE',
          message: `组件引用的动作不在来源请求内：${component.actionId}`,
          path: `/components/${component.id}/actionId`,
        },
      };
    }
  }
  for (const action of input.actions) {
    const referenced = template.value.components.some(
      (component) => component.actionId === action.id,
    );
    if (!referenced) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `来源动作没有被任何组件引用：${action.id}`,
          path: '/actions',
        },
      };
    }
  }
  const descriptorCheck = validateActionDescriptors(input.actionDescriptors, '/actionDescriptors');
  if (!descriptorCheck.ok) {
    return { ok: false, error: descriptorCheck.error };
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
  for (const descriptor of input.actionDescriptors) {
    const request = input.actions.find((action) => action.id === descriptor.id);
    if (!request) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `有效动作没有对应的来源请求：${descriptor.id}`,
          path: '/actionDescriptors',
        },
      };
    }
    if (request.kind !== descriptor.kind) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `有效动作的类别与来源请求不一致：${descriptor.id}`,
          path: '/actionDescriptors',
        },
      };
    }
    for (const key of ['read', 'write'] as const) {
      const declared = request[key];
      const effective = descriptor[key] ?? [];
      if (declared === undefined) {
        if (effective.length > 0) {
          return {
            ok: false,
            error: {
              code: 'INVALID_FIELD',
              message: `有效动作的 ${key} 超出来源请求声明：${descriptor.id}`,
              path: '/actionDescriptors',
            },
          };
        }
        continue;
      }
      for (const pointer of effective) {
        if (!declared.includes(pointer)) {
          return {
            ok: false,
            error: {
              code: 'INVALID_FIELD',
              message: `有效动作的 ${key} 超出来源请求声明：${descriptor.id}`,
              path: '/actionDescriptors',
            },
          };
        }
      }
    }
  }
  const expiresAtMs = input.now.getTime() + 900000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const ref = `src_${randomSuffix()}`;
  state.refs.set(
    ref,
    deepFreeze({
      ref,
      scope: { ...input.scope },
      templateId: template.value.id,
      templateVersion: template.value.version,
      sourceVersion: input.sourceVersion,
      schema: deepCopy(input.schema),
      uiSchema: deepCopy(input.uiSchema),
      initial: deepCopy(input.initial),
      fieldMeta: deepCopy(input.fieldMeta),
      issues: deepCopy(input.issues),
      actions: input.actions.map((action) => projectActionRequest(action)),
      actionDescriptors: deepCopy(input.actionDescriptors),
      components: deepCopy(template.value.components),
      templateFingerprint: templateFingerprintOf(template.value),
      expiresAt,
      expiresAtMs,
    }),
  );
  return { ok: true, value: { ref, expiresAt } };
}

/** 来源请求只保留标识、类别与读写路径，宿主属性不得进入视图。 */
function projectActionRequest(action: ActionRequest): ActionRequest {
  const projected: ActionRequest = { id: action.id, kind: action.kind };
  if (action.read !== undefined) {
    projected.read = [...action.read];
  }
  if (action.write !== undefined) {
    projected.write = [...action.write];
  }
  return projected;
}

/** 生成 24 位小写十六进制随机后缀，浏览器与 Node 通用。 */
function randomSuffix(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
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
  const snapshot: SourceSnapshot = deepFreeze({
    ref: issued.ref,
    templateId: issued.templateId,
    templateVersion: issued.templateVersion,
    templateFingerprint: issued.templateFingerprint,
    sourceVersion: issued.sourceVersion,
    schema: issued.schema,
    uiSchema: issued.uiSchema,
    initial: issued.initial,
    fieldMeta: issued.fieldMeta,
    issues: issued.issues,
    actions: issued.actions,
    actionDescriptors: issued.actionDescriptors,
    components: issued.components,
    expiresAt: issued.expiresAt,
    scope: { ...issued.scope },
  });
  return { ok: true, value: snapshot };
}

/**
 * 展开来源：把模板组件、动作、初始数据与字段元数据组合成视图。
 *
 * 视图动作是模型可申请的请求，宿主属性只出现在顶层有效动作清单里；
 * 写权限随视图一起给出，展开后的视图可独立判断 AI 更新是否越权。
 */
export function expand(source: SourceSnapshot): ExpandedSource {
  const components = source.components.map((component) => ({ ...component }));
  for (const component of components) {
    if (component.type !== 'Form') {
      continue;
    }
    if (component.schema === undefined) {
      component.schema = source.schema;
    }
    if (component.uiSchema === undefined) {
      component.uiSchema = source.uiSchema;
    }
  }
  const metaByPath = new Map(source.fieldMeta.map((field) => [field.path, field]));
  for (const component of components) {
    if (!isBindableComponent(component.type) || typeof component.bind !== 'string') {
      continue;
    }
    const meta = metaByPath.get(component.bind);
    if (meta) {
      component.writable = meta.writable;
    }
  }
  for (const field of source.fieldMeta) {
    for (const path of resolveFieldPaths(source.initial, field.path)) {
      for (const form of findFormsForPath(components, path)) {
        const metadata: FieldMeta = { path, label: field.label, writable: field.writable };
        if (field.group !== undefined) {
          metadata.group = field.group;
        }
        if (field.origin !== undefined) {
          metadata.origin = field.origin;
        }
        const existing = form.fieldMeta ?? [];
        const position = existing.findIndex((entry) => entry.path === path);
        form.fieldMeta =
          position >= 0
            ? existing.map((entry, index) => (index === position ? metadata : entry))
            : [...existing, metadata];
      }
    }
  }
  const view: InlineView = {
    modes: ['inline', 'fullscreen'],
    root: inferRoot(components) ?? components[0]?.id ?? 'template',
    components,
    actions: source.actions.map((action) => projectActionRequest(action)),
  };
  const fields = source.fieldMeta.flatMap((field) =>
    resolveFieldPaths(source.initial, field.path).map((path) => {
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
    actions: orderActions(source.actions, source.actionDescriptors),
    fingerprint: source.templateFingerprint,
  };
}

/**
 * 字段路径的三种形态：已是具体路径、行模板、没有行。
 *
 * 已是具体路径的原样保留；行模板按实际存在的行生成行子路径；没有行时只保留集合路径。
 */
function resolveFieldPaths(data: unknown, path: string): string[] {
  if (resolvePointer(data, path).found) {
    return [path];
  }
  const expanded = expandTemplatePaths(data, path.slice(1).split('/'), '');
  if (expanded.paths.length > 0) {
    return expanded.paths;
  }
  if (expanded.expanded) {
    return [expanded.collectionPath];
  }
  return [path];
}

interface TemplateExpansion {
  paths: string[];
  collectionPath: string;
  expanded: boolean;
}

function expandTemplatePaths(
  data: unknown,
  segments: string[],
  prefix: string,
): TemplateExpansion {
  if (segments.length === 0) {
    return { paths: prefix === '' ? [] : [prefix], collectionPath: prefix, expanded: false };
  }
  const head = segments[0];
  const rest = segments.slice(1);
  if (head === undefined) {
    return { paths: [], collectionPath: prefix, expanded: false };
  }
  if (Array.isArray(data)) {
    const index = Number(head);
    if (!Number.isInteger(index) || index < 0 || index >= data.length) {
      return { paths: [], collectionPath: prefix, expanded: false };
    }
    return expandTemplatePaths(data[index], rest, `${prefix}/${head}`);
  }
  if (!isPlainObject(data) || !hasOwn(data, head)) {
    // 该段在数据里缺失：字段可能合法留空，路径原样保留。
    return { paths: [`${prefix}/${[head, ...rest].join('/')}`], collectionPath: prefix, expanded: false };
  }
  const value = data[head];
  const path = `${prefix}/${head}`;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { paths: [], collectionPath: path, expanded: true };
    }
    if (rest.length === 0 || !value.every((item) => isPlainObject(item))) {
      return { paths: [path], collectionPath: path, expanded: true };
    }
    const paths: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const rowPath = `${path}/${index}`;
      const expanded = expandTemplatePaths(value[index], rest, rowPath);
      if (expanded.paths.length === 0) {
        // 该行缺少可选字段：保留这一行的路径，不影响其他行。
        paths.push(`${rowPath}/${rest.join('/')}`);
        continue;
      }
      paths.push(...expanded.paths);
    }
    return { paths, collectionPath: path, expanded: true };
  }
  return expandTemplatePaths(value, rest, path);
}

/** 找到能承载该字段路径的表单组件：绑定子树包含该路径的表单。 */
function findFormsForPath(components: Component[], path: string): Component[] {
  return components.filter((component) => {
    if (component.type !== 'Form') {
      return false;
    }
    const prefix = typeof component.bind === 'string' ? component.bind : '';
    return prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
  });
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
