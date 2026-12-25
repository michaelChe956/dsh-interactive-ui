// @vitest-environment jsdom
/** 外壳动作出口行为：动作统一发起、确认、幂等重试与安全回执。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionClient } from '@iui/core';
import type { ActionDescriptor, Confirmation, Receipt, SurfaceSnapshot } from '@iui/protocol';
import '../src/index.js';
import { SurfaceView } from '../src/SurfaceView.js';
import { asController, FakeSurfaceController } from './fake-controller.js';
import { SRC } from './sources.js';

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

const OPERATION_ID = 'op_0123456789abcdef01234567';

function receipt(status: Receipt['status'], operationId = OPERATION_ID, statusVersion = 1): Receipt {
  return { operationId, actionId: 'send', status, statusVersion, revision: 1 };
}

/** fakeClient 交出的假宿主客户端与各调用桩。 */
interface FakeClientHarness {
  client: ActionClient;
  prepare: ReturnType<typeof vi.fn>;
  execute: ReturnType<typeof vi.fn>;
  getOperation: ReturnType<typeof vi.fn>;
  newOperationId: ReturnType<typeof vi.fn>;
}

function fakeClient(options: {
  prepare?: Confirmation;
  execute?: Receipt;
  getOperation?: Receipt;
  canRun?: ReturnType<typeof vi.fn>;
  /** 出口的订阅；真实 ActionClient 透传控制器的通知。 */
  subscribe?: (listener: () => void) => () => void;
} = {}): FakeClientHarness {
  const prepare = vi.fn(async () => ({ ok: true as const, value: options.prepare ?? confirmation() }));
  const execute = vi.fn(async () => ({ ok: true as const, value: options.execute ?? receipt('succeeded') }));
  const getOperation = vi.fn(async () => ({ ok: true as const, value: options.getOperation ?? receipt('succeeded') }));
  const newOperationId = vi.fn(() => OPERATION_ID);
  const client = {
    canRun: options.canRun ?? vi.fn(() => ({ available: true, descriptor: ACTION, requiresConfirmation: true })),
    prepare,
    execute,
    getOperation,
    newOperationId,
    subscribe: options.subscribe ?? vi.fn(() => () => undefined),
  } as unknown as ActionClient;
  return { client, prepare, execute, getOperation, newOperationId };
}

/** 从点击按钮走到执行请求返回。 */
async function runToReceipt(harness: FakeClientHarness): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
  await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
  await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
}

/** 控制器收到 ui_operation 事件后自己回查，把同一操作号的回执合并进快照并通知订阅者。 */
function mergeReceipt(fake: FakeSurfaceController, next: Receipt): void {
  act(() => fake.update({ snapshot: { ...fake.snapshot, receipts: [next] } }));
}

