/**
 * 业务提供方宿主的行为用例（P04.1）：受信登记、来源引用的签发与展开、预检规则、冻结执行与对账。
 */
import { describe, expect, it } from 'vitest';
import type { ActionBinding, ProviderPort } from '@iui/core';
import type { Issue, TemplateDefinition } from '@iui/protocol';
import { ProviderHost, createProviderHost, type ProviderDefinition } from '../src/host/provider.js';
import type { OperationRecord } from '../src/host/operations.js';

const SCOPE = { tenantId: 'dsh-private-profile', actorId: 'owner', sessionId: 'session-1' };
const NOW = Date.parse('2026-12-20T08:00:00.000Z');

const TEMPLATE: TemplateDefinition = {
  id: 'review',
  version: 3,
  components: [
    { id: 'main', type: 'Stack', children: ['note', 'commit'] },
    { id: 'note', type: 'TextInput', bind: '/note', label: '备注', writable: 'user' },
    { id: 'commit', type: 'Button', label: '提交', actionId: 'commit' },
  ],
  actions: [{ id: 'commit', kind: 'tool', read: ['/note'], prepare: 'required', executable: true, terminal: true }],
  schema: { type: 'object', properties: { note: { type: 'string' } } },
  // 协议的 UI Schema 校验把顶层每个值都当节点：空对象是合法的最小取值
  uiSchema: {},
};

const COMMIT: ActionBinding = {
  actionId: 'commit',
  kind: 'tool',
  providerId: 'erp',
  operation: 'commitOrder',
  readPaths: ['/note'],
  sideEffect: 'write',
  terminal: true,
  prepare: 'required',
  idempotent: true,
  reconcilable: true,
  bindingVersion: 'commit-b1',
};

function definition(overrides: Partial<ProviderDefinition> = {}): ProviderDefinition {
  const port: ProviderPort = {
    async execute(context) {
      return { status: 'succeeded', receipt: { key: context.downstreamRequestId } };
    },
    async reconcile() {
      return { status: 'unknown' };
    },
  };
  return { providerId: 'erp', templates: [TEMPLATE], bindings: [COMMIT], port, ...overrides };
}

function sourceInput() {
  const descriptor = TEMPLATE.actions[0];
  if (descriptor === undefined) throw new Error('模板应当声明动作');
  return {
    template: 'review@3',
    sourceVersion: 'sv-1',
    schema: TEMPLATE.schema,
    uiSchema: TEMPLATE.uiSchema,
    initial: { note: '请核对' },
    fieldMeta: [{ path: '/note', label: '备注', writable: 'user' as const }],
    issues: [] as Issue[],
    actions: [{ id: descriptor.id, kind: descriptor.kind, ...(descriptor.read === undefined ? {} : { read: [...descriptor.read] }) }],
    actionDescriptors: [descriptor],
  };
}

function issued(host: ProviderHost, scope = SCOPE, now = NOW): string {
  const result = host.issueSource(scope, sourceInput(), now);
  if (!result.ok) throw new Error(result.error.message);
  return result.value.ref;
}

