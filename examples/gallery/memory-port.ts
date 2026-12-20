/**
 * 图鉴用的内存宿主端口：不碰网络与磁盘。
 *
 * 保存就是把差量应用到内存里的快照并抬高版本，再像真实宿主一样推一条事件；派发直接给回执。
 * 登记卡片时用协议校验器过一遍快照，图鉴里的每一张卡因此都是合法快照（字段元数据也会被归一化）。
 */
import { COMPONENT_TYPES, validateSnapshot, type Capabilities, type Change, type Confirmation, type DispatchIntent, type FileRef, type HostEvent, type HostPort, type Mutation, type Receipt, type SurfaceSnapshot } from '@iui/protocol';
import { SurfaceController } from '../../packages/core/src/index.js';

/** 图鉴宿主的能力声明：支持目录里的全部组件与两种视图。 */
export const GALLERY_CAPABILITIES: Capabilities = {
  protocolMajors: ['1'],
  catalogVersions: ['base/1'],
  components: [...COMPONENT_TYPES],
  layouts: ['inline', 'fullscreen'],
  actions: ['gallery-agent', 'gallery-tool'],
};

export const GALLERY_RULE = 'gallery-r1';

interface Card {
  snapshot: SurfaceSnapshot;
  initial: Record<string, unknown>;
}

const clone = <T>(value: T): T => structuredClone(value);

/** 在副本上写受限指针；缺失的中间对象按对象补齐。 */
function write(data: Record<string, unknown>, pointer: string, value: unknown): Record<string, unknown> {
  const root = clone(data);
  const segments = pointer.slice(1).split('/');
  let node: Record<string, unknown> = root;
  for (const [index, segment] of segments.entries()) {
    if (index === segments.length - 1) {
      node[segment] = clone(value);
      break;
    }
    const next = node[segment];
    if (typeof next !== 'object' || next === null) {
      node[segment] = {};
    }
    node = node[segment] as Record<string, unknown>;
  }
  return root;
}

const read = (data: Record<string, unknown>, pointer: string): unknown =>
  pointer
    .slice(1)
    .split('/')
    .reduce<unknown>((node, segment) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[segment] : undefined), data);

export class MemoryPort implements HostPort {
  private readonly cards = new Map<string, Card>();
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private operations = 0;
  /** 宿主收到的保存请求，按先后顺序。 */
  readonly saves: Mutation[] = [];
  /** 宿主打开过的文件引用。 */
  readonly opened: FileRef[] = [];

  /** 登记一张卡并创建它的控制器；快照不合协议时直接抛错，图鉴不留非法示例。 */
  open(raw: SurfaceSnapshot, options: { debounceMs?: number | undefined } = {}): SurfaceController {
    const result = validateSnapshot(raw, GALLERY_CAPABILITIES);
    if (!result.ok) {
      throw new Error(`图鉴卡片 ${raw.surfaceId} 不是合法快照：${result.error.message}（${result.error.path ?? '/'}）`);
    }
    const snapshot = result.value;
    this.cards.set(snapshot.surfaceId, { snapshot, initial: clone(snapshot.data) });
    return new SurfaceController(this, snapshot, {
      initialData: snapshot.data,
      capabilities: GALLERY_CAPABILITIES,
      currentRuleVersion: GALLERY_RULE,
      debounceMs: options.debounceMs ?? 300,
    });
  }

  /** 宿主侧更新：改数据、抬高版本并推事件，控制器会像遇到远端更新一样回源。 */
  push(id: string, change: (data: Record<string, unknown>) => void): void {
    const card = this.cards.get(id);
    if (card === undefined) {
      return;
    }
    const data = clone(card.snapshot.data);
    change(data);
    card.snapshot = { ...card.snapshot, data, revision: card.snapshot.revision + 1 };
    this.emit({ type: 'ui_updated', surfaceId: id, revision: card.snapshot.revision });
  }

  async load(id: string): Promise<SurfaceSnapshot> {
    const card = this.cards.get(id);
    if (card === undefined) {
      throw new Error(`找不到卡片 ${id}`);
    }
    return clone(card.snapshot);
  }

  async save(id: string, mutation: Mutation): Promise<SurfaceSnapshot> {
    const card = this.cards.get(id);
    if (card === undefined) {
      throw new Error(`找不到卡片 ${id}`);
    }
    this.saves.push(clone(mutation));
    let data = clone(card.snapshot.data);
    for (const change of mutation.changes as Change[]) {
      if (change.op === 'set') {
        data = write(data, change.path, change.value);
      } else if (change.op === 'reset') {
        data = write(data, change.path, read(card.initial, change.path));
      } else {
        data = clone(card.initial);
      }
    }
    // 宿主在每次保存后重跑预检：带预检的卡把预检版本对到新版本，干净状态下预检重新新鲜。
    const revision = card.snapshot.revision + 1;
    const validation = card.snapshot.validation;
    card.snapshot = {
      ...card.snapshot,
      data,
      revision,
      ...(validation === undefined ? {} : { validation: { ...validation, dataRevision: revision } }),
    };
    this.emit({ type: 'ui_updated', surfaceId: id, revision });
    return clone(card.snapshot);
  }

  async dispatch(id: string, intent: DispatchIntent): Promise<Confirmation | Receipt> {
    const card = this.cards.get(id);
    if (card === undefined) {
      throw new Error(`找不到卡片 ${id}`);
    }
    this.operations += 1;
    if (intent.phase === 'prepare') {
      return {
        actionId: intent.actionId,
        revision: card.snapshot.revision,
        summary: '将发送已脱敏的摘要字段',
        issues: [],
        warnings: intent.actionId === 'gallery-tool' ? [{ severity: 'warning', path: '/name', message: '请核对工具参数' }] : [],
        confirmationRef: 'gallery-confirmation',
        confirmationExpiresAt: null,
      };
    }
    return {
      operationId: intent.operationId ?? `gallery-op-${this.operations}`,
      actionId: intent.actionId,
      status: 'succeeded',
      statusVersion: 1,
      revision: card.snapshot.revision,
      receipt: { phase: intent.phase },
    };
  }

  async getOperation(id: string, operationId: string): Promise<Receipt> {
    const card = this.cards.get(id);
    return {
      operationId,
      actionId: 'go',
      status: 'succeeded',
      statusVersion: 1,
      revision: card?.snapshot.revision ?? 0,
    };
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async pickFile(): Promise<FileRef[]> {
    return [
      { id: 'file-1', name: '发票.pdf', mimeType: 'application/pdf', size: 204800 },
      { id: 'file-2', name: '行程单.png', mimeType: 'image/png', size: 91234 },
    ];
  }

  async openFile(ref: FileRef): Promise<void> {
    this.opened.push(ref);
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
