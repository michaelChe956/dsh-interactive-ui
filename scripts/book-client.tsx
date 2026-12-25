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
  const [active, setActive] = useState(false);
  const [ping, setPing] = useState(false);
  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => {
    const code = document.querySelector<HTMLElement>(`.book-shiki[data-demo-id="${id}"]`);
    if (code === null) return;
    code.classList.toggle('is-linked', active);
    return () => code.classList.remove('is-linked');
  }, [active, id]);
  useEffect(() => {
    if (!ping) return;
    const timer = window.setTimeout(() => setPing(false), 650);
    return () => window.clearTimeout(timer);
  }, [ping]);
  return (
    <div
      className={`book-demo-shell${active ? ' is-active' : ''}`}
      data-demo-id={id}
      onPointerEnter={() => setActive(true)}
      onPointerLeave={() => setActive(false)}
      onFocusCapture={() => setActive(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setActive(false);
      }}
    >
      <div className={`book-demo-toolbar${ping ? ' is-ping' : ''}`}>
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
            setPing(true);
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
    const button = block.querySelector<HTMLButtonElement>('.book-copy');
    if (button === null) continue;
    let feedbackTimer: number | undefined;
    const setFeedback = (label: string, state: '' | 'is-copied' | 'is-copy-failed'): void => {
      button.textContent = label;
      button.classList.toggle('is-copied', state === 'is-copied');
      button.classList.toggle('is-copy-failed', state === 'is-copy-failed');
    };
    button.addEventListener('click', async () => {
      if (feedbackTimer !== undefined) window.clearTimeout(feedbackTimer);
      try {
        await navigator.clipboard.writeText(code.textContent ?? '');
        setFeedback('已复制', 'is-copied');
        feedbackTimer = window.setTimeout(() => { setFeedback('复制代码', ''); feedbackTimer = undefined; }, 1600);
      } catch {
        setFeedback('复制失败', 'is-copy-failed');
        feedbackTimer = window.setTimeout(() => { setFeedback('复制代码', ''); feedbackTimer = undefined; }, 2200);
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

  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const finePointer = window.matchMedia('(pointer: fine)').matches;
  const topbar = document.querySelector<HTMLElement>('.book-topbar');
  const tocLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('.book-toc a'));
  const tocHeadings = tocLinks.map((link) => ({ link, target: document.getElementById(link.hash.slice(1)) })).filter((item) => item.target !== null);
  let currentToc: { link: HTMLAnchorElement; target: HTMLElement | null } | undefined;

  const updatePosition = (): void => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    document.documentElement.style.setProperty('--book-progress', String(max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0));
    topbar?.classList.toggle('is-scrolled', window.scrollY > 12);
    if (tocHeadings.length === 0) return;
    const threshold = (topbar?.offsetHeight ?? 66) + 110;
    let active = tocHeadings[0];
    for (const item of tocHeadings) {
      if (item.target !== null && item.target.getBoundingClientRect().top <= threshold) active = item;
    }
    if (active === currentToc) return;
    currentToc = active;
    for (const item of tocHeadings) {
      if (item === active) item.link.setAttribute('aria-current', 'true');
      else item.link.removeAttribute('aria-current');
    }
  };
  let scrollFrame = 0;
  const schedulePosition = (): void => {
    if (scrollFrame !== 0) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      updatePosition();
    });
  };
  updatePosition();
  window.addEventListener('scroll', schedulePosition, { passive: true });
  window.addEventListener('resize', schedulePosition, { passive: true });

  // 环境光只移动独立合成层，空闲时停止 rAF；移动端和减动效直接跳过。
  const ambientSpot = document.querySelector<HTMLElement>('.book-ambient-spot');
  if (ambientSpot !== null && finePointer && !prefersReducedMotion) {
    let currentX = window.innerWidth * 0.14;
    let currentY = window.innerHeight * 0.04;
    let targetX = currentX;
    let targetY = currentY;
    let frame = 0;
    const drawSpot = (): void => {
      currentX += (targetX - currentX) * 0.12;
      currentY += (targetY - currentY) * 0.12;
      ambientSpot.style.transform = `translate3d(${currentX.toFixed(1)}px, ${currentY.toFixed(1)}px, 0) translate(-50%, -50%)`;
      if (Math.abs(targetX - currentX) > 0.5 || Math.abs(targetY - currentY) > 0.5) frame = window.requestAnimationFrame(drawSpot);
      else frame = 0;
    };
    ambientSpot.style.transform = `translate3d(${currentX}px, ${currentY}px, 0) translate(-50%, -50%)`;
    document.addEventListener('pointermove', (event) => {
      targetX = event.clientX;
      targetY = event.clientY;
      if (frame === 0) frame = window.requestAnimationFrame(drawSpot);
    }, { passive: true });
  }

  // 首屏窗口跟随鼠标做极轻的 3D 视差，不阻塞阅读或表单操作。
  const heroArt = document.querySelector<HTMLElement>('.book-hero-art');
  const heroWindow = heroArt?.querySelector<HTMLElement>('.book-hero-window') ?? null;
  if (heroArt !== null && heroWindow !== null && finePointer && !prefersReducedMotion) {
    let currentX = 0;
    let currentY = 0;
    let targetX = 0;
    let targetY = 0;
    let frame = 0;
    const drawTilt = (): void => {
      currentX += (targetX - currentX) * 0.16;
      currentY += (targetY - currentY) * 0.16;
      heroWindow.style.setProperty('--hero-ry', `${currentX.toFixed(2)}deg`);
      heroWindow.style.setProperty('--hero-rx', `${currentY.toFixed(2)}deg`);
      if (Math.abs(targetX - currentX) > 0.02 || Math.abs(targetY - currentY) > 0.02) frame = window.requestAnimationFrame(drawTilt);
      else frame = 0;
    };
    heroArt.addEventListener('pointermove', (event) => {
      const rect = heroArt.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const y = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      targetX = Math.max(-1, Math.min(1, x)) * 4.5;
      targetY = Math.max(-1, Math.min(1, y)) * -4.5;
      if (frame === 0) frame = window.requestAnimationFrame(drawTilt);
    }, { passive: true });
    heroArt.addEventListener('pointerleave', () => {
      targetX = 0;
      targetY = 0;
      if (frame === 0) frame = window.requestAnimationFrame(drawTilt);
    }, { passive: true });
  }

  // 卡片光斑跟随指针，仅作用于可点击的首页卡片和分页入口。
  const cards = Array.from(document.querySelectorAll<HTMLElement>('.book-home > ul > li, .book-home > ol > li, .book-pager a'));
  if (finePointer && !prefersReducedMotion) {
    for (const card of cards) {
      card.addEventListener('pointermove', (event) => {
        const rect = card.getBoundingClientRect();
        card.style.setProperty('--card-x', `${event.clientX - rect.left}px`);
        card.style.setProperty('--card-y', `${event.clientY - rect.top}px`);
        card.style.setProperty('--card-glow', '1');
      }, { passive: true });
      card.addEventListener('pointerleave', () => card.style.setProperty('--card-glow', '0'), { passive: true });
    }
  }

  // 首页分节渐进入场；JS 未运行、减少动效时不隐藏任何内容。
  const revealTargets = Array.from(document.querySelectorAll<HTMLElement>('.book-home > h2, .book-home > p, .book-home > ul, .book-home > ol, .book-home > .book-table-wrap, .book-pager'));
  if (!prefersReducedMotion && 'IntersectionObserver' in window && revealTargets.length > 0) {
    for (const target of revealTargets) target.classList.add('book-reveal');
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    }, { threshold: 0.08, rootMargin: '0px 0px -4% 0px' });
    for (const target of revealTargets) observer.observe(target);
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
