/**
 * 锁版 DSH（@deepseek-ai/* 0.2.2-rc.3）里本插件实际用到的最小类型声明。
 *
 * 这些包在运行时由宿主提供：插件把用到的包声明为 peerDependencies，DSH 的 runtime resolution
 * 会把它们路由到宿主安装里的同一份模块（见 package.json）。仓库不安装这些包，所以这里按
 * 锁版的 .d.ts 手工摘录；只声明用到的成员，签名以锁版为准，改用新接口时先对照安装目录的 lib/types。
 *
 * 本文件必须是全局脚本（没有顶层 import/export）：对仓库里不存在的包做 declare module，
 * 只有在非模块文件里才是“声明新模块”，在模块文件里会被当成“增强已有模块”而找不到目标。
 */

/** 经认证的入站 HTTP 请求（node:http 的 IncomingMessage 中本插件用到的部分）：请求体尚未被宿主读取。 */
interface DshConnectionRequest {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Record<string, string | string[] | undefined>;
  [Symbol.asyncIterator](): AsyncIterableIterator<Buffer | string>;
  on(event: 'close', listener: () => void): unknown;
}

/** 由监听器写到完成的响应（node:http 的 ServerResponse 中本插件用到的部分）。 */
interface DshConnectionResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  write(chunk: string | Uint8Array): boolean;
  end(chunk?: string | Uint8Array): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'drain', listener: () => void): unknown;
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
}

declare module '@deepseek-ai/dsh-tools' {
  export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
  export type JsonSchemaNode = Record<string, unknown>;
  export interface ValueSchemaAnnotations {
    description?: string;
    title?: string;
  }
  export interface StringValueSchemaSpec extends ValueSchemaAnnotations {
    type: 'string';
    enum?: readonly string[];
  }
  export interface IntegerValueSchemaSpec extends ValueSchemaAnnotations {
    type: 'integer';
  }
  export interface BooleanValueSchemaSpec extends ValueSchemaAnnotations {
    type: 'boolean';
  }
  export interface ObjectValueSchemaSpec extends ValueSchemaAnnotations {
    type: 'object';
    properties?: ParameterSchemaSpec;
    additionalProperties: boolean;
  }
  export interface JsonValueSchemaSpec extends ValueSchemaAnnotations {
    type: 'json';
  }
  export type ValueSchemaSpec =
    | StringValueSchemaSpec
    | IntegerValueSchemaSpec
    | BooleanValueSchemaSpec
    | ObjectValueSchemaSpec
    | JsonValueSchemaSpec;
  export type ParameterPropertySpec = ValueSchemaSpec & { required?: true };
  export type ParameterSchemaSpec = { [key: string]: ParameterPropertySpec };
  export interface ContentBlock {
    type: string;
    text?: string;
    [key: string]: unknown;
  }
  /** 一次工具调用的执行身份；调用号、Agent 与嵌套关系都取自宿主，不取自模型参数。 */
  export interface ToolRunContext {
    readonly callId: string;
    readonly rootCallId: string;
    readonly name: string;
    readonly arguments: unknown;
    readonly agent?: import('@deepseek-ai/dsh-agent').Agent;
    readonly parent?: unknown;
    readonly signal: AbortSignal;
  }
  export interface ToolResult {
    content: ContentBlock[];
    isError: boolean;
    meta?: JsonValue;
  }
  export interface ToolOutputDefinition {
    readonly schema: JsonSchemaNode;
    render(args: unknown, value: JsonValue): ContentBlock[];
    presentationMeta?(args: unknown, value: JsonValue): JsonValue;
  }
  export interface ToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly output: ToolOutputDefinition;
    execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
  }
  export interface DefineToolOptions<S extends ParameterSchemaSpec, O extends ValueSchemaSpec> {
    readonly name: string;
    readonly description: string;
    readonly parameters: S;
    readonly output: {
      readonly schema: O;
      readonly render(args: unknown, value: unknown): ContentBlock[];
      readonly presentationMeta?(args: unknown, value: unknown): JsonValue;
    };
    execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
  }
  /** 把 DSL 规约转成模型可见的 JSON Schema，并在执行前校验模型给出的参数。 */
  export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(
    options: DefineToolOptions<S, O>,
  ): ToolDefinition;
  /** 工具体缺少必要上下文（如调用它的 Agent）时抛出；不是模型能修正的参数问题。 */
  export class ToolContextUnavailableError extends Error {
    constructor(message: string, options?: ErrorOptions);
  }
}

