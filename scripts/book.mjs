#!/usr/bin/env node
/**
 * GitBook 手册的校验与静态阅读站构建。
 * --check：仅校验目录、链接和组件示例可被协议接受；
 * --build：校验后构建交互预览资源并输出 book-dist/。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { COMPONENT_TYPES, validateIntent } from '../packages/protocol/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const sourceRoot = resolve(root, 'readmes');
const distRoot = resolve(root, 'book-dist');
const buildMode = process.argv.includes('--build');
const checksOnly = process.argv.includes('--check') || !buildMode;
const caps = {
  protocolMajors: ['1'],
  catalogVersions: ['base/1'],
  components: [...COMPONENT_TYPES],
  layouts: ['inline', 'fullscreen'],
  actions: [],
};

const esc = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const read = (file) => readFileSync(file, 'utf8');
const summaryText = read(join(sourceRoot, 'SUMMARY.md'));
const pages = [];
const sections = [];
let currentSection = null;
for (const line of summaryText.split(/\r?\n/)) {
  const sectionMatch = /^##\s+(.+)$/.exec(line.trim());
  if (sectionMatch) {
    currentSection = { title: sectionMatch[1], pages: [] };
    sections.push(currentSection);
    continue;
  }
  const linkMatch = /^[-*]\s+\[([^\]]+)\]\(([^)]+)\)/.exec(line.trim());
  if (!linkMatch) continue;
  const rel = linkMatch[2].split('#')[0];
  if (!rel.endsWith('.md')) continue;
  const page = { label: linkMatch[1], rel, path: join(sourceRoot, rel), section: currentSection?.title ?? '' };
  pages.push(page);
  currentSection?.pages.push(page);
}
if (pages.length === 0) throw new Error('SUMMARY.md 没有页面链接');
const pageByRel = new Map(pages.map((page) => [page.rel, page]));
const errors = [];
for (const page of pages) {
  if (!existsSync(page.path)) errors.push(`SUMMARY 指向不存在的文件：${page.rel}`);
  if (pageByRel.size !== pages.length) errors.push('SUMMARY 存在重复页面');
}
for (const type of COMPONENT_TYPES) {
  const rel = `components/${type}.md`;
  if (!existsSync(join(sourceRoot, rel))) errors.push(`缺少组件页：${rel}`);
  if (!pageByRel.has(rel)) errors.push(`SUMMARY 缺少组件页：${rel}`);
}
const allMarkdown = [];
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith('.md') && name !== 'SUMMARY.md') allMarkdown.push(relative(sourceRoot, path).replaceAll('\\', '/'));
  }
};
walk(sourceRoot);
for (const rel of allMarkdown) {
  if (!pageByRel.has(rel)) errors.push(`readmes 中有未编入 SUMMARY 的页面：${rel}`);
}

const examples = new Map();
const md = new MarkdownIt({ html: false, linkify: false, typographer: false });
const motionStrip = () => `<section class="book-motion-lab" aria-labelledby="book-motion-title">
  <div class="book-motion-head">
    <span class="book-motion-kicker"><span class="book-pulse"></span>LIVE MOTION <span class="book-eyebrow-sep">/</span> 循环演示</span>
    <h2 id="book-motion-title">把 Agent 的每一步，<span class="book-gradient-text">演给你看。</span></h2>
    <p>三段循环动效，预览一张交互卡片如何从意图变成界面，再经过用户确认、MCP 调用，最后以真实回执回到对话。</p>
  </div>
  <div class="book-motion-grid">
    <article class="book-motion-card">
      <div class="book-motion-card-head"><span>01 / DECLARE</span><span class="book-motion-rec"><i></i>LOOP</span></div>
      <div class="book-motion-stage book-scene-declare" aria-hidden="true">
        <div class="book-scene-chat"><span class="book-scene-avatar">AI</span><div class="book-scene-bubble"><i class="book-scene-line"></i><i class="book-scene-line short"></i><span class="book-scene-caret"></span></div></div>
        <div class="book-scene-wire"><i></i></div>
        <div class="book-scene-surface">
          <div class="book-scene-surface-bar"><span></span><span></span><span></span><em>ui_present</em></div>
          <div class="book-scene-field"><span>幼儿姓名</span><b>林小满</b></div>
          <div class="book-scene-field"><span>出生日期</span><b>2022-08-20</b></div>
          <div class="book-scene-button">继续 <i>→</i></div>
          <span class="book-scene-scan"></span>
        </div>
      </div>
      <div class="book-motion-copy"><strong>意图 → 卡片</strong><span>一段声明，瞬间长成可操作界面。</span></div>
    </article>
    <article class="book-motion-card">
      <div class="book-motion-card-head"><span>02 / CONFIRM</span><span class="book-motion-rec"><i></i>LOOP</span></div>
      <div class="book-motion-stage book-scene-confirm" aria-hidden="true">
        <div class="book-scene-confirm-card">
          <div class="book-scene-confirm-row">
            <span class="book-scene-check"><svg viewBox="0 0 56 56"><circle class="book-scene-check-ring" cx="28" cy="28" r="23"></circle><path class="book-scene-check-tick" d="M17 29l7.5 7.5L40 19"></path></svg></span>
            <div><small>确认发送</small><b>2 fields ready</b></div>
          </div>
          <div class="book-scene-confirm-fields"><span>林小满</span><span>2022-08-20</span></div>
        </div>
        <div class="book-scene-pipe"><i></i></div>
        <div class="book-scene-tool"><span class="book-scene-tool-orb"><i></i></span><div><small>MCP TOOL</small><strong>student_enroll</strong></div><em class="book-scene-tool-result">200</em></div>
      </div>
      <div class="book-motion-copy"><strong>确认 → 工具</strong><span>用户点头之后，请求才穿过 MCP。</span></div>
    </article>
    <article class="book-motion-card">
      <div class="book-motion-card-head"><span>03 / RECEIPT</span><span class="book-motion-rec"><i></i>LOOP</span></div>
      <div class="book-motion-stage book-scene-receipt" aria-hidden="true">
        <div class="book-scene-receipt-card">
          <span class="book-scene-receipt-check"><svg viewBox="0 0 56 56"><circle class="book-scene-check-ring" cx="28" cy="28" r="23"></circle><path class="book-scene-check-tick" d="M17 29l7.5 7.5L40 19"></path></svg><i class="book-scene-ripple"></i><i class="book-scene-ripple r2"></i></span>
          <div><small>ui_receipt</small><strong>succeeded</strong></div>
        </div>
        <div class="book-scene-receipt-chat"><span class="book-scene-avatar">AI</span><div><i></i><i></i></div></div>
        <div class="book-scene-receipt-bars"><i></i><i></i><i></i><i></i></div>
      </div>
      <div class="book-motion-copy"><strong>回执 → 回流</strong><span>真实工具结果回到对话，卡片随之收口。</span></div>
    </article>
  </div>
</section>`;
const motionBanner = (kind) => {
  const bridge = kind === 'bridge';
  const steps = bridge
    ? [['01', '业务 MCP', 'student_enroll'], ['02', '业务 Skill', '读取 / 生成'], ['03', 'Agent', '决策与续接'], ['04', '交互卡片', '选择 + 确认'], ['05', '用户', '填写 / 核对']]
    : [['01', '意图', '自然语言'], ['02', '卡片', 'ui_present'], ['03', '确认', 'prepare'], ['04', '回执', 'ui_receipt']];
  const label = bridge ? '业务 MCP 到用户之间的交互卡片循环流程' : '声明、确认、MCP 调用与回执的循环流程';
  return `<div class="book-motion-banner book-motion-banner--${bridge ? 'bridge' : 'pipeline'}" role="img" aria-label="${label}">
  <div class="book-motion-banner-head"><span class="book-motion-live"><i></i> LIVE LOOP</span><span>${bridge ? '业务 MCP ↔ Agent ↔ 交互卡片 ↔ 用户' : 'intent → ui_present → confirm → MCP → receipt'}</span></div>
  <div class="book-motion-track" style="--nodes:${steps.length}">
    <span class="book-motion-beam" aria-hidden="true"></span>
    ${steps.map(([num, title, detail], index) => `<div class="book-motion-node" style="--i:${index}"><span class="book-motion-node-icon">${num}</span><strong>${title}</strong><small>${detail}</small></div>`).join('')}
  </div>
</div>`;
};
const motionScenes = { pipeline: () => motionBanner('pipeline'), bridge: () => motionBanner('bridge') };
const homeHero = () => {
  const marquee = Array.from({ length: 2 }, () => COMPONENT_TYPES.map((type) => `<span>${esc(type.toUpperCase())}</span><i></i>`).join('')).join('');
  return `<section class="book-hero">
  <div class="book-hero-copy">
    <div class="book-eyebrow"><span class="book-pulse"></span>DIU <span class="book-eyebrow-sep">/</span> 0.1.1 <span class="book-eyebrow-sep">/</span> INTERACTIVE SURFACE</div>
    <h1>让 Agent 的回答<br><span class="book-gradient-text">可以操作。</span></h1>
    <p class="book-hero-lead">让用户选择、填写、核对再提交。Agent 只把确认过的值交给业务 Skill 和 MCP，卡片与回执在官方 DSH 和 Harness Studio 两端无缝呈现。</p>
    <div class="book-hero-actions">
      <a class="book-btn book-btn-primary" href="./quickstart.html">开始构建第一张卡 <span aria-hidden="true">→</span></a>
      <a class="book-btn" href="./components/Choice.html">浏览 22 类组件</a>
      <a class="book-btn" href="https://github.com/michaelChe956/dsh-interactive-ui" rel="noreferrer">GitHub <span aria-hidden="true">↗</span></a>
    </div>
    <div class="book-hero-stats">
      <div><strong>22</strong><span>类可组合组件</span></div>
      <div><strong>2</strong><span>个官方宿主入口</span></div>
      <div><strong>1</strong><span>套声明式协议</span></div>
    </div>
  </div>
  <div class="book-hero-art" aria-hidden="true">
    <div class="book-orb book-orb-one"></div>
    <div class="book-orb book-orb-two"></div>
    <div class="book-orb book-orb-three"></div>
    <div class="book-signal-orbit book-signal-orbit-a"><i></i></div>
    <div class="book-signal-orbit book-signal-orbit-b"><i></i></div>
    <div class="book-hero-window">
      <span class="book-hero-scan" aria-hidden="true"></span>
      <div class="book-hero-window-bar">
        <span class="book-window-dots"><i></i><i></i><i></i></span>
        <span class="book-hero-window-name">ui_present · 新生入园登记</span>
        <span class="book-live-chip"><b></b> LIVE</span>
      </div>
      <div class="book-hero-event">
        <span class="book-hero-event-dot"></span>
        <div class="book-hero-event-track"><span>ui_present · 已声明</span><span>prepare · 2 fields</span><span>MCP · student_enroll</span><span>ui_receipt · succeeded</span></div>
      </div>
      <div class="book-hero-window-body">
        <div class="book-hero-line"><span class="tok-key">"title"</span><span class="tok-punct">:</span> <span class="tok-string">"新生入园登记"</span></div>
        <div class="book-hero-line"><span class="tok-key">"modes"</span><span class="tok-punct">:</span> [<span class="tok-string">"inline"</span>, <span class="tok-string">"fullscreen"</span>]</div>
        <div class="book-hero-line"><span class="tok-key">"components"</span><span class="tok-punct">:</span> <span class="tok-number">41</span> <span class="tok-comment">// 22 types</span></div>
        <div class="book-hero-divider"></div>
        <div class="book-hero-field-row"><span class="book-hero-label">幼儿姓名</span><span class="book-hero-input">林小满</span></div>
        <div class="book-hero-field-row"><span class="book-hero-label">出生日期</span><span class="book-hero-input">2022-08-20</span></div>
        <div class="book-hero-submit">确认提交 <span aria-hidden="true">→</span></div>
      </div>
    </div>
    <div class="book-float-chip book-chip-one">ui_receipt: succeeded</div>
    <div class="book-float-chip book-chip-two">MCP: student_enroll</div>
    <div class="book-float-chip book-chip-three">fullscreen / inline</div>
  </div>
</section>
<div class="book-marquee" aria-hidden="true"><div class="book-marquee-track">${marquee}</div></div>
${motionStrip()}`;
};
const defaultFence = md.renderer.rules.fence ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
const FENCE_LANG_LABELS = {
  skill: 'SKILL.md · 业务写法',
  prompt: 'PROMPT · 给 Coding Agent',
};
const fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const rawInfo = token.info.trim();
  const info = rawInfo.split(/\s+/)[0] ?? '';
  let prefix = '';
  let demoId;
  if (info === 'motion') {
    const kind = rawInfo.split(/\s+/)[1] ?? 'pipeline';
    const renderMotion = motionScenes[kind];
    if (renderMotion === undefined) {
      errors.push(`${env.page?.rel ?? '手册'}: 未知的 motion 场景：${kind}`);
      return '';
    }
    return renderMotion();
  }
  if (info === 'json' && env.page && !env.page.demoUsed) {
    try {
      const raw = JSON.parse(token.content);
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.title === 'string' && typeof raw.summary === 'string' && raw.view !== undefined) {
        const result = validateIntent({ ...raw, kind: 'present' }, caps);
        if (result.ok && result.value.kind === 'present') {
          env.demoId = (env.demoSerial ?? 0) + 1;
          env.demoSerial = env.demoId;
          env.page.demoUsed = true;
          demoId = `demo-${env.demoSerial}`;
          env.page.examples.push({ id: demoId, raw });
          prefix = `<div class="book-demo" data-demo-id="${demoId}"></div><script type="application/json" data-book-demo="${demoId}">${JSON.stringify(raw).replaceAll('<', '\\u003c')}</script>`;
        }
      }
    } catch (error) {
      if (info === 'json') errors.push(`${env.page.rel}: JSON 示例无法解析：${error.message}`);
    }
  }
  const rendered = defaultFence(tokens, idx, options, env, self);
  const lang = info || 'text';
  return `${prefix}<div class="book-shiki" data-lang="${esc(lang)}"${demoId === undefined ? '' : ` data-demo-id="${demoId}"`}><div class="book-code-bar"><span class="book-window-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="book-code-lang">${esc(FENCE_LANG_LABELS[lang] ?? lang)}</span><button type="button" class="book-copy">复制代码</button></div>${rendered}</div>`;
};
md.renderer.rules.fence = fence;
const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = tokens[idx].attrGet('href');
  if (href && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) {
    const [rawPath, hash] = href.split('#');
    if (rawPath === undefined || rawPath === '') return defaultLink(tokens, idx, options, env, self);
    if (rawPath.endsWith('.md')) {
      const targetFromRoot = posix.normalize(posix.join(posix.dirname(env.page.rel), rawPath));
      if (targetFromRoot.startsWith('..') || !pageByRel.has(targetFromRoot)) {
        errors.push(`${env.page.rel}: 指向不存在页面的链接 ${href}`);
      } else {
        const targetOut = targetFromRoot === 'README.md' ? 'index.html' : targetFromRoot.replace(/\.md$/, '.html');
        let next = posix.relative(posix.dirname(env.page.outRel), targetOut);
        if (!next.startsWith('.')) next = `./${next}`;
        tokens[idx].attrSet('href', `${next}${hash === undefined ? '' : `#${hash}`}`);
      }
    } else if (!rawPath.startsWith('http')) {
      const target = resolve(dirname(env.page.path), rawPath);
      if (!existsSync(target)) errors.push(`${env.page.rel}: 相对链接目标不存在：${href}`);
    }
  }
  return defaultLink(tokens, idx, options, env, self);
};
md.renderer.rules.table_open = (tokens, idx, options, _env, self) => {
  tokens[idx].attrSet('class', 'book-table');
  return `<div class="book-table-wrap">${self.renderToken(tokens, idx, options)}`;
};
md.renderer.rules.table_close = (tokens, idx, options, _env, self) => `${self.renderToken(tokens, idx, options)}</div>`;
md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  if (env.page && (token.tag === 'h2' || token.tag === 'h3')) {
    const raw = tokens[idx + 1]?.content?.replace(/<[^>]*>/g, '').replace(/`/g, '').trim() ?? '';
    const id = `section-${(env.page.headings?.length ?? 0) + 1}`;
    token.attrSet('id', id);
    env.page.headings ??= [];
    env.page.headings.push({ level: Number(token.tag.slice(1)), text: raw || 'section', id });
  }
  return self.renderToken(tokens, idx, options);
};

for (const page of pages) {
  if (!existsSync(page.path)) continue;
  const content = read(page.path);
  const outRel = page.rel === 'README.md' ? 'index.html' : page.rel.replace(/\.md$/, '.html');
  const pageEnv = { rel: page.rel, path: page.path, outRel, examples: [], demoUsed: false, headings: [] };
  const rendered = md.render(content, { page: pageEnv });
  page.outRel = outRel;
  page.title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? page.label;
  page.rendered = page.rel === 'README.md' ? homeHero() + rendered.replace(/^<h1>[\s\S]*?<\/h1>\s*<p>[\s\S]*?<\/p>\s*<p>[\s\S]*?<\/p>\s*/, '') : rendered;
  page.headings = pageEnv.headings ?? [];
  page.examples = pageEnv.examples;
  if (page.rel.startsWith('components/')) {
    const first = /```json\s*\n([\s\S]*?)\n```/.exec(content);
    if (!first) errors.push(`${page.rel}: 缺少完整 json 示例`);
    else {
      try {
        const raw = JSON.parse(first[1]);
        const result = validateIntent({ ...raw, kind: 'present' }, caps);
        if (!result.ok) errors.push(`${page.rel}: 第一个示例不是合法 ui_present：${result.error.code} ${result.error.message}`);
      } catch (error) {
        errors.push(`${page.rel}: 第一个示例不是合法 JSON：${error.message}`);
      }
    }
    const type = posix.basename(page.rel, '.md');
    for (const [lang, heading] of [['skill', '在业务 Skill 里怎么用'], ['prompt', '给 Coding Agent 的 Skill 编写指令']]) {
      const match = new RegExp(`^## ${heading}\\s*\\n[\\s\\S]*?\`\`\`${lang}\\s*\\n([\\s\\S]*?)\\n\`\`\``, 'm').exec(content);
      if (!match) errors.push(`${page.rel}: 缺少「${heading}」的 ${lang} 示例`);
      else if (!match[1].trim()) errors.push(`${page.rel}: ${lang} 示例不能为空`);
      else if (!match[1].includes(type)) errors.push(`${page.rel}: ${lang} 示例没有提到组件 ${type}`);
    }
  }
}
if (errors.length > 0) {
  console.error(`手册校验失败（${errors.length}）：`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`手册校验通过：${pages.length} 页，${COMPONENT_TYPES.length} 个组件，${pages.reduce((count, page) => count + page.examples.length, 0)} 个交互示例`);

if (checksOnly) process.exit(0);

rmSync(distRoot, { recursive: true, force: true });
mkdirSync(distRoot, { recursive: true });
execFileSync('pnpm', ['exec', 'vite', 'build', '--config', 'scripts/book.vite.config.ts'], { cwd: root, stdio: 'inherit' });
mkdirSync(join(distRoot, 'assets'), { recursive: true });
cpSync(join(root, 'scripts/book.css'), join(distRoot, 'assets/book.css'));
cpSync(join(root, 'packages/react/src/theme.css'), join(distRoot, 'assets/iui-theme.css'));
writeFileSync(join(distRoot, '.nojekyll'), '');
const rootPrefixFor = (rel) => {
  const depth = rel.split('/').length - 1;
  return depth === 0 ? './' : '../'.repeat(depth);
};
const rootHref = (rel) => (rel === 'README.md' ? 'index.html' : rel.replace(/\.md$/, '.html'));
const hrefFor = (rel, fromRel) => {
  const target = rootHref(rel);
  let href = posix.relative(posix.dirname(fromRel), target);
  if (!href.startsWith('.')) href = `./${href}`;
  return href;
};
const makeReadable = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      makeReadable(path);
      chmodSync(path, 0o755);
    } else {
      chmodSync(path, 0o644);
    }
  }
};
const sidebarFor = (currentRel) => {
  const rootPrefix = rootPrefixFor(currentRel);
  return sections.map((section) => `<div class="book-section">${esc(section.title)}</div><ul>${section.pages.map((page) => {
    const active = page.rel === currentRel ? ' aria-current="page"' : '';
    return `<li><a href="${rootPrefix}${rootHref(page.rel)}"${active}>${esc(page.label)}</a></li>`;
  }).join('')}</ul>`).join('');
};
const search = pages.map((page) => ({
  title: page.title,
  section: page.section ?? '',
  url: page.outRel,
  text: read(page.path).replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]+)`/g, '$1').replace(/[#>*_|]/g, ' ').replace(/\s+/g, ' ').slice(0, 1200),
}));
writeFileSync(join(distRoot, 'assets/search.json'), JSON.stringify(search));
for (const [index, page] of pages.entries()) {
  const rootPrefix = rootPrefixFor(page.outRel);
  const isHome = page.rel === 'README.md';
  const prev = pages[index - 1];
  const next = pages[index + 1];
  const pager = `${prev ? `<a href="${rootPrefix}${rootHref(prev.rel)}"><small>上一页</small><strong><span aria-hidden="true">←</span> ${esc(prev.label)}</strong></a>` : '<span></span>'}${next ? `<a href="${rootPrefix}${rootHref(next.rel)}"><small>下一页</small><strong>${esc(next.label)} <span aria-hidden="true">→</span></strong></a>` : '<span></span>'}`;
  const toc = isHome ? [] : page.headings.filter((heading) => heading.level === 2 || heading.level === 3);
  const tocHtml = toc.length === 0 ? '' : `<aside class="book-toc" aria-label="本页目录"><div class="book-toc-title">On this page</div><ul>${toc.map((heading) => `<li class="toc-depth-${heading.level}"><a href="#${heading.id}">${esc(heading.text)}</a></li>`).join('')}</ul></aside>`;
  const kicker = isHome ? '' : `<div class="book-page-kicker">${esc(page.section || 'Manual')} <span>/</span> ${esc(page.label)}</div>`;
  const ariaCurrent = (when) => (when ? ' aria-current="page"' : '');
  const html = `<!doctype html>
<html lang="zh-CN" data-root="${rootPrefix}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#05070f">
  <meta name="description" content="DIU 交互卡片插件、DSH、Harness Studio 与幼儿园案例使用手册">
  <title>${esc(page.title)} · DIU 手册</title>
  <link rel="stylesheet" href="${rootPrefix}assets/iui-theme.css">
  <link rel="stylesheet" href="${rootPrefix}assets/book.css">
</head>
<body class="book-page ${isHome ? 'book-home-main' : ''}" data-page="${isHome ? 'home' : page.rel.startsWith('components/') ? 'component' : 'guide'}">
  <a class="book-skip" href="#main">跳到正文</a>
  <div class="book-ambient-spot" aria-hidden="true"></div>
  <header class="book-topbar">
    <div class="book-topbar-inner">
      <button type="button" class="book-nav-toggle" id="book-nav-toggle" aria-expanded="false" aria-controls="book-sidebar">目录</button>
      <a class="book-brand" href="${rootPrefix}${rootHref('README.md')}" aria-label="DIU 手册首页">
        <span class="book-brand-mark" aria-hidden="true"></span>
        <span class="book-brand-copy"><span class="book-brand-name">DIU</span><span class="book-brand-sub">Interactive UI</span></span>
        <span class="book-version">v0.1.1</span>
      </a>
      <nav class="book-topnav" aria-label="快捷导航">
        <a href="${rootPrefix}${rootHref('README.md')}"${ariaCurrent(isHome)}>手册</a>
        <a href="${rootPrefix}${rootHref('components/Choice.md')}"${ariaCurrent(page.rel.startsWith('components/'))}>组件</a>
        <a href="${rootPrefix}${rootHref('dsh.md')}"${ariaCurrent(page.rel === 'dsh.md')}>DSH</a>
        <a href="${rootPrefix}${rootHref('studio.md')}"${ariaCurrent(page.rel === 'studio.md')}>Studio</a>
      </nav>
      <div class="book-search-wrap">
        <input class="book-search" id="book-search" type="search" placeholder="搜索手册、组件…" aria-label="搜索手册" autocomplete="off">
        <span class="book-search-hint" aria-hidden="true">/</span>
        <div class="book-search-results" id="book-search-results"></div>
      </div>
      <a class="book-repo" href="https://github.com/michaelChe956/dsh-interactive-ui" rel="noreferrer">GitHub <span aria-hidden="true">↗</span></a>
    </div>
    <div class="book-progress" aria-hidden="true"><div class="book-progress-bar" id="book-progress-bar"></div></div>
  </header>
  <div class="book-layout">
    <aside class="book-sidebar" id="book-sidebar">
      <div class="book-sidebar-head"><span class="book-sidebar-title">Manual</span><span class="book-sidebar-count">${pages.length} pages</span></div>
      <nav aria-label="手册目录">${sidebarFor(page.rel)}</nav>
      <div class="book-sidebar-foot"><strong>DIU · v0.1.1</strong>Declarative surface for agents.<br>Build once, render everywhere.</div>
    </aside>
    <main class="book-main" id="main">
      <div class="book-main-inner${tocHtml ? '' : ' book-main-inner--solo'}">
        <article class="book-content${isHome ? ' book-home' : ''}">${kicker}${page.rendered}</article>
        ${tocHtml}
      </div>
      <nav class="book-pager" aria-label="上一页和下一页">${pager}</nav>
    </main>
  </div>
  <div class="book-backdrop" id="book-backdrop" aria-hidden="true"></div>
  <script type="module" src="${rootPrefix}assets/book.js"></script>
</body>
</html>`;
  const output = join(distRoot, page.outRel);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, html, { mode: 0o644 });
}
makeReadable(distRoot);
console.log(`静态阅读站已生成：${distRoot}`);