describe('受信登记', () => {
  it('没有登记提供方时只开放基础交互', () => {
    const host = createProviderHost();
    expect(host.size).toBe(0);
    expect(host.bindingFor('commit')).toBeUndefined();
    expect(host.isExecutableTool({ id: 'commit', kind: 'tool' })).toBe(false);
  });

  it('登记后模板与 tool 绑定可用', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    expect(host.size).toBe(1);
    expect(host.bindingFor('commit')).toEqual(COMMIT);
    expect(host.isExecutableTool({ id: 'commit', kind: 'tool' })).toBe(true);
    expect(host.templates.get('review@3').ok).toBe(true);
  });

  it('重复提供方、非 tool 绑定或提供方不符的绑定使整次登记不生效', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    expect(() => host.registerProvider(definition())).toThrow(/重复登记/);
    expect(() =>
      host.registerProvider(
        definition({ providerId: 'crm', templates: [], bindings: [{ ...COMMIT, actionId: 'ship', providerId: 'erp' }] }),
      ),
    ).toThrow(/providerId/);
    expect(() =>
      host.registerProvider(
        definition({ providerId: 'crm', templates: [], bindings: [{ ...COMMIT, actionId: 'ship', providerId: 'crm', kind: 'agent' }] }),
      ),
    ).toThrow(/tool 动作/);
    expect(host.size).toBe(1);
  });

  it('动作 ID 重复的绑定被拒绝，且先登记的模板不因后续失败留下半个提供方', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    expect(() =>
      host.registerProvider(definition({ providerId: 'crm', templates: [], bindings: [{ ...COMMIT, providerId: 'crm' }] })),
    ).toThrow(/已被其他提供方登记/);
    // 模板重复与动作重复都在改动任何登记之前被发现
    expect(() =>
      host.registerProvider(definition({ providerId: 'crm', templates: [TEMPLATE], bindings: [] })),
    ).toThrow(/模板 review@3/);
    expect(host.size).toBe(1);
    expect(host.templates.size()).toBe(1);
  });
});

describe('来源引用', () => {
  it('签发的引用绑定主体与会话，15 分钟内有效', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    const ref = issued(host);
    expect(ref.length).toBeGreaterThan(8);
    const result = host.issueSource(SCOPE, sourceInput(), NOW);
    expect(result.ok && Date.parse(result.value.expiresAt) - NOW).toBe(15 * 60_000);
    const expanded = host.expandSource(SCOPE, 'review@3', ref, NOW + 14 * 60_000);
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.value.data).toEqual({ note: '请核对' });
      expect(expanded.value.sourceVersion).toBe('sv-1');
      expect(expanded.value.actions[0]).toMatchObject({ id: 'commit', executable: true });
    }
  });

  it('换会话、过期或不存在的引用都是 SOURCE_UNAVAILABLE，不改用其他来源', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    const ref = issued(host);
    const foreign = host.expandSource({ ...SCOPE, sessionId: 'session-2' }, 'review@3', ref, NOW);
    expect(foreign).toMatchObject({ ok: false, error: { code: 'SOURCE_UNAVAILABLE', detail: 'scope_mismatch' } });
    const expired = host.expandSource(SCOPE, 'review@3', ref, NOW + 15 * 60_000);
    expect(expired).toMatchObject({ ok: false, error: { code: 'SOURCE_UNAVAILABLE', detail: 'expired' } });
    const missing = host.expandSource(SCOPE, 'review@3', 'src_missing', NOW);
    expect(missing).toMatchObject({ ok: false, error: { code: 'SOURCE_UNAVAILABLE', detail: 'not_found' } });
  });

  it('声明的模板与引用实际的模板不一致时拒绝展开', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    host.registerProvider(
      definition({
        providerId: 'crm',
        templates: [{ ...TEMPLATE, id: 'audit', actions: [{ ...TEMPLATE.actions[0]!, id: 'sign' }], components: TEMPLATE.components.map((component) => component.id === 'commit' ? { ...component, actionId: 'sign' } : component) }],
        bindings: [{ ...COMMIT, actionId: 'sign', providerId: 'crm' }],
      }),
    );
    const ref = issued(host);
    const mismatch = host.expandSource(SCOPE, 'audit@3', ref, NOW);
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'SOURCE_UNAVAILABLE', detail: 'template_mismatch' } });
  });

  it('模型自己拼的引用签不出来：模板或字段不合法直接拒绝', () => {
    const host = new ProviderHost();
    host.registerProvider(definition());
    const unknownTemplate = host.issueSource(SCOPE, { ...sourceInput(), template: 'review@9' }, NOW);
    expect(unknownTemplate).toMatchObject({ ok: false, error: { code: 'SOURCE_UNAVAILABLE' } });
    const badField = host.issueSource(
      SCOPE,
      { ...sourceInput(), fieldMeta: [{ path: 'note', label: '备注', writable: 'user' }] },
      NOW,
    );
    expect(badField.ok).toBe(false);
  });
});

