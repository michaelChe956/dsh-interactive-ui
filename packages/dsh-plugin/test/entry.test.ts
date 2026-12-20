/**
 * 插件入口的行为级验收：打开存储、挂上同源接口、登记三个工具，释放时注销并关库。
 * 用假的 Cordis 上下文驱动真实的 apply，不启动 DSH。
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { apply, deliveryTargetOf, type PluginConfig } from '../src/index.js';

type Listener = (...args: never[]) => unknown;

interface Harness {
  readonly ctx: Record<string, unknown>;
  readonly tools: ToolDefinition[];
  readonly listenerCount: (event: string) => number;
  readonly toolsDisposed: () => number;
  dispose(): Promise<void>;
}

function harness(options: { profileDir?: string } = {}): Harness {
  const listeners = new Map<string, Set<Listener>>();
  const disposers: (() => unknown)[] = [];
  const tools: ToolDefinition[] = [];
  let disposed = 0;
  const services: Record<string, unknown> = {
    agents: undefined,
    profileContext: options.profileDir === undefined ? undefined : { name: 'test', dir: options.profileDir },
  };
  const ctx = {
    get(name: string): unknown {
      return services[name];
    },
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