/** 由用例决定何时兑现的执行结果：react 包的编译目标没有 Promise.withResolvers。 */
function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

  it('预检被数据阻断后按钮不永久禁用：补齐字段可再次触发并进入确认', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.prepare.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'VALIDATION_BLOCKED', message: '预检存在阻断项：缺少收件人' },
    });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    const button = screen.getByRole('button', { name: '发送摘要' }) as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(screen.getAllByText(/预检存在阻断项：缺少收件人/).length).toBeGreaterThan(0));
    expect(button.disabled).toBe(false);

    fireEvent.click(button);
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('将发送已脱敏的摘要字段')).toBeTruthy());
  });

  it('停写与待办的失败是终止类：显示宿主消息且不给重试', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.execute.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'SURFACE_READONLY', message: '交互卡片当前已停写，仅可查看' },
    });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(screen.getByText(/交互卡片当前已停写/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('重试再次遇到终止类失败时不再给重试', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.execute
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'HOST_UNAVAILABLE', message: '宿主暂时不可用' } })
      .mockResolvedValueOnce({ ok: false as const, error: { code: 'SURFACE_READONLY', message: '交互卡片当前已停写，仅可查看' } });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByText(/交互卡片当前已停写/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('预检遇到待办操作：按临时冲突归类并显示宿主消息', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.prepare.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'OPERATION_PENDING', message: '同一卡片已有待办操作' },
    });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));

    await waitFor(() => expect(screen.getAllByText(/同一卡片已有待办操作/).length).toBeGreaterThan(0));
    expect(screen.queryByText('宿主未接入动作出口')).toBeNull();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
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

  it('确认面板的倒计时按秒下降，到期后切换为重新准备', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      const fake = new FakeSurfaceController(snapshot());
      const harness = fakeClient({
        prepare: confirmation({ confirmationExpiresAt: '2030-01-01T00:01:00.000Z' }),
      });
      render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
      });
      expect(harness.prepare).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('timer').textContent).toBe('确认剩余 60 秒');

      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByRole('timer').textContent).toBe('确认剩余 50 秒');

      await act(async () => {
        vi.advanceTimersByTime(50_000);
      });
      expect(screen.getByRole('timer').textContent).toBe('确认已过期');
      expect(screen.getByRole('button', { name: '重新准备' })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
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

  it('控制器合并同一操作号的成功回执后，不点查询出口也更新到终态，终态后不再有查询入口', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient({ execute: receipt('pending'), subscribe: (listener) => fake.subscribe(listener) });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    await runToReceipt(harness);
    expect(screen.getByText(/发送摘要：处理中/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '查询状态' })).toBeTruthy();

    mergeReceipt(fake, receipt('succeeded', OPERATION_ID, 2));

    await waitFor(() => expect(screen.getByText(/发送摘要：成功/)).toBeTruthy());
    expect(harness.getOperation).not.toHaveBeenCalled();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '查询状态' })).toBeNull();
  });

  it.each([
    ['failed', '失败', false],
    ['partial', '部分生效', false],
    ['unknown', '结果待核对', true],
  ] as const)('控制器合并同一操作号的 %s 回执后出口显示「%s」', async (status, label, unsettled) => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient({ execute: receipt('pending'), subscribe: (listener) => fake.subscribe(listener) });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    await runToReceipt(harness);

    mergeReceipt(fake, receipt(status, OPERATION_ID, 2));

    await waitFor(() => expect(screen.getByText(new RegExp(`发送摘要：${label}`))).toBeTruthy());
    expect(harness.getOperation).not.toHaveBeenCalled();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    // 结果待核对不是终态：只能用同一操作号继续查询，不发第二次执行。
    expect(screen.queryByRole('button', { name: '查询状态' }) !== null).toBe(unsettled);
  });

  it('执行请求尚未返回时控制器已合并同一操作号的回执，出口按控制器回执显示', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient({ subscribe: (listener) => fake.subscribe(listener) });
    const reply = deferred<{ ok: true; value: Receipt }>();
    harness.execute.mockReturnValue(reply.promise);
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/发送摘要：正在执行/)).toBeTruthy();

    mergeReceipt(fake, receipt('succeeded'));

    await waitFor(() => expect(screen.getByText(/发送摘要：成功/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: '查询状态' })).toBeNull();
    expect(harness.getOperation).not.toHaveBeenCalled();
    await act(async () => reply.resolve({ ok: true, value: receipt('succeeded') }));
    expect(screen.getByText(/发送摘要：成功/)).toBeTruthy();
  });
});

