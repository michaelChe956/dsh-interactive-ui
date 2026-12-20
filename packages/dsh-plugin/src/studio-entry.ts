/**
 * Studio 受管进程入口：没有浏览器半侧，只把三个工具接到 Studio 的通道上。
 *
 * 进程由 Studio 拉起，经固定管道握手并绑定代次；握手成功后才登记工具，模型此时才能看到它们。
 * 本模块只依赖通道客户端与工具定义，不导入任何 Web、DOM 或 SQLite 代码。
 * 标准输出可能就是通道，所以诊断一律走标准错误，并且只有 JSON 行。
 */
import type { Context } from '@deepseek-ai/cordis';
import { IUI_ERRORS, type IUIError, type IUIErrorCode } from '@iui/protocol';
import {
  IUI_CHANNEL_MEET_TIMEOUT_MS,
  IUI_CHANNEL_VERSION,
  openStudioChannel,
  type AckFrame,
  type ChannelCommand,
  type IUIBootstrap,
  type RequestFrame,
  type StudioChannel,
} from './bridge.js';
import {
  CommandRejectedError,
  registerTools,
  type CommandFailure,
  type CommandReceipt,
  type CommandSink,
  type SurfaceToolName,
} from './tools.js';

export const name = 'interactive-ui-studio';
export const inject = ['tools'];

export interface StudioEntryConfig {
  /** 握手材料：固定管道的读写句柄与初始化超时；不给时用进程的标准输入输出与默认超时。 */
  bootstrap?: Partial<IUIBootstrap>;
}

const COMMAND_OF: Readonly<Record<SurfaceToolName, ChannelCommand>> = {
  ui_present: 'present',
  ui_update: 'update',
  ui_close: 'close',
};

function isIUIError(value: unknown): value is IUIError {
  if (typeof value !== 'object' || value === null) return false;
  const { code, message } = value as { code?: unknown; message?: unknown };
  return typeof code === 'string' && typeof message === 'string';
}

/** 宿主回执里的错误码：是协议逻辑码就原样带回，否则按通道不可用处理。 */
function protocolCodeOf(code: string): IUIErrorCode {
  return Object.hasOwn(IUI_ERRORS, code) ? (code as IUIErrorCode) : 'CHANNEL_UNAVAILABLE';
}

/** 把通道或回执里的失败整理成命令拒绝原因；只带协议逻辑码与安全说明。 */
function failureOf(cause: unknown): CommandFailure {
  const error = isIUIError(cause) ? cause : null;
  return {
    code: error !== null ? protocolCodeOf(error.code) : 'CHANNEL_UNAVAILABLE',
    message: error?.message ?? 'Studio 通道失败',
  };
}

/**
 * 把 Studio 通道适配成命令接收方：每次工具调用发一帧，payload 是该次调用的完整参数；
 * 成功回执映射成命令回执，宿主拒绝与通道自身的失败都变成带协议逻辑码的拒绝。
 */
export function bridgeSink(channel: StudioChannel): CommandSink {
  return {
    async accept(command, context): Promise<CommandReceipt> {
      const frame: RequestFrame = {
        version: IUI_CHANNEL_VERSION,
        generation: channel.generation,
        // 请求号在同一通道内只用到一次：会话加调用号，同一调用重放时宿主能按它去重
        requestId: `${context.sessionId ?? '-'}:${context.callId}`,
        sessionId: context.sessionId ?? '',
        callId: context.callId,
        command: COMMAND_OF[command.tool],
        payload: command.args,
      };
      let ack: AckFrame;
      try {
        ack = await channel.send(frame);
      } catch (cause) {
        throw new CommandRejectedError(failureOf(cause));
      }
      if (ack.status === 'rejected') {
        throw new CommandRejectedError({
          code: protocolCodeOf(ack.code),
          message: 'Studio 拒绝了这次请求',
          ...(ack.code.length > 0 ? { detail: ack.code.slice(0, 64) } : {}),
        });
      }
      // 已接收但没有卡片可报：不能让模型看到成功卡
      if (ack.status !== 'ok' || ack.surfaceId.length === 0) {
        throw new CommandRejectedError({ code: 'OUTCOME_UNKNOWN', message: 'Studio 已接收但尚未给出卡片，结果待核对' });
      }
      return { surfaceId: ack.surfaceId, revision: ack.revision, anchorCallId: context.callId };
    },
  };
}

/** 握手成功后登记三个工具；上下文释放时注销工具并关闭通道。握手失败时不登记任何工具。 */
export function apply(ctx: Context, config: StudioEntryConfig = {}): void {
  const given = config.bootstrap ?? {};
  const bootstrap: IUIBootstrap = {
    read: given.read ?? process.stdin,
    write: given.write ?? process.stdout,
    initTimeoutMs: given.initTimeoutMs ?? IUI_CHANNEL_MEET_TIMEOUT_MS,
  };
  let disposed = false;
  let channel: StudioChannel | undefined;
  let unregister: (() => void) | undefined;
  ctx.effect(() => {
    void openStudioChannel(bootstrap)
      .then((opened) => {
        if (disposed) {
          opened.close();
          return;
        }
        channel = opened;
        unregister = registerTools(ctx, bridgeSink(opened));
      })
      .catch((cause: unknown) => {
        console.error(
          JSON.stringify({ plugin: 'interactive-ui', event: 'studio_handshake_failed', code: failureOf(cause).code }),
        );
      });
    return () => {
      disposed = true;
      unregister?.();
      channel?.close();
    };
  }, '接入 Studio 通道');
}
