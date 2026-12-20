/**
 * P08-A3 事件适配的行为用例。
 *
 * 覆盖卡片按版本去重、版本跳跃只取最新、乱序旧版本忽略、操作按操作编号与状态版本独立去重、
 * 锚点只注册一次，以及游标失效后按历史重建可见卡片锚点。
 */
import { describe, expect, it } from 'vitest';
import type { HostEvent } from '@iui/protocol';
import { createStudioEventAdapter } from '../src/events.js';

describe('P08-A3 会话 SSE 帧到 HostEvent 的适配', () => {
  it('同卡片版本的重复 ui_updated 只回调一次，版本跳跃只取最新', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => seen.push(event));

    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 2 });
    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 2 });
    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 5 });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.revision).toBe(2);
    expect(seen[1]?.revision).toBe(5);
  });

  it('卡片版本不变时 ui_operation 回执仍按 operationId 与 statusVersion 独立去重', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => seen.push(event));

    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 3 });
    adapter.onFrame('ui_operation', {
      surface_id: 'sf_1',
      operation_id: 'op_1',
      status_version: 1,
      revision: 3,
    });
    adapter.onFrame('ui_operation', {
      surface_id: 'sf_1',
      operation_id: 'op_1',
      status_version: 1,
      revision: 3,
    });
    adapter.onFrame('ui_operation', {
      surface_id: 'sf_1',
      operation_id: 'op_1',
      status_version: 2,
      revision: 3,
    });

    const operations = seen.filter((event) => event.type === 'ui_operation');
    expect(operations).toHaveLength(2);
    expect(operations[0]?.statusVersion).toBe(1);
    expect(operations[1]?.statusVersion).toBe(2);
  });

  it('终止只停该卡片的订阅：全局订阅仍收帧', () => {
    const adapter = createStudioEventAdapter();
    const cardSeen: HostEvent[] = [];
    const globalSeen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => cardSeen.push(event));
    adapter.subscribeAll((event) => globalSeen.push(event));

    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 2 });
    adapter.terminate('sf_1');
    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 3 });

    expect(cardSeen).toHaveLength(1);
    expect(globalSeen).toHaveLength(2);
  });

  it('不同卡片的同一操作编号各自投递：去重键含卡片标识', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribeAll((event) => seen.push(event));

    adapter.onFrame('ui_operation', { surface_id: 'sf_1', operation_id: 'op_1', status_version: 1 });
    adapter.onFrame('ui_operation', { surface_id: 'sf_2', operation_id: 'op_1', status_version: 1 });

    expect(seen).toHaveLength(2);
    expect(seen.map((event) => event.surfaceId)).toEqual(['sf_1', 'sf_2']);
  });

  it('乱序到达的旧版本事件被忽略', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => seen.push(event));

    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 7 });
    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 4 });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.revision).toBe(7);
    expect(adapter.revisionOf('sf_1')).toBe(7);
  });

  it('重复的 ui_created 锚点只注册一次', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribeAll((event) => seen.push(event));

    adapter.onFrame('ui_created', { surface_id: 'sf_1', revision: 1, anchor_seq: 12 });
    adapter.onFrame('ui_created', { surface_id: 'sf_1', revision: 1, anchor_seq: 12 });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe('ui_created');
    expect(seen[0]?.anchorSeq).toBe(12);
  });

  it('cursor_expired 后 replayHistory 对可见卡片各回源一次', () => {
    const resynced: string[] = [];
    const adapter = createStudioEventAdapter({ onResync: (id) => resynced.push(id) });
    const seen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => seen.push(event));
    adapter.subscribe('sf_2', (event) => seen.push(event));

    adapter.replayHistory([
      {
        kind: 'ui_surface',
        body: { text: '卡片一', surface_id: 'sf_1', revision: 3, status: 'open', title: '一' },
      },
      {
        kind: 'ui_surface',
        body: { text: '卡片二', surface_id: 'sf_2', revision: 1, status: 'open', title: '二' },
      },
    ]);

    expect(resynced).toEqual(['sf_1', 'sf_2']);
    expect(seen).toHaveLength(2);
    expect(adapter.revisionOf('sf_1')).toBe(3);
  });

  it('历史中的回执按操作编号去重后转成 ui_operation 事件', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => seen.push(event));

    adapter.replayHistory([
      {
        kind: 'ui_receipt',
        body: {
          text: '已完成',
          surface_id: 'sf_1',
          operation_id: 'op_1',
          action_id: 'analyze',
          status: 'succeeded',
        },
      },
      {
        kind: 'ui_receipt',
        body: {
          text: '已完成',
          surface_id: 'sf_1',
          operation_id: 'op_1',
          action_id: 'analyze',
          status: 'succeeded',
        },
      },
    ]);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe('ui_operation');
    expect(seen[0]?.operationId).toBe('op_1');
  });

  it('退订后不再回调', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    const unsubscribe = adapter.subscribe('sf_1', (event) => seen.push(event));

    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 1 });
    unsubscribe();
    adapter.onFrame('ui_updated', { surface_id: 'sf_1', revision: 2 });

    expect(seen).toHaveLength(1);
  });

  it('关闭通知只回调一次并把卡片标记为只读', () => {
    const adapter = createStudioEventAdapter();
    const seen: HostEvent[] = [];
    adapter.subscribe('sf_1', (event) => seen.push(event));

    adapter.onFrame('ui_closed', { surface_id: 'sf_1', revision: 4 });
    adapter.onFrame('ui_closed', { surface_id: 'sf_1', revision: 4 });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe('ui_closed');
  });
});
