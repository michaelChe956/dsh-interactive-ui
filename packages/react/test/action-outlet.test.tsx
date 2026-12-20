// @vitest-environment jsdom
/** 外壳动作出口行为：动作统一发起、确认、幂等重试与安全回执。 */
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionClient } from '@iui/core';
import type { ActionDescriptor, Confirmation, Receipt, SurfaceSnapshot } from '@iui/protocol';
import '../src/index.js';
import { SurfaceView } from '../src/SurfaceView.js';
import { asController, FakeSurfaceController } from './fake-controller.js';

afterEach(cleanup);

const ACTION: ActionDescriptor = {
  id: 'send',
  kind: 'agent',
  prepare: 'required',
  executable: true,
  terminal: false,
  label: '发送摘要',
};

function snapshot(action: ActionDescriptor = ACTION): SurfaceSnapshot {
  const component = { id: 'button', type: 'Button' as const, label: '发送摘要', actionId: action.id };
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'action-surface',
    revision: 1,
    status: 'open',
    title: '动作卡片',
    summary: '',
    view: {
      modes: ['inline', 'fullscreen'],
      root: component.id,
      components: [component],
      actions: [{ id: action.id, kind: action.kind }],
    },
    data: {},
    actions: [action],
  };
}

function confirmation(overrides: Partial<Confirmation> = {}): Confirmation {
  return {
    actionId: 'send',
    revision: 1,
    summary: '将发送已脱敏的摘要字段',
    issues: [],
    warnings: [],
    confirmationRef: 'confirm_0123456789abcdef01234567',
    confirmationExpiresAt: null,
    ...overrides,
  };
}

function receipt(status: Receipt['status'], operationId = 'op_0123456789abcdef01234567'): Receipt {
  return { operationId, actionId: 'send', status, statusVersion: 1, revision: 1 };
}

function fakeClient(options: {
  prepare?: Confirmation;
  execute?: Receipt;
  getOperation?: Receipt;
  canRun?: ReturnType<typeof vi.fn>;
} = {}): { client: ActionClient; prepare: ReturnType<typeof vi.fn>; execute: ReturnType<typeof vi.fn>; getOperation: ReturnType<typeof vi.fn>; newOperationId: ReturnType<typeof vi.fn> } {
  const prepare = vi.fn(async () => ({ ok: true as const, value: options.prepare ?? confirmation() }));
  const execute = vi.fn(async () => ({ ok: true as const, value: options.execute ?? receipt('succeeded') }));
  const getOperation = vi.fn(async () => ({ ok: true as const, value: options.getOperation ?? receipt('succeeded') }));
  const newOperationId = vi.fn(() => 'op_0123456789abcdef01234567');
  const client = {
    canRun: options.canRun ?? vi.fn(() => ({ available: true, descriptor: ACTION, requiresConfirmation: true })),
    prepare,
    execute,
    getOperation,
    newOperationId,
    subscribe: vi.fn(() => () => undefined),
  } as unknown as ActionClient;
  return { client, prepare, execute, getOperation, newOperationId };
}

describe('ActionOutlet', () => {
  it('未接入宿主时 agent 按钮禁用并说明原因，点击不发出动作', () => {
    const fake = new FakeSurfaceController(snapshot());
    render(<SurfaceView controller={asController(fake)} mode="inline" />);

    const button = screen.getByRole('button', { name: '发送摘要' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText('宿主未接入动作出口')).toBeTruthy();
    fireEvent.click(button);
    expect(screen.queryByText('请确认')).toBeNull();
  });

  it('agent 先 prepare 显示确认与警告，逐项勾选后只 execute 一次并渲染安全回执', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const warning = { severity: 'warning' as const, path: '/name', message: '请核对收件人' };
    const harness = fakeClient({ prepare: confirmation({ warnings: [warning] }) });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    expect((harness.client as unknown as { canRun: ReturnType<typeof vi.fn> }).canRun).toHaveBeenCalledWith('send');

    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    expect(screen.getByText('将发送已脱敏的摘要字段')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: '确认并执行' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
    expect(harness.execute.mock.calls[0]?.[2]).toMatchObject({
      operationId: 'op_0123456789abcdef01234567',
      confirmationRef: 'confirm_0123456789abcdef01234567',
    });
    expect(screen.getByText(/发送摘要：成功/)).toBeTruthy();
    expect(screen.getByText('操作号：op_0123456789abcdef01234567')).toBeTruthy();
  });

  it('确认中的 error 问题阻断执行，confirmationRef 为空仍要求明确确认', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient({ prepare: confirmation({ issues: [{ severity: 'error', path: '/name', message: '缺少收件人' }], confirmationRef: null }) });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    const confirm = screen.getByRole('button', { name: '确认并执行' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('确认过期重新 prepare，保持同一操作号，新的确认才可执行', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const first = confirmation({ confirmationExpiresAt: '2020-01-01T00:00:00.000Z' });
    const second = confirmation({ summary: '重新生成的确认', confirmationExpiresAt: null });
    const harness = fakeClient({ prepare: first });
    harness.prepare.mockResolvedValueOnce({ ok: true as const, value: first }).mockResolvedValueOnce({ ok: true as const, value: second });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '重新准备' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
    expect(harness.execute.mock.calls[0]?.[2]).toMatchObject({ operationId: 'op_0123456789abcdef01234567' });
  });

  it('pending 回执查询时复用同一操作号且不重复 execute', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient({ execute: receipt('pending'), getOperation: receipt('succeeded') });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/发送摘要：处理中/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查询状态' }));
    await waitFor(() => expect(harness.getOperation).toHaveBeenCalledTimes(1));
    expect(harness.getOperation).toHaveBeenCalledWith('op_0123456789abcdef01234567');
    expect(harness.execute).toHaveBeenCalledTimes(1);
  });
});