declare module '@deepseek-ai/dsh-llm' {
  export interface ContentBlock {
    type: string;
    text?: string;
    [key: string]: unknown;
  }
  export interface UserMessage {
    readonly id: string;
    readonly role: 'user';
    readonly source: { readonly kind: 'user' };
    readonly content: readonly ContentBlock[];
  }
  /** 构造一条带稳定标识的普通用户消息。 */
  export function createUserMessage(input: {
    readonly source: { readonly kind: 'user' };
    readonly content: readonly ContentBlock[];
  }): UserMessage;
}

declare module '@deepseek-ai/dsh-session/types' {
  export type SessionId = string;
  export type SessionSeq = number;
  export interface ToolResultMessage {
    readonly toolCallId: string;
    readonly content: readonly import('@deepseek-ai/dsh-llm').ContentBlock[];
    readonly isError?: boolean;
  }
  export interface SessionEventMap {
    'tool/call': { turn: number; step: number; callId: string; name: string; arguments: string };
    'tool/result': {
      turn: number;
      step: number;
      message: ToolResultMessage;
      error?: { name: string; code: string; reason?: string };
      meta?: import('@deepseek-ai/dsh-tools').JsonValue;
    };
    'user/message': import('@deepseek-ai/dsh-llm').UserMessage;
  }
  export type SessionEventType = keyof SessionEventMap;
  export type SessionEvent<T extends SessionEventType = SessionEventType> = {
    readonly type: T;
    readonly seq: SessionSeq;
    readonly time: number;
    readonly data: SessionEventMap[T];
  };
  export interface SessionHeader {
    readonly id: SessionId;
    readonly cwd?: string;
    readonly parentSession?: SessionId;
    readonly origin?: 'subagent';
  }
  /** 宿主里一条会话的日志；本插件只读它来给待核对的创建对账。 */
  export interface Session {
    readonly id: SessionId;
    readonly header: SessionHeader;
    snapshotEvents(fromSeq?: number, toSeqExclusive?: number): readonly SessionEvent[];
  }
}

declare module '@deepseek-ai/dsh-session' {
  export type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types';
}

declare module '@deepseek-ai/dsh-agent' {
  import type { Session, SessionId } from '@deepseek-ai/dsh-session/types';
  import type { UserMessage } from '@deepseek-ai/dsh-llm';
  /** 实时 Agent：卡片所属会话必须有一个活着的 Agent 才能投递后续消息。 */
  export interface Agent {
    readonly id: SessionId;
    readonly session: Session;
    readonly inbox: {
      /** 等着各自开一轮的提示。 */
      readonly nextTurn: readonly UserMessage[];
      /** 等着下一个步骤边界的输入。 */
      readonly nextStep: readonly UserMessage[];
    };
    /** 排队一条普通的下一轮提示词并唤醒驱动器；排队成功只表示已接收。 */
    followup(message: UserMessage): void;
  }
  export interface AgentRegistry {
    get(id: SessionId): Agent | undefined;
  }
}

declare module '@deepseek-ai/dsh-skill' {
  /** 运行时登记的技能：名字是 kebab-case 字面量，description 与 content 必须是字符串。 */
  export interface SkillRegistration {
    readonly name: string;
    readonly description: string;
    readonly content: string;
    /** 登记来源；运行时登记必须是 'runtime'，否则宿主读取时判定为非法。 */
    readonly source: string;
    /** 指令文件的绝对路径；宿主把它交给模型前的资源基准。 */
    readonly path?: string;
    readonly whenToUse?: string;
    readonly invocation?: {
      readonly modelInvocable: boolean;
      readonly userInvocable: boolean;
    };
  }
  /** Skill 登记处：register() 返回撤销登记的句柄，宿主在插件卸载时自动调用。 */
  export interface SkillRegistry {
    register(skill: SkillRegistration): () => void;
  }
}

