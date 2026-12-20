/**
 * 业务提供方宿主（P04.1）：受信配置登记的模板、tool 动作与执行端口。
 *
 * 接入方通过可信配置登记「提供方 → 模板及版本、动作描述、预检规则、执行端口」；
 * 模型、Skill 与浏览器给出的任何提供方名、地址或工具名都不能成为登记来源。
 * 没有登记提供方时只开放基础交互：内联卡、本地编辑与继续对话。
 *
 * 来源引用默认 15 分钟有效，绑定主体与会话，带模板与源版本；历史恢复不重跑取数工具，
 * 已创建的卡片自带展开后的视图，不依赖进程内的引用。
 */
import {
  DEFAULT_LIMITS,
  createSourceRegistry,
  expand,
  issueSourceRef,
  resolveSource,
  type ActionDescriptor,
  type ActionRequest,
  type Issue,
  type IssueSourceInput,
  type Result,
  type Scope,
  type SourceRef,
  type SourceRegistry,
  type TemplateDefinition,
  type TemplateRef,
  type View,
} from '@iui/protocol';
import {
  createProviderRegistry,
  type ActionBinding,
  type ProviderPort,
  type ProviderResult,
  type ProviderRegistry,
} from '@iui/core';

import type { OperationRecord } from './operations.js';

/** 一次预检的输入：卡片当前数据、模板指纹、来源版本与来源自带的问题。 */
export interface PrecheckInput {
  templateId: string | undefined;
  data: Record<string, unknown>;
  templateFingerprint: string;
  sourceVersion: string;
  sourceIssues: readonly Issue[];
}

/** 提供方的预检规则：只读数据，返回问题列表；不发请求、不改数据。 */
export type PrecheckRule = (input: { templateId: string; data: Record<string, unknown>; sourceVersion: string }) => Issue[];

/** 受信配置登记的一个业务提供方。 */
export interface ProviderDefinition {
  providerId: string;
  templates?: readonly TemplateDefinition[];
  /** 该提供方提供的 tool 动作；kind 必须是 tool，providerId 必须等于本提供方。 */
  bindings: readonly ActionBinding[];
  port: ProviderPort;
  /** 按模板 ID 登记的预检规则；缺省时预检只有来源自带的问题。 */
  prechecks?: Readonly<Record<string, PrecheckRule>>;
  ruleVersion?: string;
}

interface ProviderEntry {
  readonly port: ProviderPort;
  readonly prechecks: Readonly<Record<string, PrecheckRule>>;
  readonly ruleVersion: string;
}

/** 模板卡展开后的材料：视图、初始数据、有效动作、指纹与来源版本。 */
export interface ExpandedCard {
  view: View;
  data: Record<string, unknown>;
  actions: ActionDescriptor[];
  templateFingerprint: string;
  sourceVersion: string;
  issues: Issue[];
}

/** 签发来源引用时不由调用方给出的部分。 */
export type SourceIssueInput = Omit<IssueSourceInput, 'scope' | 'now'>;

const DEFAULT_RULE_VERSION = 'provider-1';

export class ProviderHost {
  private readonly entries = new Map<string, ProviderEntry>();
  /** 模板 ID 到登记它的提供方；预检时按它找规则与规则版本。 */
  private readonly templateOwners = new Map<string, ProviderEntry>();
  readonly registry: ProviderRegistry = createProviderRegistry();
  readonly templates: SourceRegistry = createSourceRegistry();

  /** 已登记的提供方数量；为零表示只开放基础交互。 */
  get size(): number {
    return this.entries.size;
  }

  /**
   * 登记一个提供方。任一模板或绑定不合法时整体不生效：先全部校验，最后才登记端口。
   * 这里抛出的错误面向接入配置，不是模型可修正的输入。
   */
  registerProvider(definition: ProviderDefinition): void {
    const { providerId } = definition;
    if (typeof providerId !== 'string' || providerId.length === 0) {
      throw new Error('提供方必须带非空的 providerId');
    }
    if (this.entries.has(providerId)) {
      throw new Error(`提供方重复登记：${providerId}`);
    }
    // 先把会冲突的模板与动作全部查一遍，任何冲突都在改动登记之前抛出
    for (const template of definition.templates ?? []) {
      if (this.templates.get(`${template.id}@${String(template.version)}`).ok) {
        throw new Error(`模板 ${template.id}@${String(template.version)} 已被登记`);
      }
    }
    for (const binding of definition.bindings) {
      if (this.registry.get(binding.actionId) !== undefined) {
        throw new Error(`动作 ${binding.actionId} 已被其他提供方登记`);
      }
    }
    const entry: ProviderEntry = {
      port: definition.port,
      prechecks: definition.prechecks ?? {},
      ruleVersion: definition.ruleVersion ?? DEFAULT_RULE_VERSION,
    };
    const owned = new Map<string, ProviderEntry>();
    for (const template of definition.templates ?? []) {
      const registered = this.templates.register(template);
      if (!registered.ok) {
        throw new Error(`模板 ${template.id}@${String(template.version)} 登记失败：${registered.error.message}`);
      }
      owned.set(template.id, entry);
    }
    for (const binding of definition.bindings) {
      if (binding.kind !== 'tool' || binding.providerId !== providerId) {
        throw new Error(`绑定 ${binding.actionId} 必须是 providerId 为 ${providerId} 的 tool 动作`);
      }
      // 登记表会校验绑定形状，并在动作 ID 重复时抛错
      this.registry.register(binding, definition.port);
    }
    for (const [templateId, provider] of owned) this.templateOwners.set(templateId, provider);
    this.entries.set(providerId, entry);
  }

