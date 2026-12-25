/**
 * 文档站交互预览：页面里的示例用真实 SurfaceView 和内存宿主渲染。
 * 不发起网络请求，不连接业务 MCP，只演示字段、校验、确认和回执状态。
 */
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ActionClient } from '@iui/core';
import { validateIntent, type PresentIntent, type SurfaceSnapshot } from '@iui/protocol';
import { SurfaceView, defaultTheme } from '@iui/react';
import { GALLERY_CAPABILITIES, GALLERY_RULE, MemoryPort } from '../examples/gallery/memory-port.js';

const port = new MemoryPort();
let serial = 0;

function toSnapshot(intent: PresentIntent, serialId: number): SurfaceSnapshot {
  // 文档预览没有真实预检服务；使用与图鉴一致的内存预检夹具，避免把演示误报为过期。
  const actions = (intent.view.actions ?? []).map((action) => ({
    ...action,
    prepare: action.kind === 'local' ? ('none' as const) : ('required' as const),
    executable: true,
    terminal: false,
  }));
  const view = intent.view;
  if (view.template !== undefined) throw new Error('示例只能使用内联视图');
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: `book-${serialId}`,
    revision: 1,
    status: 'open',
    title: intent.title,
    summary: intent.summary,
    view,
    data: intent.data ?? {},
    actions,
    origin: { templateFingerprint: 'book-template', sourceVersion: 'book-source' },
    validation: {
      dataRevision: 1,
      templateFingerprint: 'book-template',
      sourceVersion: 'book-source',
      ruleVersion: GALLERY_RULE,
      issues: [],
    },
  };
}

function DemoCard({ raw, id }: { readonly raw: unknown; readonly id: string }): JSX.Element {
  const snapshot = useMemo(() => {
    const candidate = raw !== null && typeof raw === 'object' ? { ...raw, kind: 'present' } : raw;
    const result = validateIntent(candidate, GALLERY_CAPABILITIES);
    if (!result.ok) throw new Error(`示例不是合法的 ui_present 参数：${result.error.message}`);
    if (result.value.kind !== 'present') throw new Error('示例不是 present 意图');
    return toSnapshot(result.value, ++serial);
  }, [raw]);
  const [controller] = useState(() => port.open(snapshot, { debounceMs: 0 }));
  const actionClient = useMemo(() => new ActionClient({ port, controller }), [controller]);
  const [note, setNote] = useState('交互预览：数据只保存在当前页面，不会调用业务服务。');
  useEffect(() => () => controller.dispose(), [controller]);
  return (
    <div className="book-demo-shell" data-demo-id={id}>
      <div className="book-demo-toolbar">
        <span>交互预览</span>
        <span className="book-demo-note">{note}</span>
      </div>
      <SurfaceView
        controller={controller}
        mode="inline"
        theme={defaultTheme}
        actionClient={actionClient}
        onLocalIntent={(actionId, payload) => {
          setNote(`演示环境已受理本地动作：${actionId}${payload === undefined ? '' : `（${JSON.stringify(payload)}）`}`);
          return '演示环境已受理';
        }}
      />
    </div>
  );
}

function mountDemos(): void {
  for (const host of Array.from(document.querySelectorAll<HTMLElement>('.book-demo'))) {
    const id = host.dataset.demoId;
    const source = id === undefined ? undefined : document.querySelector<HTMLScriptElement>(`script[data-book-demo="${id}"]`);
    if (id === undefined || source === null || source === undefined) continue;
    try {
      const raw: unknown = JSON.parse(source.textContent ?? '');
      createRoot(host).render(<DemoCard raw={raw} id={id} />);
    } catch (error) {
      host.textContent = `预览不可用：${error instanceof Error ? error.message : String(error)}`;
      host.classList.add('book-demo--error');
    }
  }
}

function enhanceNavigation(): void {
  const root = document.documentElement.dataset.root ?? './';
  const toggle = document.getElementById('book-nav-toggle');
  const sidebar = document.getElementById('book-sidebar');
  toggle?.addEventListener('click', () => {
    sidebar?.classList.toggle('book-sidebar--open');
    toggle.setAttribute('aria-expanded', String(sidebar?.classList.contains('book-sidebar--open') ?? false));
  });
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.book-copy'))) {
    button.addEventListener('click', async () => {
      const text = button.parentElement?.querySelector('code')?.textContent ?? '';
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = '已复制';
        setTimeout(() => { button.textContent = '复制'; }, 1500);
      } catch {
        button.textContent = '复制失败';
      }
    });
  }
  const input = document.getElementById('book-search') as HTMLInputElement | null;
  const results = document.getElementById('book-search-results');
  if (input === null || results === null) return;
  let pages: { title: string; url: string; text: string }[] = [];
  fetch(`${root}assets/search.json`).then((response) => response.json()).then((data: unknown) => {
    if (Array.isArray(data)) pages = data as typeof pages;
  }).catch(() => {});
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase();
    results.replaceChildren();
    if (query === '') return;
    const matches = pages.filter((page) => `${page.title} ${page.text}`.toLowerCase().includes(query)).slice(0, 8);
    for (const page of matches) {
      const link = document.createElement('a');
      link.href = `${root}${page.url}`;
      link.textContent = page.title;
      results.append(link);
    }
    if (matches.length === 0) results.textContent = '没有匹配的页面';
  });
}

mountDemos();
enhanceNavigation();