/** 出口在宿主里要成形的界面：按钮、状态标记与逐条警告都由消费者可见的结构承担。 */
describe('动作出口的界面结构', () => {
  it('确认面板带状态标记，主次按钮用仓库按钮类，警告逐条成行且勾选框与文字同排', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const warning = { severity: 'warning' as const, path: '/name', message: '请核对收件人' };
    const harness = fakeClient({ prepare: confirmation({ warnings: [warning], confirmationExpiresAt: '2030-01-01T00:00:00.000Z' }) });
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));

    const panel = container.querySelector('.iui-action-outlet__confirm');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute('data-status')).toBe('awaiting-confirmation');

    const confirm = screen.getByRole('button', { name: '确认并执行' }) as HTMLButtonElement;
    expect(confirm.classList.contains('iui-button')).toBe(true);
    expect(confirm.classList.contains('iui-button--primary')).toBe(true);
    expect(confirm.disabled).toBe(true);
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(cancel.classList.contains('iui-button')).toBe(true);
    expect(cancel.classList.contains('iui-button--primary')).toBe(false);

    const rows = container.querySelectorAll('.iui-action-outlet__warning');
    expect(rows.length).toBe(1);
    const checkbox = screen.getByRole('checkbox');
    expect(checkbox.closest('.iui-action-outlet__warning')).toBe(rows[0]);
    expect(rows[0]?.querySelector('.iui-action-outlet__warning-text')?.textContent).toContain('请核对收件人');
    expect(screen.getByRole('timer')).toBeTruthy();
  });

  it.each([
    ['pending', '处理中', true],
    ['succeeded', '成功', false],
    ['partial', '部分生效', false],
    ['failed', '失败', false],
    ['unknown', '结果待核对', true],
  ] as const)('回执 %s 显示状态徽标、操作号与宿主摘要，查询入口只在未定时出现', async (status, label, hasQuery) => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient({ execute: receipt(status) });
    const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));

    const panel = container.querySelector('.iui-action-outlet__receipt');
    expect(panel?.getAttribute('data-status')).toBe(status);
    const chip = panel?.querySelector('.iui-action-outlet__chip');
    expect(chip?.getAttribute('data-status')).toBe(status);
    expect(chip?.textContent).toBe(`发送摘要：${label}`);
    expect(panel?.querySelector('.iui-action-outlet__operation')?.textContent).toBe(`操作号：${OPERATION_ID}`);
    expect(screen.getByText(`宿主已返回${label}回执`)).toBeTruthy();

    const query = screen.queryByRole('button', { name: '查询状态' });
    expect(query !== null).toBe(hasQuery);
    if (query !== null) expect(query.classList.contains('iui-button')).toBe(true);
  });
});

/** 宿主给确认 summary 的上限（UTF-8 字节）：上限以内的摘要出口必须完整呈现。 */
const SUMMARY_CAP_BYTES = 65_536;
const SUMMARY_HEAD = '以下字段将发回同一 Agent 并进入会话记录：';
const SUMMARY_TAIL = '动作：继续对话并发送';
const SUMMARY_REGION_NAME = '发送摘要：确认摘要';

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * 与宿主同构的多行摘要，总长精确为 cap UTF-8 字节：首行与末行是固定标记，中间用同一字段行逐行填充，
 * 剩下不足一行的字节用 ASCII 补成一行，让上限恰好落在最后一个字符的边界上。每行连同它后面的换行计费。
 */
function cappedSummary(fieldLine: string, cap = SUMMARY_CAP_BYTES): string {
  const lines: string[] = [];
  let bytes = utf8Length(SUMMARY_HEAD) + utf8Length(SUMMARY_TAIL) + 1;
  const lineBytes = utf8Length(fieldLine) + 1;
  while (bytes + lineBytes <= cap) {
    lines.push(fieldLine);
    bytes += lineBytes;
  }
  if (bytes + 1 <= cap) lines.push('x'.repeat(cap - bytes - 1));
  return [SUMMARY_HEAD, ...lines, SUMMARY_TAIL].join('\n');
}

/** 把外壳样式表装进测试文档，getComputedStyle 才能读到主题里声明的规则。 */
function loadTheme(): HTMLStyleElement {
  const style = document.createElement('style');
  style.textContent = readFileSync(join(SRC, 'theme.css'), 'utf8');
  document.head.append(style);
  return style;
}

/** 发起动作走到确认面板出现，宿主给出的确认摘要为 summary。 */
async function renderConfirmation(summary: string): Promise<{ container: HTMLElement; harness: FakeClientHarness }> {
  const fake = new FakeSurfaceController(snapshot());
  const harness = fakeClient({ prepare: confirmation({ summary }) });
  const { container } = render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
  fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));
  await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(1));
  return { container, harness };
}