  /** 已登记的 tool 绑定。 */
  bindingFor(actionId: string): ActionBinding | undefined {
    return this.registry.get(actionId);
  }

  /** 模板卡里的 tool 动作只有在登记了同 ID、同类的绑定时才可执行。 */
  isExecutableTool(request: ActionRequest): boolean {
    const binding = request.kind === 'tool' ? this.registry.get(request.id) : undefined;
    return binding !== undefined && binding.kind === 'tool';
  }

  /** 预检：来源自带的问题加上按模板登记的规则给出的问题；按当前数据与来源版本记录。 */
  precheck(input: PrecheckInput): { ruleVersion: string; issues: Issue[] } {
    const templateId = input.templateId;
    const owner = templateId === undefined ? undefined : this.templateOwners.get(templateId);
    if (owner === undefined || templateId === undefined) {
      return { ruleVersion: DEFAULT_RULE_VERSION, issues: [...input.sourceIssues] };
    }
    const rule = owner.prechecks[templateId];
    const ruleIssues = rule === undefined ? [] : rule({ templateId, data: input.data, sourceVersion: input.sourceVersion });
    return {
      ruleVersion: owner.ruleVersion,
      issues: [...input.sourceIssues, ...ruleIssues],
    };
  }

  /** 授权取数后签发来源引用：只接受范围、模板与字段数据，默认 15 分钟有效。 */
  issueSource(scope: Scope, input: SourceIssueInput, now: number): Result<{ ref: SourceRef; expiresAt: string }> {
    return issueSourceRef(this.templates, { ...input, scope, now: new Date(now) });
  }

  /**
   * 解析并展开来源引用：逐字段比对范围、检查有效期与模板版本。
   * 引用不存在、过期或范围不符都是 SOURCE_UNAVAILABLE，不自动改用其他数据源。
   */
  expandSource(scope: Scope, template: TemplateRef, ref: SourceRef, now: number): Result<ExpandedCard> {
    const resolved = resolveSource(this.templates, { scope, now: new Date(now) }, ref);
    if (!resolved.ok) return resolved;
    const snapshot = resolved.value;
    // 模板卡声明的模板必须就是这条引用签发时所用的模板与版本
    const templateResult = this.templates.get(template);
    if (
      !templateResult.ok ||
      templateResult.value.id !== snapshot.templateId ||
      templateResult.value.version !== snapshot.templateVersion
    ) {
      return {
        ok: false,
        error: { code: 'SOURCE_UNAVAILABLE', message: '来源引用与声明的模板不匹配', detail: 'template_mismatch' },
      };
    }
    const expanded = expand(snapshot);
    return {
      ok: true,
      value: {
        view: expanded.view,
        data: expanded.data,
        actions: expanded.actions.map((descriptor) => this.narrowToolDescriptor(descriptor)),
        templateFingerprint: expanded.fingerprint,
        sourceVersion: snapshot.sourceVersion,
        issues: [...snapshot.issues],
      },
    };
  }

  private narrowToolDescriptor(descriptor: ActionDescriptor): ActionDescriptor {
    if (descriptor.kind !== 'tool') return descriptor;
    return this.isExecutableTool(descriptor) ? descriptor : { ...descriptor, executable: false };
  }

  /** 按操作号执行已冻结的参数：调用在数据库事务之外，幂等键就是操作号。 */
  async executeFrozen(operation: OperationRecord): Promise<ProviderResult> {
    const binding = this.registry.get(operation.actionId);
    const entry = binding === undefined ? undefined : this.entries.get(binding.providerId);
    if (binding === undefined || entry === undefined || binding.kind !== 'tool') {
      return { status: 'failed', receipt: { code: 'ACTION_UNAVAILABLE' } };
    }
    try {
      return await entry.port.execute({
        scope: { ...operation.scope },
        surfaceId: operation.surfaceId,
        operationId: operation.operationId,
        revision: operation.baseRevision,
        params: operation.params,
        downstreamRequestId: operation.downstreamRequestId,
      });
    } catch (error) {
      // 外部调用抛错时结果未知：不能当作失败重做，交由对账判定
      const reason = error instanceof Error ? error.message : String(error);
      return { status: 'unknown', receipt: { reason } };
    }
  }

  /** 按原操作号对账：下游不支持对账时保持未知，不重发。 */
  async reconcile(operation: OperationRecord): Promise<ProviderResult> {
    const binding = this.registry.get(operation.actionId);
    const entry = binding === undefined ? undefined : this.entries.get(binding.providerId);
    const context = {
      scope: { ...operation.scope },
      surfaceId: operation.surfaceId,
      operationId: operation.operationId,
      revision: operation.baseRevision,
      params: operation.params,
      downstreamRequestId: operation.downstreamRequestId,
    };
    if (binding === undefined || entry === undefined || entry.port.reconcile === undefined) {
      return { status: 'unknown', receipt: { code: 'OUTCOME_UNKNOWN' } };
    }
    try {
      return await entry.port.reconcile(context);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { status: 'unknown', receipt: { reason } };
    }
  }
}

/** 创建一个没有登记任何提供方的宿主：此时只开放基础交互。 */
export function createProviderHost(): ProviderHost {
  return new ProviderHost();
}

/** 来源引用的有效期上限：宿主只能收紧，不能放宽。 */
export const SOURCE_REF_TTL_MS = DEFAULT_LIMITS.sourceRefTtlMs;
