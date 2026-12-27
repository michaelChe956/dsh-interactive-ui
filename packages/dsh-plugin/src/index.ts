/**
 * @cadence-aria/dsh-iu-plugin 公共出口与 DSH 插件入口（Node 半侧）。
 *
 * 入口按顺序做三件事：打开私有 profile 的 SQLite 存储，登记 ui_present / ui_update / ui_close，
 * 挂上同源 HTTP 宿主（卡片读写、动作受理与同源事件流）。存储打不开时三个工具都不登记：
 * 模型看不到工具，就不会产生无法落盘的卡片。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent';
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot';
import type { SkillRegistration, SkillRegistry } from '@deepseek-ai/dsh-skill';
import type { DeliveryTarget } from './host/service.js';
import { hostAdmission, mountWeb, type WebHost } from './host/web.js';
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

/** 随包发行的通用 UI Skill：以入口文件为基准定位，装进 profile 后仍读到包内同一份文件。 */
const UI_SKILL_URL = new URL('../skills/dsh-interactive-ui/SKILL.md', import.meta.url);

/** 宿主没有 Skill 服务时的能力缺失说明：插件与三个 UI 工具照常工作。 */
const NO_SKILL_SERVICE = '[interactive-ui] 宿主没有 Skill 服务，通用 UI Skill 未登记；三个 UI 工具不受影响';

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

/**
 * 解析 SKILL.md：frontmatter 给出 name 与 description，其余正文是给模型看的指令。
 * 与宿主文件系统 provider 一致：正文是去掉 frontmatter 之后的 trim 结果。
 */
function parseSkillDocument(raw: string): { name: string; description: string; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (match === null) throw new Error('SKILL.md 缺少 frontmatter');
  const frontmatter = match[1] ?? '';
  const name = frontmatterField(frontmatter, 'name');
  const description = frontmatterField(frontmatter, 'description');
  if (name === undefined || description === undefined) {
    throw new Error('SKILL.md 的 frontmatter 缺少 name 或 description');
  }
  const content = raw.slice(match[0].length).trim();
  if (content.length === 0) throw new Error('SKILL.md 正文为空');
  return { name, description, content };
}

/** 取 frontmatter 里的一个字段；续行（YAML 折叠写法）拼回同一字段。 */
function frontmatterField(frontmatter: string, key: string): string | undefined {
  const lines = frontmatter.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const matched = new RegExp(`^${key}:[ \t]*(.*)$`).exec(lines[index] ?? '');
    if (matched === null) continue;
    const parts = [(matched[1] ?? '').trim()];
    while (index + 1 < lines.length && /^[ \t]+\S/.test(lines[index + 1] ?? '')) {
      index += 1;
      parts.push((lines[index] ?? '').trim());
    }
    const value = parts.filter((part) => part.length > 0).join(' ').trim();
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

/**
 * 把随包发行的通用 UI Skill 登记进宿主的 Skill 服务。
 * 宿主没有这个可选服务、或登记失败时都只影响这一项能力：插件与三个 UI 工具照常工作。
 */
async function mountUiSkill(ctx: Context): Promise<(() => void) | undefined> {
  try {
    const skills = ctx.get('skills') as SkillRegistry | undefined;
    if (skills === undefined) {
      console.warn(NO_SKILL_SERVICE);
      return undefined;
    }
    const file = fileURLToPath(UI_SKILL_URL);
    const { name, description, content } = parseSkillDocument(await readFile(file, 'utf8'));
    const registration: SkillRegistration = { name, description, content, source: 'runtime', path: file };
    return skills.register(registration);
  } catch (cause) {
    console.error('[interactive-ui] 通用 UI Skill 登记失败，三个 UI 工具不受影响', cause);
    return undefined;
  }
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
      // 真实 owner 判定与会话可见性判定：都由宿主服务给出，服务缺席时受控拒绝。
      ...hostAdmission(ctx),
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
    let unregisterSkill: (() => void) | undefined;
    // 拆卸句柄在挂载可选能力之前就备好：插件在挂载途中被释放时，工具与存储照样收干净
    teardown = async () => {
      stopMaintenance();
      unregisterSkill?.();
      unregister();
      unmount();
      await store.close();
    };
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
    // 通用 UI Skill 是可选能力：独立挂载，不阻塞工具登记与启动恢复；服务缺席时只记一条能力缺失
    void mountUiSkill(ctx).then((disposer) => {
      if (disposed) {
        // 插件在挂载途中被释放：撤销刚登记的 Skill
        disposer?.();
        return;
      }
      unregisterSkill = disposer;
    });
  }
}
