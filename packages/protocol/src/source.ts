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
  SIMPLE_INPUT_TYPES,
  collectFormFields,
  formRecordWritable,
  hasOwn,
  isArrayIndex,
  isPlainObject,
  isRestrictedPointer,
  schemaNodeAt,
  settleWritable,
  type FormFieldRecord,
  validateActionDescriptors,
  validateComponentRules,
  validateComponentTree,
  validateDataValue,
  validateFormFormats,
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

/** 行模板遍历停下时剩余的模板段；为空表示已到达具体字段。 */
interface ConcretedPath {
  path: string;
  collection: boolean;
  rest: string[];
}

/** 一张表单在投影前的声明：组件、是否继承来源 Schema，以及按具体地址的记录。 */
interface FormOwner {
  component: Component;
  /** 模板未自带 schema，展开时继承来源 Schema。 */
  inherited: boolean;
  bind: string;
  records: Map<string, FormFieldRecord>;
  /** 没有数据时仍可见的声明路径；之外的记录是实际行、实际空集合或缺值集合。 */
  bare: Set<string>;
}

/** 一条来源元数据落实到的具体地址，以及接收它的表单。 */
interface SourceTarget extends ConcretedPath {
  meta: FieldMeta;
  /** 确实声明了来源行模板底层字段、应接收这条展示元数据的表单。 */
  receivers: FormOwner[];
}

/** 一个具体地址上的所有权与合并中的写权限。 */
interface PathPlan {
  /** 实际声明该地址的表单。 */
  forms: FormOwner[];
  /** 映射到该地址的来源记录，按来源声明顺序。 */
  source: SourceTarget[];
  /** 来源独有字段唯一最深的继承表单；没有或归属不明时为空。 */
  fallback: FormOwner | undefined;
  /** 最终权限：显式合并值，没有显式声明时为 user；与声明索引共用同一份裁决。 */
  writable: Writable;
  /** 是否有任何显式声明；为假时 writable 只是回退的默认授权。 */
  explicit: boolean;
}

/** 来源投影的输入：模板组件与来源数据，SourceSnapshot 直接满足。 */
interface SourceProjectionInput {
  components: Component[];
  schema: Record<string, unknown>;
  uiSchema: Record<string, unknown>;
  initial: Record<string, unknown>;
  fieldMeta: FieldMeta[];
}

/** 来源投影的产物：改写后的组件与公开字段列表。 */
interface SourceProjection {
  components: Component[];
  fields: { path: string; label: string; group?: string }[];
}

/**
 * 把字段路径模板落实到具体地址；数组分支与表单字段枚举共用同一套判定。
 *
 * - 数组处遇到规范下标只选该行，越界即错；遇到其他段按真实行顺序遍历剩余路径。
 * - 实际空数组给出精确集合地址，不拼不存在的单元格。
 * - 对象缺键时末段保留为合法缺值；中间段缺值先保留完整地址，再由表单声明核对
 *   是否落在缺值的集合上（见 buildSourceProjection），不造行。
 */
function concretizeFieldPath(data: unknown, path: string): Result<ConcretedPath[]> {
  const result: ConcretedPath[] = [];
  // value 是当前容器，address 是它的具体地址。
  const walk = (value: unknown, address: string, pending: string[]): IUIError | null => {
    const head = pending[0];
    if (head === undefined) {
      result.push({ path: address, collection: false, rest: [] });
      return null;
    }
    const rest = pending.slice(1);
    if (Array.isArray(value)) {
      const index = Number(head);
      if (isArrayIndex(head)) {
        if (index >= value.length) {
          return { code: 'INVALID_FIELD', message: `字段路径指向不存在的行：${address}/${head}` };
        }
        return walk(value[index], `${address}/${head}`, rest);
      }
      if (value.length === 0) {
        result.push({ path: address, collection: true, rest: pending });
        return null;
      }
      for (let row = 0; row < value.length; row += 1) {
        const error = walk(value[row], `${address}/${row}`, pending);
        if (error) {
          return error;
        }
      }
      return null;
    }
    const childPath = `${address}/${head}`;
    if (isPlainObject(value) && hasOwn(value, head)) {
      return walk(value[head], childPath, rest);
    }
    result.push(
      rest.length === 0
        ? { path: childPath, collection: false, rest: [] }
        : { path: `${childPath}/${rest.join('/')}`, collection: false, rest: [] },
    );
    return null;
  };
  const error = walk(data, '', path.slice(1).split('/'));
  return error ? { ok: false, error } : { ok: true, value: result };
}

