/**
 * Studio 受管进程入口：没有浏览器半侧，只把三个工具接到 Studio 的通道上。
 *
 * 进程由 Studio 拉起，通道经固定描述符继承：fd 3 是插件读端，fd 4 是插件写端。
 * 握手读到唯一一帧初始化帧、校验版本与代次之后才登记工具，模型此时才能看到它们；
 * 握手失败（错代次、缺首帧、初始化失败）时不登记任何工具并报错，不静默降级成无通道。
 * 工具调用经命令发送器发出：身份与调用号只取自执行上下文，根调用门禁在这里生效，
 * 回执超时只按原请求号查一次、不重发原命令。
 * 本模块只依赖通道客户端与工具定义，不导入任何 Web、DOM 或 SQLite 代码。
 * 标准输出可能就是通道，所以诊断一律走标准错误，并且只有 JSON 行。
 */
import type { Context } from '@deepseek-ai/cordis';
import { IUI_ERRORS, type IUIError, type IUIErrorCode } from '@iui/protocol';
import {
  IUI_CHANNEL_MEET_TIMEOUT_MS,
  createStudioCommandSender,
  openStudioChannel,
  openStudioChannelFromDescriptors,
  type ChannelCommand,
  type IUIChannelDescriptors,
  type IUIBootstrap,
  type StudioChannel,
  type StudioCommandOutcome,
  type StudioExecContext,
} from './bridge.js';
import {
  CommandRejectedError,
  registerTools,
  type CommandContext,
  type CommandFailure,
  type CommandReceipt,
  type CommandSink,
  type SurfaceToolName,
  type ToolCommand,
} from './tools.js';

export const name = 'harness-interactive-ui';
export const inject = ['tools'];

export interface StudioEntryConfig {
  /** 宿主登记的 DSH 可执行文件路径：受管入口只用继承来的描述符，这里只登记不用。 */
  dshBin?: string;
  /** 握手材料：固定管道的读写句柄与超时；不给时用受管子进程继承的 fd 3 与 fd 4。 */
  bootstrap?: IUIBootstrap;
  /** 固定描述符：不给时用 fd 3 与 fd 4。 */
  descriptors?: IUIChannelDescriptors;
  /** 等待初始化帧的上限（毫秒）；不给时用默认的 IUI_CHANNEL_MEET_TIMEOUT_MS。 */
  initTimeoutMs?: number;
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
    ...(error?.path !== undefined ? { path: error.path } : {}),
  };
}

/**
 * 把工具执行上下文还原成发送器要的执行上下文。
 *
 * 身份、会话与调用号全部来自宿主给的上下文；模型参数里的同名字段早就被工具层挡掉了。
 * 根调用门禁在工具层已经过一遍，这里再按会话是不是根会话挡一次。
 */
function execOf(command: ToolCommand, context: CommandContext): StudioExecContext {
  return {
    callId: context.callId,
    rootCallId: context.rootCallId,
    name: context.toolName,
    arguments: command.args,
    agent: {
      session: {
        id: context.sessionId ?? '',
        header: { origin: context.sessionIsSubagent ? 'subagent' : 'main' },
      },
    },
    parent: undefined,
    signal: context.signal,
  };
}

/**
 * 把 Studio 通道适配成命令接收方：每次工具调用发一帧，payload 是该次调用的完整参数；
 * 成功回执映射成命令回执，宿主拒绝与通道自身的失败都变成带协议逻辑码的拒绝。
 */
export function bridgeSink(channel: StudioChannel): CommandSink {
  const sender = createStudioCommandSender(channel);
  return {
    async accept(command, context): Promise<CommandReceipt> {
      let outcome: StudioCommandOutcome;
      try {
        outcome = await sender.send(COMMAND_OF[command.tool], execOf(command, context), command.args);
      } catch (cause) {
        throw new CommandRejectedError(failureOf(cause));
      }
      if (outcome.status === 'ok') {
        return { surfaceId: outcome.surfaceId, revision: outcome.revision, anchorCallId: context.callId };
      }
      if (outcome.status === 'pending') {
        throw new CommandRejectedError({ code: 'OUTCOME_UNKNOWN', message: 'Studio 已接收但尚未给出卡片，结果待核对' });
      }
      if (outcome.status === 'rejected') {
        // 宿主给出的拒绝说明（校验失败原因等）原样交给模型，模型才能自我修正参数
        const reason = outcome.message.length > 0 && outcome.message !== '宿主拒绝了这次请求' ? outcome.message : '';
        throw new CommandRejectedError({
          code: protocolCodeOf(outcome.code),
          message: reason.length > 0 ? `Studio 拒绝了这次请求：${reason}` : 'Studio 拒绝了这次请求',
          ...(outcome.code.length > 0 ? { detail: outcome.code.slice(0, 64) } : {}),
        });
      }
      throw new CommandRejectedError({ code: protocolCodeOf(outcome.code), message: outcome.message });
    },
  };
}

/** 打开受管通道：默认用继承来的固定描述符；给了握手材料就用握手材料。 */
function openChannel(config: StudioEntryConfig): Promise<StudioChannel> {
  if (config.bootstrap !== undefined) {
    return openStudioChannel({
      read: config.bootstrap.read,
      write: config.bootstrap.write,
      initTimeoutMs: config.bootstrap.initTimeoutMs,
      meetTimeoutMs: config.bootstrap.meetTimeoutMs,
    });
  }
  return openStudioChannelFromDescriptors({
    ...config.descriptors,
    initTimeoutMs: config.initTimeoutMs ?? config.descriptors?.initTimeoutMs ?? IUI_CHANNEL_MEET_TIMEOUT_MS,
  });
}

/** 握手成功后登记三个工具；上下文释放时注销工具并关闭通道。握手失败时不登记任何工具。 */
export function apply(ctx: Context, config: StudioEntryConfig = {}): void {
  let disposed = false;
  let channel: StudioChannel | undefined;
  let unregister: (() => void) | undefined;
  ctx.effect(() => {
    void openChannel(config)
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
          JSON.stringify({
            plugin: 'harness-interactive-ui',
            event: 'studio_handshake_failed',
            code: failureOf(cause).code,
          }),
        );
      });
    return () => {
      disposed = true;
      unregister?.();
      channel?.close();
    };
  }, '接入 Studio 通道');
}