declare module '@deepseek-ai/dsh-app-boot' {
  export interface ProfileContext {
    readonly name: string;
    readonly dir: string;
    readonly patchPath: string;
    readonly installAnchor: string;
    readonly cwd: string;
    readonly home: string;
    readonly startedBundles: readonly string[];
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
  /** 会话事件窗口里的一条：本插件只消费持久事件。 */
  export type SessionEventLike =
    | SessionEvent
    | { readonly type: string; readonly seq: number; readonly time: number; readonly data?: unknown };
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client';
  import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';
  export type ConversationLocation =
    | { readonly kind: 'session' }
    | { readonly kind: 'turn'; readonly turn: unknown }
    | { readonly kind: 'step'; readonly turn: unknown; readonly step: unknown }
    | { readonly kind: 'unresolved' };
  export interface ConversationMatchResult {
    readonly id: string;
    readonly role: 'start' | 'update';
    readonly exclusive?: true;
  }
  export interface ConversationMatch {
    readonly event: SessionEventLike;
    readonly role: 'start' | 'update';
    readonly location: ConversationLocation;
  }
  export interface ConversationViewNode {
    readonly key: string;
    readonly kind: string;
    readonly id: string;
    readonly target: string;
    readonly data: unknown;
  }
  export interface ConversationNodeContext<State = unknown> {
    readonly key: string;
    readonly kind: string;
    readonly id: string;
    readonly matches: readonly ConversationMatch[];
    readonly start: ConversationMatch | undefined;
    readonly state: State | undefined;
  }
  export interface ConversationNodeDefinition<State = unknown> {
    readonly kind: string;
    readonly target?: string;
    match(event: SessionEventLike): ConversationMatchResult | null;
    start(context: ConversationNodeContext<State>, match: ConversationMatch): State;
    update(context: ConversationNodeContext<State> & { readonly state: State }, match: ConversationMatch): State;
    /** 把 Context 投影成会话视图节点；返回 null 时不出节点。 */
    buildViewNode(
      context: ConversationNodeContext<State> & { readonly state: State },
    ): ChatConversationViewNode | null;
  }
  export interface UiConversation {
    events: {
      register<State>(definition: ConversationNodeDefinition<State>): () => void;
    };
  }
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  import type {
    ConversationLocation,
    ConversationViewNode,
  } from '@deepseek-ai/dsh-client-ui-conversation/client';
  export interface ChatConversationViewNode extends ConversationViewNode {
    readonly target: 'chat';
    readonly anchorSeq: number;
    readonly location: ConversationLocation;
    readonly visibility: 'visible' | 'hidden';
    /** 不声明时并入所在步骤的过程组；`turn` 留在整轮折叠之外。 */
    readonly groupTree?: 'exchange' | 'input' | 'turn' | 'process';
  }
  /** 按 kind 合并的 Chat 节点载荷。 */
  export interface ChatNodeDataMap {}
  export type ChatNodeKind = Extract<keyof ChatNodeDataMap, string>;
  export type ChatNode<Kind extends ChatNodeKind = ChatNodeKind> = ChatConversationViewNode & {
    readonly kind: Kind;
    readonly data: ChatNodeDataMap[Kind];
  };
  export interface ChatNodeViewProps<Kind extends ChatNodeKind = ChatNodeKind> {
    readonly node: ChatNode<Kind>;
    readonly sessionId: string;
  }
  export interface UseDisclosureState {
    readonly expanded: boolean;
    readonly setExpanded: (open: boolean) => void;
    readonly toggle: () => void;
  }
  export type UseDisclosure = () => UseDisclosureState;
  export interface ToolCallHead {
    readonly kind: 'tool-call';
    readonly callId: string;
    readonly seq: number;
    readonly time: number;
    readonly name?: string;
    readonly args?: unknown;
  }
  export interface PreparingToolCall extends ToolCallHead {
    readonly phase: 'preparing';
  }
  export interface StartedToolCall extends ToolCallHead {
    readonly phase: 'start';
    readonly argsRaw: string;
  }
  export interface ToolResultNode extends ToolCallHead {
    readonly kind: 'tool-result';
    readonly name: string;
    readonly argsRaw: string;
    readonly call: { readonly name: string; readonly argsRaw: string } | null;
    readonly content: readonly { readonly type: string; readonly text?: string }[];
    readonly isError: boolean;
    readonly error?: { readonly name: string; readonly code: string; readonly reason?: string };
    readonly meta?: unknown;
  }
}

declare module '@deepseek-ai/dsh-client-ui-tool/client' {
  import type { PreparingToolCall, StartedToolCall, ToolResultNode, UseDisclosure } from '@deepseek-ai/dsh-client-ui-chat/client';
  export interface ToolCallViewProps {
    readonly useDisclosure: UseDisclosure;
    readonly callId: string;
    readonly toolName: string;
    readonly sessionId: string;
    readonly phase: 'preparing' | 'start' | 'result';
    readonly block: PreparingToolCall | StartedToolCall | ToolResultNode;
  }
  export type StartedToolCallViewProps = Exclude<ToolCallViewProps, { readonly phase: 'preparing' }>;
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  import type { ComponentType } from 'react';
  import type { ChatNodeKind, ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client';
  import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
  /** 本插件用到的两个 session 作用域 slot 的组件 props。 */
  export type PropsRuntime<
    Name extends 'conversation.chat.node' | 'tool.call.toolview',
    Kind extends ChatNodeKind = ChatNodeKind,
  > = Name extends 'conversation.chat.node' ? ChatNodeViewProps<Kind> : ToolCallViewProps;
  export interface SlotRegistry {
    register<P>(
      entry: { readonly name: string; readonly key?: string; readonly locale?: string },
      component: ComponentType<P>,
    ): () => void;
    /** 等某个插槽被声明后再登记；返回撤销函数。 */
    inject?(name: string, callback: () => (() => void) | void): () => void;
  }
}

/**
 * 锁版连接层的准入接口：只有本插件用到的成员。
 * `admit` 用请求头重新判定这次请求的凭据与活 Peer；拒绝时给出状态码。
 */
declare module '@deepseek-ai/dsh-client-connection' {
  export interface ConnectionTrustRequest {
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  }
  export interface ConnectionPeerScope {
    /** 调用者身份：授权层只读这个 kind。 */
    readonly principal: { readonly kind: string };
  }
  export type PeerAdmission =
    | { readonly peer: ConnectionPeerScope }
    | { readonly rejection: 401 | 403 };
  export interface HostConnectionHandle {
    admit(request: ConnectionTrustRequest): PeerAdmission;
  }
}

/**
 * 锁版会话持久层：本插件只读 `stat`，按会话号取回已存会话的元数据。
 * 会话不存在时返回 undefined；不读事件日志，也不恢复 Agent。
 */
declare module '@deepseek-ai/dsh-session-persistence' {
  import type { SessionHeader } from '@deepseek-ai/dsh-session/types';