/** 按路径覆盖表单已有的字段元数据，没有才追加，不产生重复。 */
function upsertFieldMeta(form: Component, path: string, display: FieldMeta): void {
  const existing = Array.isArray(form.fieldMeta) ? form.fieldMeta : [];
  const position = existing.findIndex((entry) => entry.path === path);
  form.fieldMeta =
    position >= 0
      ? existing.map((entry, index) => (index === position ? display : entry))
      : [...existing, display];
}

/** 展示元数据：同地址有多个来源候选时取精确条目，其他按首个来源声明。 */
function displayOf(candidates: SourceTarget[], path: string): FieldMeta | undefined {
  const chosen = candidates.find((target) => target.path === target.meta.path) ?? candidates[0];
  if (chosen === undefined) {
    return undefined;
  }
  // 来源逐条声明的条目只带来源声明的展示字段，不继承读侧的 materialized 标记。
  const display: FieldMeta = { path, label: chosen.meta.label, writable: chosen.meta.writable };
  if (chosen.meta.group !== undefined) {
    display.group = chosen.meta.group;
  }
  if (chosen.meta.origin !== undefined) {
    display.origin = chosen.meta.origin;
  }
  return display;
}

/**
 * 来源投影的私有构建步骤：继承、具体化、表单归属与权限合并只在这里做一次。
 *
 * 签发用它拒绝冲突，展开用它同时产出公开字段与组件；手工拼装的矛盾来源没有合法投影。
 * 同一具体路径的显式写权限全相同才采用，不同即 INVALID_FIELD 并指向该地址。
 * 没有数据时看不到的记录（实际行、实际空集合、缺值集合）把最终权限物化进表单元数据，
 * 不带数据的权限清单才列得出它；物化只落在既有记录路径上，不增加字段计数。
 */
