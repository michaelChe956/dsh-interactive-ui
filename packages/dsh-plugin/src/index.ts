/**
 * @iui/dsh-plugin 公共出口与 DSH 插件入口（Node 半侧）。
 *
 * 入口按顺序做三件事：打开私有 profile 的 SQLite 存储，登记 ui_present / ui_update / ui_close，
 * 挂上同源 HTTP 宿主（卡片读写、动作受理与同源事件流）。存储打不开时三个工具都不登记：
 * 模型看不到工具，就不会产生无法落盘的卡片。
 */
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent';
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot';
import type { DeliveryTarget } from './host/service.js';
import { mountWeb, type WebHost } from './host/web.js';
import { openHostStore } from './host/sqlite.js';
import { SURFACE_TOOLS, registerTools } from './tools.js';

export * from './bridge.js';
export * from './tools.js';
export * from './host/constants.js';
export * from './host/card-material.js';
export * from './host/error.js';
export * from './host/operations.js';
export * from './host/provider.js';
export * from './host/service.js';
export * from './host/lifecycle.js';
export * from './host/sqlite.js';
export * from './host/web.js';

export const name = 'interactive-ui';
/** 只把工具登记处声明为必需：这一版 Cordis 的 inject 没有「可选」一说，声明了就必须等到。 */
export const inject = ['tools'];

export interface PluginConfig {
  /** 存储文件的绝对路径；不给时放在私有 profile 目录下的 interactive-ui/store.sqlite。 */
  storeFile?: string;
}

/** 操作执行的巡检间隔与过期清理间隔（毫秒）。 */
const OUTBOX_INTERVAL_MS = 15_000;
const CLEANUP_INTERVAL_MS = 10 * 60_000;

/** 把一个活着的 Agent 适配成卡片所属会话的投递目标；消息按受理时冻结的原样投递，标识不变。 */
export function deliveryTargetOf(agent: Agent | undefined): DeliveryTarget | undefined {
  if (agent === undefined) return undefined;
  // 锁版 dsh-agent 的 Inbox 以 nextTurn / nextStep 两个只读数组暴露待处理消息
  const inboxHas = (messageId: string): boolean =>
    [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some((message) => message.id === messageId);
  return {
    inboxHas,
    logHasMessage: (messageId) =>
      agent.session.snapshotEvents().some(
        (event) => event.type === 'user/message' && (event.data as unknown as UserMessage).id === messageId,
      ),
    deliver: (message) => agent.followup(message as unknown as UserMessage),
  };
}

/** 周期任务：执行待办的操作与投递，清理到期的卡片。 */
export function scheduleMaintenance(host: WebHost): () => void {
  const timers = [
    setInterval(() => void host.lifecycle.runOutbox().catch(() => undefined), OUTBOX_INTERVAL_MS),
    setInterval(() => void host.lifecycle.cleanupExpired().catch(() => undefined), CLEANUP_INTERVAL_MS),
  ];
  for (const timer of timers) timer.unref();
  return () => {
    for (const timer of timers) clearInterval(timer);
  };
}

export function apply(ctx: Context, config: PluginConfig = {}): void {
  let disposed = false;
  let teardown: (() => Promise<void>) | undefined;

  ctx.effect(() => {
    void start().catch((cause: unknown) => {
      console.error('[interactive-ui] 原生宿主启动失败', cause);
    });
    return () => {
      disposed = true;
      void teardown?.();
    };
  }, '启动原生交互宿主');

  async function start(): Promise<void> {
    // profile 上下文与活 Agent 的登记处都是可选服务：经 get 读取，缺席时不提供对应能力
    const profile = ctx.get('profileContext') as ProfileContext | undefined;
    if (profile === undefined && config.storeFile === undefined) {
      console.warn('[interactive-ui] 没有私有 profile 也没有配置存储文件，交互卡片未启用');
      return;
    }
    const file = config.storeFile ?? join(profile?.dir ?? '', 'interactive-ui', 'store.sqlite');
    await mkdir(dirname(file), { recursive: true });
    const store = await openHostStore({ file });
    if (disposed) {
      await store.close();
      return;
    }
    let created: WebHost | undefined;
    const unmount = mountWeb(ctx, {
      store,
      // 每次投递时再取活 Agent 的登记处：它可能晚于本插件就绪，也可能整个 profile 都没有
      deliveryTarget: (sessionId: string) => {
        const agents = ctx.get('agents') as AgentRegistry | undefined;
        return agents === undefined ? undefined : deliveryTargetOf(agents.get(sessionId));
      },
      onReady: (host) => {
        created = host;
      },
    });
    if (created === undefined) {
      unmount();
      await store.close();
      return;
    }
    const host = created;
    const stopMaintenance = scheduleMaintenance(host);
    const unregister = registerTools(ctx, host.sink);
    // 一行 JSON 作为「已激活」的证据：只有工具数与存储路径，没有任何凭据
    console.info(
      JSON.stringify({ plugin: 'interactive-ui', event: 'native_started', tools: SURFACE_TOOLS.length, store: file }),
    );
    // 重启恢复：先核对上次进程留下的待核对操作，再执行到期的 outbox
    void host.lifecycle
      .reconcile()
      .catch(() => undefined)
      .then(() => host.lifecycle.runOutbox())
      .catch(() => undefined);
    teardown = async () => {
      stopMaintenance();
      unregister();
      unmount();
      await store.close();
    };
  }
}