describe('预检', () => {
  it('来源自带的问题与按模板登记的规则问题一起记录，规则版本取提供方的', () => {
    const host = new ProviderHost();
    const warning: Issue = { severity: 'warning', message: '金额接近上限', path: '/note' };
    host.registerProvider(
      definition({
        ruleVersion: 'erp-rules-7',
        prechecks: { review: ({ data }) => (data.note === '请核对' ? [{ severity: 'error', message: '备注待确认', path: '/note' }] : []) },
      }),
    );
    const result = host.precheck({
      templateId: 'review',
      data: { note: '请核对' },
      templateFingerprint: 'tfp-1',
      sourceVersion: 'sv-1',
      sourceIssues: [warning],
    });
    expect(result.ruleVersion).toBe('erp-rules-7');
    expect(result.issues).toHaveLength(2);
    expect(result.issues[1]).toMatchObject({ severity: 'error', path: '/note' });
  });

  it('没有登记规则的模板只有来源问题，内联卡没有任何问题', () => {
    const host = createProviderHost();
    expect(host.precheck({ templateId: undefined, data: {}, templateFingerprint: 'f', sourceVersion: 'inline-1', sourceIssues: [] }).issues).toEqual([]);
  });
});

describe('冻结执行与对账', () => {
  function operation(overrides: Partial<OperationRecord> = {}): OperationRecord {
    return {
      scope: SCOPE,
      surfaceId: 'sf_1',
      operationId: 'op_000000000000000000000001',
      actionId: 'commit',
      kind: 'tool',
      baseRevision: 3,
      requestDigest: 'd',
      frozenInput: {},
      params: { fields: { '/note': '请核对' }, input: {}, bindingVersion: 'commit-b1', sourceVersion: 'sv-1' },
      paramsDigest: 'p',
      requiredWarningIds: [],
      acknowledgedWarningIds: [],
      delivery: null,
      prepareId: null,
      status: 'pending',
      statusVersion: 1,
      downstreamRequestId: 'op_000000000000000000000001',
      receipt: null,
      items: [],
      errorCode: null,
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides,
    };
  }

  it('按原操作号执行冻结的参数，端口拿到的幂等键就是操作号', async () => {
    const calls: unknown[] = [];
    const host = new ProviderHost();
    host.registerProvider(
      definition({
        port: {
          async execute(context) {
            calls.push(context);
            return { status: 'succeeded', receipt: { ok: true } };
          },
        },
      }),
    );
    const frozen = operation();
    const result = await host.executeFrozen(frozen);
    expect(result.status).toBe('succeeded');
    expect(calls).toEqual([
      {
        scope: SCOPE,
        surfaceId: 'sf_1',
        operationId: 'op_000000000000000000000001',
        revision: 3,
        params: frozen.params,
        downstreamRequestId: 'op_000000000000000000000001',
      },
    ]);
  });

  it('端口抛错时结果未知而不是失败；未登记的动作按失败处理', async () => {
    const host = new ProviderHost();
    host.registerProvider(definition({ port: { execute: async () => { throw new Error('网络抖动'); } } }));
    expect((await host.executeFrozen(operation())).status).toBe('unknown');
    expect(await host.executeFrozen(operation({ actionId: 'missing' }))).toMatchObject({ status: 'failed' });
  });

  it('对账按原操作号进行：下游不支持对账时保持未知', async () => {
    const seen: string[] = [];
    const host = new ProviderHost();
    host.registerProvider(
      definition({
        port: {
          execute: async () => ({ status: 'unknown' }),
          reconcile: async (context) => {
            seen.push(context.downstreamRequestId);
            return { status: 'failed', receipt: { applied: false } };
          },
        },
      }),
    );
    expect(await host.reconcile(operation())).toMatchObject({ status: 'failed' });
    expect(seen).toEqual(['op_000000000000000000000001']);
    const bare = new ProviderHost();
    bare.registerProvider(definition({ port: { execute: async () => ({ status: 'succeeded' }) } }));
    expect((await bare.reconcile(operation())).status).toBe('unknown');
  });
});