function buildSourceProjection(input: SourceProjectionInput): Result<SourceProjection> {
  const components = input.components.map((component) => ({ ...component }));
  const owners: FormOwner[] = [];
  for (const component of components) {
    if (component.type !== 'Form') {
      continue;
    }
    const inherited = component.schema === undefined;
    if (inherited) {
      component.schema = input.schema;
    }
    if (component.uiSchema === undefined) {
      component.uiSchema = input.uiSchema;
    }
    const records = collectFormFields(component, input.initial, Number.MAX_SAFE_INTEGER);
    owners.push({
      component,
      inherited,
      bind: typeof component.bind === 'string' ? component.bind : '',
      records: new Map(records.map((record) => [record.path, record])),
      bare: new Set(
        collectFormFields(component, undefined, Number.MAX_SAFE_INTEGER).map((record) => record.path),
      ),
    });
  }

  // 具体化来源元数据；越界的显式行指针在签发时拒绝。
  const targets: SourceTarget[] = [];
  for (let index = 0; index < input.fieldMeta.length; index += 1) {
    const meta = input.fieldMeta[index];
    if (meta === undefined) {
      continue;
    }
    const concreted = concretizeFieldPath(input.initial, meta.path);
    if (!concreted.ok) {
      return {
        ok: false,
        error: { code: 'INVALID_FIELD', message: concreted.error.message, path: `/fieldMeta/${index}/path` },
      };
    }
    for (const entry of concreted.value) {
      targets.push({ ...entry, meta, receivers: [] });
    }
  }

  // 所有权索引：按投影前每张表单的实际声明路由；bind 前缀只约束继承表单的兜底归属。
  const plans = new Map<string, PathPlan>();
  const planAt = (path: string): PathPlan => {
    let plan = plans.get(path);
    if (plan === undefined) {
      // 权限两字段只是占位：权限合并循环会在投影前对每个地址重新裁决并覆盖。
      plan = { forms: [], source: [], fallback: undefined, writable: 'user', explicit: false };
      plans.set(path, plan);
    }
    return plan;
  };
  const inputsAt = (path: string): Component[] =>
    components.filter((component) => SIMPLE_INPUT_TYPES.includes(component.type) && component.bind === path);
  for (const component of components) {
    if (typeof component.bind === 'string' && SIMPLE_INPUT_TYPES.includes(component.type)) {
      planAt(component.bind);
    }
  }
  for (const owner of owners) {
    for (const path of owner.records.keys()) {
      planAt(path).forms.push(owner);
    }
  }
  for (const target of targets) {
    const current = plans.get(target.path);
    const unowned = (current === undefined || current.forms.length === 0) && inputsAt(target.path).length === 0;
    if (!target.collection && unowned) {
      // 中间段缺值的地址没有所有者时，核对它是否落在某张表单声明的缺值集合上：
      // 集合行 Schema 确实声明了剩余字段才改记为集合地址，不造行。
      const anchors = new Set<string>();
      let rest: string[] = [];
      for (const owner of owners) {
        for (const [recordPath, record] of owner.records) {
          if (record.kind === 'field' || !target.path.startsWith(`${recordPath}/`)) {
            continue;
          }
          const remaining = target.path.slice(recordPath.length + 1).split('/');
          if (isPlainObject(schemaNodeAt(record.itemsSchema, remaining))) {
            anchors.add(recordPath);
            rest = remaining;
          }
        }
      }
      const anchor = anchors.values().next().value;
      if (anchors.size === 1 && anchor !== undefined) {
        target.path = anchor;
        target.collection = true;
        target.rest = rest;
      }
    }
    const plan = planAt(target.path);
    plan.source.push(target);
    for (const owner of plan.forms) {
      const record = owner.records.get(target.path);
      // 集合地址只投给确实声明了底层字段的表单：空集合下的不同栏目不串投。
      const declared =
        record !== undefined &&
        (!target.collection ||
          record.kind === 'field' ||
          isPlainObject(schemaNodeAt(record.itemsSchema, target.rest)));
      if (declared) {
        target.receivers.push(owner);
      }
    }
    if (plan.forms.length === 0 && inputsAt(target.path).length === 0 && plan.fallback === undefined) {
      // 来源独有字段：只允许归给继承了来源 Schema、处在相应绑定子树中的唯一最深表单。
      const depth = (bind: string): number => (bind === '' ? 0 : bind.split('/').length - 1);
      const candidates = owners.filter(
        (owner) =>
          owner.inherited &&
          (owner.bind === '' || target.path === owner.bind || target.path.startsWith(`${owner.bind}/`)),
      );
      const deepest = Math.max(0, ...candidates.map((owner) => depth(owner.bind)));
      const deepestOwners = candidates.filter((owner) => depth(owner.bind) === deepest);
      plan.fallback = deepestOwners.length === 1 ? deepestOwners[0] : undefined;
    }
  }

  // 权限合并：简单输入、实际声明该字段的表单与来源元数据的显式权限都参与，裁决与声明索引共用。
  for (const [path, plan] of plans) {
    const explicit: Writable[] = [];
    for (const component of inputsAt(path)) {
      if (component.writable !== undefined) {
        explicit.push(component.writable);
      }
    }
    for (const owner of plan.forms) {
      const writable = formRecordWritable(owner.component, owner.records.get(path));
      if (writable !== undefined) {
        explicit.push(writable);
      }
    }
    for (const target of plan.source) {
      explicit.push(target.meta.writable);
    }
    const settled = settleWritable(explicit);
    if (settled.conflict) {
      return {
        ok: false,
        error: { code: 'INVALID_FIELD', message: `同一路径的写权限声明冲突：${path}`, path },
      };
    }
    plan.writable = settled.writable;
    plan.explicit = explicit.length > 0;
  }

  // 公开字段按来源声明顺序逐条输出，每条按行顺序展开。
  const fields: SourceProjection['fields'] = targets.map((target) => {
    const entry: { path: string; label: string; group?: string } = { path: target.path, label: target.meta.label };
    if (target.meta.group !== undefined) {
      entry.group = target.meta.group;
    }
    return entry;
  });
  for (const [path, plan] of plans) {
    for (const component of inputsAt(path)) {
      if (plan.explicit) {
        component.writable = plan.writable;
      }
    }
    // 每张表单只在自己的接收记录里选展示元数据，不拿别的栏目的来源文字。
    for (const owner of plan.forms) {
      const display = displayOf(
        plan.source.filter((target) => target.receivers.includes(owner)),
        path,
      );
      if (display !== undefined) {
        upsertFieldMeta(owner.component, path, display);
        continue;
      }
      const record = owner.records.get(path);
      // 没有数据时看不到的记录一律物化最终权限；其余地址沿用没有来源记录、
      // 且显式权限与表单自己的不同才覆盖，默认授权不物化。
      const materialize =
        !owner.bare.has(path) ||
        (plan.source.length === 0 &&
          plan.explicit &&
          formRecordWritable(owner.component, record) !== plan.writable);
      // 模板自带元数据的地址是模板自己的声明：它的权限已参与合并，原样保留、不打物化标记。
      if (materialize && record?.meta === undefined) {
        upsertFieldMeta(owner.component, path, {
          path,
          label: path,
          writable: plan.writable,
          materialized: true,
        });
      }
    }
    // 来源独有字段没有所有者：兜底表单在全部来源记录里取精确条目，否则首条。
    if (plan.fallback !== undefined) {
      const display = displayOf(plan.source, path);
      if (display !== undefined) {
        upsertFieldMeta(plan.fallback.component, path, display);
      }
    }
  }
  return { ok: true, value: { components, fields } };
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
  // 结构验证之后、写入登记之前：同一具体路径的写权限冲突与越界行指针都在这里拒绝。
  const projection = buildSourceProjection({
    components: template.value.components,
    schema: input.schema,
    uiSchema: input.uiSchema,
    initial: input.initial,
    fieldMeta: input.fieldMeta,
  });
  if (!projection.ok) {
    return { ok: false, error: projection.error };
  }
  // 初值按投影后的声明核对取值格式：继承来源 Schema 的表单要到投影之后才看得到格式声明。
  // 展开与还原后的候选快照仍由宿主交给 validateSnapshot，走同一个判定器。
  const formatError = validateFormFormats(projection.value.components, input.initial);
  if (formatError) {
    return { ok: false, error: formatError };
  }
  const registeredActions = new Map(template.value.actions.map((action) => [action.id, action]));
  const seenActionIds = new Set<string>();
  // 已通过登记核对的来源请求及其登记上界，供有效动作按 ID 比对。
  const declaredActions = new Map<string, { request: ActionRequest; registered: ActionDescriptor }>();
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
    declaredActions.set(action.id, { request: action, registered });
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
  for (const [index, descriptor] of input.actionDescriptors.entries()) {
    const bound = declaredActions.get(descriptor.id);
    if (!bound) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `有效动作没有对应的来源请求：${descriptor.id}`,
          path: '/actionDescriptors',
        },
      };
    }
    if (bound.request.kind !== descriptor.kind) {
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
      const declared = bound.request[key];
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
    // 登记动作是上界：签发只能追加确认或禁用，不得取消确认、放宽可执行或改写终结语义。
    // 标志只取签发值，不从来源请求补；真实授权仍由宿主执行。
    if (bound.registered.prepare === 'required' && descriptor.prepare === 'none') {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `有效动作不得取消登记的确认要求：${descriptor.id}`,
          path: `/actionDescriptors/${index}/prepare`,
        },
      };
    }
    if (!bound.registered.executable && descriptor.executable) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `有效动作不得把登记的禁用动作改为可执行：${descriptor.id}`,
          path: `/actionDescriptors/${index}/executable`,
        },
      };
    }
    if (bound.registered.terminal !== descriptor.terminal) {
      return {
        ok: false,
        error: {
          code: 'INVALID_FIELD',
          message: `有效动作的终结标记必须与登记一致：${descriptor.id}`,
          path: `/actionDescriptors/${index}/terminal`,
        },
      };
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
 * 展开是一元纯函数：来源已通过签发，同一条投影结果同时产出公开字段与组件。
 */
export function expand(source: SourceSnapshot): ExpandedSource {
  const projection = buildSourceProjection(source);
  if (!projection.ok) {
    // 手工拼装的矛盾来源没有合法投影；正式输入在签发阶段已经以 INVALID_FIELD 拒绝。
    throw new Error(`来源快照无法投影：${projection.error.message}`);
  }
  const components = projection.value.components;
  const view: InlineView = {
    modes: ['inline', 'fullscreen'],
    root: inferRoot(components) ?? components[0]?.id ?? 'template',
    components,
    actions: source.actions.map((action) => projectActionRequest(action)),
  };
  return {
    view,
    data: source.initial,
    fields: projection.value.fields,
    actions: orderActions(source.actions, source.actionDescriptors),
    fingerprint: source.templateFingerprint,
  };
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