  export interface SessionPersistenceSnapshot {
    readonly header: SessionHeader;
  }
  export interface SessionPersistence {
    stat(id: string, options?: { readonly signal?: AbortSignal }): Promise<SessionPersistenceSnapshot | undefined>;
  }
}

/** 浏览器包把样式当文本打进来，由入口注入文档。 */
declare module '*.css' {
  const text: string;
  export default text;
}

declare module '@deepseek-ai/cordis' {
  import type { ToolDefinition, ToolRunContext, ToolResult } from '@deepseek-ai/dsh-tools';
  import type { ProfileContext } from '@deepseek-ai/dsh-app-boot';
  import type { AgentRegistry } from '@deepseek-ai/dsh-agent';
  import type { Session } from '@deepseek-ai/dsh-session';
  import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client';
  import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection';
  import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';

  export interface Events {
    'tools/result'(exec: Readonly<ToolRunContext>, result: ToolResult): void;
    'session/created'(session: Session): void;
    'session/event'(session: Session, event: SessionEventLike): void;
    'connection/request'(
      request: DshConnectionRequest,
      response: DshConnectionResponse,
      next: () => Promise<void>,
    ): Promise<void>;
  }

  export interface ToolsService {
    register(
      definition: ToolDefinition,
      options?: { when?(context: unknown): boolean | Promise<boolean> },
    ): () => void;
  }

  export interface Context {
    tools: ToolsService;
    agents?: AgentRegistry;
    profileContext?: ProfileContext;
    /** 宿主的连接层：真实请求准入的权威来源。 */
    connection?: HostConnectionHandle;
    /** 宿主的会话持久层：会话是否仍存在的权威来源。 */
    sessionPersistence?: SessionPersistence;
    uiConversation?: import('@deepseek-ai/dsh-client-ui-conversation/client').UiConversation;
    slots?: import('@deepseek-ai/dsh-client-ui-slots').SlotRegistry;
    get(name: string): unknown;
    inject(names: readonly string[], callback: (ctx: Context) => void): () => void;
    on<K extends keyof Events>(event: K, listener: Events[K]): () => void;
    effect(callback: () => (() => void) | void, label?: string): void;
  }

  export class Service {
    constructor(ctx: Context, name: string);
  }
}

/** DSH 把每个客户端包的浏览器半侧做成一个模块：加载 bundle 只注册工厂，物化时才执行。 */
interface Window {
  readonly __ModuleLoader__?: {
    load(entry: { readonly id: string; readonly factory: (require: (specifier: string) => unknown) => unknown }): void;
  };
}
