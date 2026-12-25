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
      <div className="book-demo-stage">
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

const escapeHtml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const tokenPattern = /("(?:\\.|[^"\\])*")|('(?:\\.|[^'\\])*')|(`(?:\\.|[^`\\])*`)|(\/\/[^\n]*|#[^\n]*)|(-?\b\d+(?:\.\d+)?\b)|(\b(?:true|false|null|undefined|const|let|var|function|return|if|else|for|while|import|from|export|new|async|await|class|type|interface|enum|package|func|go|defer)\b)|([{}[\](),.:;])/g;

const HIGHLIGHT_LANGUAGES: Record<string, true> = {
  json: true,
  bash: true,
  sh: true,
  shell: true,
  yaml: true,
  yml: true,
  ts: true,
  tsx: true,
  js: true,
  jsx: true,
  go: true,
};

function highlightCode(source: string, lang: string): string {
  if (HIGHLIGHT_LANGUAGES[lang] !== true) return escapeHtml(source);
  let result = '';
  let last = 0;
  source.replace(tokenPattern, (match, double, single, template, comment, number, keyword, punctuation, offset) => {
    result += escapeHtml(source.slice(last, offset));
    let className = '';
    if (double || single || template) {
      className = (lang === 'json' || lang === 'yaml' || lang === 'yml') && double && /^\s*:/.test(source.slice(offset + match.length))
        ? 'tok-key'
        : 'tok-string';
    } else if (comment) {
      className = 'tok-comment';
    } else if (number) {
      className = 'tok-number';
    } else if (keyword) {
      className = 'tok-keyword';
    } else if (punctuation) {
      className = 'tok-punct';
    }
    result += className === '' ? escapeHtml(match) : `<span class="${className}">${escapeHtml(match)}</span>`;
    last = offset + match.length;
    return match;
  });
  return result + escapeHtml(source.slice(last));
}

function enhanceCodeBlocks(): void {
  for (const block of Array.from(document.querySelectorAll<HTMLElement>('.book-shiki'))) {
    const code = block.querySelector('code');
    if (code === null || code.dataset.highlighted === 'true') continue;
    const lang = (block.dataset.lang ?? 'text').toLowerCase();
    code.innerHTML = highlightCode(code.textContent ?? '', lang);
    code.dataset.highlighted = 'true';
    block.querySelector<HTMLButtonElement>('.book-copy')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent ?? '');
        const button = block.querySelector<HTMLButtonElement>('.book-copy');
        if (button !== null) {
          button.textContent = '已复制';
          setTimeout(() => { button.textContent = '复制代码'; }, 1500);
        }
      } catch {
        const button = block.querySelector<HTMLButtonElement>('.book-copy');
        if (button !== null) button.textContent = '复制失败';
      }
    });
  }
}

interface SearchPage {
  title: string;
  section?: string;
  url: string;
  text: string;
}

function enhanceNavigation(): void {
  const root = document.documentElement.dataset.root ?? './';
  const toggle = document.getElementById('book-nav-toggle');
  const sidebar = document.getElementById('book-sidebar');
  const backdrop = document.getElementById('book-backdrop');
  const setNav = (open: boolean): void => {
    sidebar?.classList.toggle('book-sidebar--open', open);
    toggle?.setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('book-nav-open', open);
  };
  toggle?.addEventListener('click', () => setNav(!sidebar?.classList.contains('book-sidebar--open')));
  backdrop?.addEventListener('click', () => setNav(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebar?.classList.contains('book-sidebar--open')) setNav(false);
  });
  for (const link of Array.from(document.querySelectorAll<HTMLAnchorElement>('.book-sidebar a'))) {
    link.addEventListener('click', () => setNav(false));
  }

  const updateProgress = (): void => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    document.documentElement.style.setProperty('--book-progress', String(max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0));
  };
  updateProgress();
  window.addEventListener('scroll', updateProgress, { passive: true });
  window.addEventListener('resize', updateProgress, { passive: true });

  // 指针跟随的环境光只在支持指针的设备上启用，避免移动端不必要的重绘。
  if (window.matchMedia('(pointer: fine)').matches) {
    document.addEventListener('pointermove', (event) => {
      document.documentElement.style.setProperty('--pointer-x', `${((event.clientX / window.innerWidth) * 100).toFixed(1)}%`);
      document.documentElement.style.setProperty('--pointer-y', `${((event.clientY / window.innerHeight) * 100).toFixed(1)}%`);
    }, { passive: true });
  }

  // 右侧本页目录随滚动高亮。
  const tocLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('.book-toc a'));
  if (tocLinks.length > 0) {
    const headings = tocLinks.map((link) => ({ link, target: document.getElementById(link.hash.slice(1)) })).filter((item) => item.target !== null);
    const updateToc = (): void => {
      const line = document.querySelector<HTMLElement>('.book-topbar')?.offsetHeight ?? 66;
      let active = headings[0];
      for (const item of headings) {
        if (item.target !== null && item.target.getBoundingClientRect().top <= line + 110) active = item;
      }
      for (const item of headings) item.link.toggleAttribute('aria-current', item === active);
    };
    updateToc();
    window.addEventListener('scroll', updateToc, { passive: true });
  }

  const input = document.getElementById('book-search') as HTMLInputElement | null;
  const results = document.getElementById('book-search-results');
  if (input === null || results === null) return;
  let pages: SearchPage[] = [];
  fetch(`${root}assets/search.json`).then((response) => response.json()).then((data: unknown) => {
    if (Array.isArray(data)) pages = data as SearchPage[];
  }).catch(() => {});
  const renderResults = (query: string): void => {
    results.replaceChildren();
    const normalized = query.trim().toLowerCase();
    if (normalized === '') return;
    const matches = pages.filter((page) => `${page.title} ${page.section ?? ''} ${page.text}`.toLowerCase().includes(normalized)).slice(0, 8);
    for (const page of matches) {
      const link = document.createElement('a');
      link.href = `${root}${page.url}`;
      const title = document.createElement('span');
      title.className = 'book-search-result-title';
      title.textContent = page.title;
      if (page.section) {
        const section = document.createElement('span');
        section.className = 'book-search-result-section';
        section.textContent = page.section;
        title.append(section);
      }
      const snippet = document.createElement('span');
      snippet.className = 'book-search-result-snippet';
      const index = page.text.toLowerCase().indexOf(normalized);
      snippet.textContent = page.text.slice(Math.max(0, index >= 0 ? index - 28 : 0), (index >= 0 ? index : 0) + 110);
      link.append(title, snippet);
      results.append(link);
    }
    if (matches.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'book-search-empty';
      empty.textContent = '没有匹配的页面';
      results.append(empty);
    }
  };
  input.addEventListener('input', () => renderResults(input.value));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      input.value = '';
      renderResults('');
      input.blur();
    }
  });
  document.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement | null;
    const typing = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
    if (event.key === '/' && !typing) {
      event.preventDefault();
      input.focus();
    }
  });
  document.addEventListener('click', (event) => {
    if (!results.contains(event.target as Node) && event.target !== input) renderResults('');
  });
}

mountDemos();
enhanceCodeBlocks();
enhanceNavigation();
