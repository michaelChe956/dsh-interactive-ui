/**
 * 插件入口的行为级验收：打开存储、挂上同源接口、登记三个工具，释放时注销并关库。
 * 用假的 Cordis 上下文驱动真实的 apply，不启动 DSH。
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { apply, deliveryTargetOf, type PluginConfig } from '../src/index.js';

/** Skill 文件读取的闸门：用来把「读取在途」这个时序固定下来。 */
const skillReadGate = vi.hoisted(() => {
  const state = { held: false, waiters: [] as Array<() => void> };
  return {
    hold(): void {
      state.held = true;
      state.waiters = [];
    },
    release(): void {
      state.held = false;
      for (const waiter of state.waiters.splice(0)) waiter();
    },
    async wait(): Promise<void> {
      if (!state.held) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      state.waiters.push(resolve);
      await promise;
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = (await importOriginal()) as {
    readFile: (file: string, options?: unknown) => Promise<unknown>;
  };
  return {
    ...actual,
    default: actual,
    readFile: async (file: string, options?: unknown): Promise<unknown> => {
      if (file.includes('skills/dsh-interactive-ui/SKILL.md')) await skillReadGate.wait();
      return actual.readFile(file, options);
    },
  };
});

type Listener = (...args: never[]) => unknown;

interface Harness {
  readonly ctx: Record<string, unknown>;
  readonly tools: ToolDefinition[];
  readonly listenerCount: (event: string) => number;
  readonly toolsDisposed: () => number;
  dispose(): Promise<void>;
}

/** 登记到宿主 Skill 服务的一项内容；字段与锁版 dsh-skill 的 register() 入参对齐。 */
interface FakeSkillRegistration {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly source: string;
  readonly path?: string;
}

/** 假的 Skill 服务：记住登记的内容并给出撤销句柄。 */
class FakeSkills {
  readonly registrations = new Map<string, FakeSkillRegistration>();
  /** 登记与撤销的先后顺序：'register:<name>' / 'revoke:<name>'。 */
  readonly history: string[] = [];
  register(skill: FakeSkillRegistration): () => void {
    this.registrations.set(skill.name, skill);
    this.history.push(`register:${skill.name}`);
    return () => {
      this.registrations.delete(skill.name);
      this.history.push(`revoke:${skill.name}`);
    };
  }
}

/** 包内通用 UI Skill 的文件位置：以本测试文件的同级目录定位。 */
const skillFile = fileURLToPath(new URL('../skills/dsh-interactive-ui/SKILL.md', import.meta.url));

/** 包内 SKILL.md 的正文：去掉 frontmatter 后 trim，与宿主文件系统 provider 的正文一致。 */
function expectedSkillContent(): string {
  const raw = readFileSync(skillFile, 'utf8');
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw);
  return (match === null ? raw : raw.slice(match[0].length)).trim();
}

function harness(options: { profileDir?: string; skills?: FakeSkills | null } = {}): Harness {
  const listeners = new Map<string, Set<Listener>>();
  const disposers: (() => unknown)[] = [];
  const tools: ToolDefinition[] = [];
  let disposed = 0;
  const skills = options.skills === undefined ? new FakeSkills() : options.skills;
  /**
   * 锁版形状的连接服务：admit(req) 返回准入的 owner Peer；请求带 x-peer: guest 时拒绝。
   * 主控指定的两种属性形状都给出：ctx.get('connection') 与 ctx.connection 指向同一个服务。
   */
  const connection = {
    admit: (request: { readonly headers: Record<string, string | string[] | undefined> }):
      | { readonly peer: { readonly principal: { readonly kind: string } } }
      | { readonly rejection: 401 | 403 } => {
      const who = request.headers['x-peer'];
      // 没有有效凭据：连接层直接拒绝
      if (who === 'anon') return { rejection: 401 };
      // 有凭据但不是主人：准入通过，身份不是 owner
      if (who === 'guest') return { peer: { principal: { kind: 'guest' } } };
      return { peer: { principal: { kind: 'owner' } } };
    },
  };
  /** 锁版形状的持久层：stat(id) 返回可见普通会话的元数据；不在集合里时返回 undefined。 */
  const visibleSessions = new Set<string>(['session-1']);
  const sessionPersistence = {
    stat: async (id: string): Promise<{ header: Record<string, unknown> } | undefined> =>
      visibleSessions.has(id) ? { header: { id, cwd: '/tmp/iui-work' } } : undefined,
  };
  const services: Record<string, unknown> = {
    agents: undefined,
    profileContext: options.profileDir === undefined ? undefined : { name: 'test', dir: options.profileDir },
    // skills 为 null 时宿主没有这个可选服务
    skills: skills ?? undefined,
    connection,
    sessionPersistence,
  };
  const ctx = {
    get(name: string): unknown {
      return services[name];
    },
    // 两种属性形状：ctx.connection 与 ctx.get('connection') 指向同一个服务
    connection,
    sessionPersistence,
    effect(execute: () => (() => unknown) | void): void {
      const dispose = execute();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    on(event: string, listener: Listener): () => boolean {
      const set = listeners.get(event) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
    tools: {
      register(definition: ToolDefinition): () => void {
        tools.push(definition);
        return () => {
          disposed += 1;
          // 注销后这个工具就不再在册：h.tools 始终反映当前在册的工具
          const index = tools.indexOf(definition);
          if (index >= 0) tools.splice(index, 1);
        };
      },
    },
  };
  return {
    ctx,
    tools,
    listenerCount: (event) => listeners.get(event)?.size ?? 0,
    toolsDisposed: () => disposed,
    async dispose(): Promise<void> {
      for (const dispose of disposers.splice(0)) await dispose();
    },
  };
}

/** 等到条件成立；超时按失败处理。 */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await delay(10);
  }
  throw new Error('等待条件超时');
}

/** 系统临时目录下的一个空目录，测试结束删除。 */
async function tempDir(): Promise<{ dir: string; cleanup(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'iui-entry-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe('插件入口', () => {
  beforeEach(() => {
    // 启动成功时入口会向标准输出记一行 JSON；测试里不打印
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('打开配置的存储、挂上同源接口并登记三个工具；释放后监听器全部撤掉、工具注销', async () => {
    const temp = await tempDir();
    try {
      const h = harness();
      const config: PluginConfig = { storeFile: join(temp.dir, 'store.sqlite') };
      apply(h.ctx as never, config);
      await until(() => h.tools.length === 3);
      expect(h.tools.map((tool) => tool.name).sort()).toEqual(['ui_close', 'ui_present', 'ui_update']);
      expect(existsSync(config.storeFile ?? '')).toBe(true);
      expect(h.listenerCount('connection/request')).toBe(1);
      expect(h.listenerCount('session/event')).toBe(1);
      expect(h.listenerCount('session/created')).toBe(1);

      await h.dispose();
      expect(h.toolsDisposed()).toBe(3);
      expect(h.tools).toEqual([]);
      expect(h.listenerCount('connection/request')).toBe(0);
      expect(h.listenerCount('session/event')).toBe(0);
    } finally {
      await temp.cleanup();
    }
  });

  it('没有私有 profile 也没有配置存储文件时不登记工具', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = harness();
    apply(h.ctx as never);
    await delay(30);
    expect(h.tools).toEqual([]);
    expect(h.listenerCount('connection/request')).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('私有 profile 下存储放在 profile 目录的 interactive-ui 里', async () => {
    const temp = await tempDir();
    try {
      const h = harness({ profileDir: temp.dir });
      apply(h.ctx as never, {});
      await until(() => h.tools.length === 3);
      await h.dispose();
      expect(existsSync(join(temp.dir, 'interactive-ui', 'store.sqlite'))).toBe(true);
    } finally {
      await temp.cleanup();
    }
  });

  it('Skill 服务在场时登记随包发行的通用 UI Skill，释放时撤销登记', async () => {
    const temp = await tempDir();
    try {
      const skills = new FakeSkills();
      const h = harness({ skills });
      const config: PluginConfig = { storeFile: join(temp.dir, 'store.sqlite') };
      apply(h.ctx as never, config);
      await until(() => h.tools.length === 3);
      await until(() => skills.registrations.size === 1);

      const skill = skills.registrations.get('dsh-interactive-ui');
      expect(skill?.name).toBe('dsh-interactive-ui');
      expect(skill?.source).toBe('runtime');
      expect(skill?.description.length ?? 0).toBeGreaterThan(0);
      expect(skill?.content).toBe(expectedSkillContent());
      expect(skill?.path).toBe(skillFile);

      await h.dispose();
      expect(skills.registrations.size).toBe(0);
    } finally {
      await temp.cleanup();
    }
  });

  it('宿主没有 Skill 服务时保留插件与三个 UI 工具，并记一条能力缺失', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const temp = await tempDir();
    try {
      const h = harness({ skills: null });
      const config: PluginConfig = { storeFile: join(temp.dir, 'store.sqlite') };
      apply(h.ctx as never, config);
      await until(() => h.tools.length === 3);
      // 明确卸载之前：三个 UI 工具必须仍在册（h.tools 只反映当前在册的工具）
      expect(h.tools.map((tool) => tool.name).sort()).toEqual(['ui_close', 'ui_present', 'ui_update']);
      expect(h.toolsDisposed()).toBe(0);
      const missing = warn.mock.calls.map((call) => String(call[0])).filter((text) => text.includes('Skill'));
      expect(missing).toHaveLength(1);
      expect(missing[0]).toContain('未登记');

      await h.dispose();
      expect(h.toolsDisposed()).toBe(3);
      expect(h.tools).toEqual([]);
    } finally {
      await temp.cleanup();
    }
  });

  it('Skill 读取在途时不阻塞启动：工具与就绪信号先出现，释放时撤销在途登记', async () => {
    const temp = await tempDir();
    skillReadGate.hold();
    try {
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const skills = new FakeSkills();
      const h = harness({ skills });
      const config: PluginConfig = { storeFile: join(temp.dir, 'store.sqlite') };
      apply(h.ctx as never, config);

      // Skill 还在读取：工具已登记、插件已就绪（启动恢复不再等待这次读取）
      await until(() => h.tools.length === 3);
      expect(info.mock.calls.some((call) => String(call[0]).includes('native_started'))).toBe(true);
      expect(skills.history).toEqual([]);

      // 插件在挂载途中被释放：读取完成后登记的 Skill 必须被撤销
      await h.dispose();
      skillReadGate.release();
      await until(() => skills.history.length >= 2);
      expect(skills.history).toEqual(['register:dsh-interactive-ui', 'revoke:dsh-interactive-ui']);
      expect(skills.registrations.size).toBe(0);
    } finally {
      skillReadGate.release();
      await temp.cleanup();
    }
  });
});

describe('投递目标适配', () => {
  it('活着的 Agent：收件箱与日志按消息标识查找，投递原样交给 followup', () => {
    const followup = vi.fn();
    const message = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] };
    // 形状取自锁版 dsh-agent 的 Inbox：两个只读数组 nextTurn / nextStep，没有按目标取值的索引签名
    const steered = { id: 'm3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '引导' }] };
    const agent = {
      id: 's1',
      inbox: { nextTurn: [message], nextStep: [steered] },
      session: { snapshotEvents: () => [{ type: 'user/message', seq: 1, time: 0, data: { id: 'm0' } }] },
      followup,
    };
    const target = deliveryTargetOf(agent as never);
    expect(target).not.toBeUndefined();
    expect(target?.inboxHas('m1')).toBe(true);
    expect(target?.inboxHas('m3')).toBe(true);
    expect(target?.inboxHas('m2')).toBe(false);
    expect(target?.logHasMessage('m0')).toBe(true);
    expect(target?.logHasMessage('m1')).toBe(false);
    target?.deliver(message as never);
    expect(followup).toHaveBeenCalledWith(message);
    expect(deliveryTargetOf(undefined)).toBeUndefined();
  });
});