/** 共享确认出口对满额摘要的可见规则：全文留在具名、可键盘聚焦的滚动区里，确认与取消始终可达。 */
describe('确认摘要的完整可见区', () => {
  it.each([
    ['ASCII', '/items/0/id(string):item-0000'],
    ['多字节', '/items/0/name（string）：张三'],
  ] as const)('恰 65,536 UTF-8 字节的 %s 摘要逐字完整渲染，首尾都在且不截断', async (_kind, fieldLine) => {
    const summary = cappedSummary(fieldLine);
    expect(utf8Length(summary)).toBe(SUMMARY_CAP_BYTES);
    await renderConfirmation(summary);

    const region = screen.getByRole('region', { name: SUMMARY_REGION_NAME });
    // 宿主给多少就显示多少：没有省略号、折叠或只留前一段，首行、末行与总字节数原样保留。
    expect(region.textContent).toBe(summary);
    expect(region.textContent?.startsWith(SUMMARY_HEAD)).toBe(true);
    expect(region.textContent?.endsWith(SUMMARY_TAIL)).toBe(true);
    expect(utf8Length(region.textContent ?? '')).toBe(SUMMARY_CAP_BYTES);
  });

  it('摘要区是具名、可键盘聚焦的滚动区：overflow:auto 加上限高度，不用固定高度、line-clamp、ellipsis、overflow:hidden 或装饰边框', async () => {
    const style = loadTheme();
    try {
      await renderConfirmation(cappedSummary('/items/0/id(string):item-0000'));
      const region = screen.getByRole('region', { name: SUMMARY_REGION_NAME });
      expect(region.tabIndex).toBe(0);

      const css = getComputedStyle(region);
      // 内容超过上限高度时出滚动条；全文留在 DOM 里，靠滚动看全。
      // 简写 overflow 同时作用于两轴，没有单独声明某一轴时按简写读。
      const overflowX = css.overflowX === '' ? css.overflow : css.overflowX;
      const overflowY = css.overflowY === '' ? css.overflow : css.overflowY;
      expect(overflowX).toBe('auto');
      expect(overflowY).toBe('auto');
      expect(css.maxHeight).not.toBe('');
      expect(css.maxHeight).not.toBe('none');
      // 设计禁止的呈现方式：固定高度裁切、按行截断、省略号、隐藏溢出、单行不换行、滚动区带装饰边框。
      expect(['', 'auto']).toContain(css.height);
      expect(['', 'none']).toContain(css.getPropertyValue('-webkit-line-clamp'));
      expect(['', 'clip']).toContain(css.textOverflow);
      expect(css.whiteSpace).not.toBe('nowrap');
      expect(css.whiteSpace).not.toBe('pre');
      expect(css.display).not.toBe('-webkit-box');
      expect(['', 'none']).toContain(css.borderTopStyle);
    } finally {
      style.remove();
    }
  });

  it('键盘先落在摘要区且滚动键不被拦截，之后依次到达确认与取消；满额摘要下确认照常只执行一次', async () => {
    const { container, harness } = await renderConfirmation(cappedSummary('/items/0/id(string):item-0000'));
    const region = screen.getByRole('region', { name: SUMMARY_REGION_NAME });
    const confirm = screen.getByRole('button', { name: '确认并执行' }) as HTMLButtonElement;
    const cancel = screen.getByRole('button', { name: '取消' });
    const panel = container.querySelector('.iui-action-outlet__confirm') as HTMLElement;
    // 摘要区排在确认、取消之前：读完摘要再按 Tab 就到控件（没有正数 tabindex 时 Tab 顺序就是 DOM 顺序）。
    const stops = Array.from(panel.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')).filter(
      (element) => !element.matches(':disabled') && element.tabIndex >= 0,
    );
    expect(stops).toHaveLength(3);
    expect(stops[0]).toBe(region);
    expect(stops[1]).toBe(confirm);
    expect(stops[2]).toBe(cancel);

    act(() => region.focus());
    expect(document.activeElement).toBe(region);
    for (const key of ['ArrowDown', 'PageDown', 'End', 'Home']) {
      // 组件不取消滚动键，浏览器照常滚动摘要区。
      expect(fireEvent.keyDown(region, { key })).toBe(true);
    }
    expect(document.activeElement).toBe(region);

    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
  });

  it('满额摘要下取消仍可用：收起确认面板，不发出执行', async () => {
    const summary = cappedSummary('/items/0/name（string）：张三');
    const { harness } = await renderConfirmation(summary);
    expect(screen.getByRole('region', { name: SUMMARY_REGION_NAME }).textContent).toBe(summary);

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('region', { name: SUMMARY_REGION_NAME })).toBeNull();
    expect(screen.queryByRole('button', { name: '确认并执行' })).toBeNull();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('摘要超上限 1 字节时宿主拒绝 prepare：只显示宿主的限制说明，没有摘要区，也没有确认与取消', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.prepare.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'LIMIT_EXCEEDED', message: '确认摘要超过 65536 字节' },
    });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    fireEvent.click(screen.getByRole('button', { name: '发送摘要' }));

    await waitFor(() => expect(screen.getAllByText(/确认摘要超过 65536 字节/).length).toBeGreaterThan(0));
    expect(screen.queryByRole('region', { name: SUMMARY_REGION_NAME })).toBeNull();
    expect(screen.queryByRole('button', { name: '确认并执行' })).toBeNull();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('宿主按限额拒绝预检后按钮不永久禁用：调小数据可再次预检，预检通过才弹确认', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.prepare.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'LIMIT_EXCEEDED', message: '超出宿主限额: projectionBytes' },
    });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    const button = screen.getByRole('button', { name: '发送摘要' }) as HTMLButtonElement;

    fireEvent.click(button);
    await waitFor(() => expect(screen.getAllByText(/超出宿主限额: projectionBytes/).length).toBeGreaterThan(0));
    // 限额只拒绝这一次预检，不是永久不可用：按钮仍能再次触发预检，也不会自动执行。
    expect(button.disabled).toBe(false);
    expect(screen.queryByRole('button', { name: '确认并执行' })).toBeNull();
    expect(harness.execute).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(harness.prepare).toHaveBeenCalledTimes(2));
    // 预检通过才弹确认，确认之前不发出执行。
    await waitFor(() => expect(screen.getByText('将发送已脱敏的摘要字段')).toBeTruthy());
    expect(harness.execute).not.toHaveBeenCalled();
    expect(screen.queryAllByText(/超出宿主限额: projectionBytes/)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: '确认并执行' }));
    await waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
  });

  it('宿主按停写拒绝预检时按钮仍禁用：终止类错误不随限额一起放开', async () => {
    const fake = new FakeSurfaceController(snapshot());
    const harness = fakeClient();
    harness.prepare.mockResolvedValueOnce({
      ok: false as const,
      error: { code: 'SURFACE_READONLY', message: '交互卡片当前已停写，仅可查看' },
    });
    render(<SurfaceView controller={asController(fake)} mode="inline" actionClient={harness.client} />);
    const button = screen.getByRole('button', { name: '发送摘要' }) as HTMLButtonElement;

    fireEvent.click(button);
    await waitFor(() => expect(screen.getAllByText(/交互卡片当前已停写/).length).toBeGreaterThan(0));
    expect(button.disabled).toBe(true);
    expect(harness.prepare).toHaveBeenCalledTimes(1);
  });

  it('短摘要沿用既有结构：同一段落留在面板原位，不为滚动区另加包裹层', async () => {
    const { container } = await renderConfirmation('将发送已脱敏的摘要字段');
    const panel = container.querySelector('.iui-action-outlet__confirm') as HTMLElement;

    expect(Array.from(panel.children).map((element) => element.className)).toEqual([
      'iui-action-outlet__head',
      'iui-action-outlet__summary',
      'iui-action-outlet__actions',
    ]);
    const summary = panel.querySelector('.iui-action-outlet__summary');
    expect(summary?.tagName).toBe('P');
    expect(summary?.textContent).toBe('将发送已脱敏的摘要字段');
  });
});
