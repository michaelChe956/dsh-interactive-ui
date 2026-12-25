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
  const page = { label: linkMatch[1], rel, path: join(sourceRoot, rel) };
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
const defaultFence = md.renderer.rules.fence ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
const fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const info = token.info.trim().split(/\s+/)[0] ?? '';
  let prefix = '';
  if (info === 'json' && env.page && !env.page.demoUsed) {
    try {
      const raw = JSON.parse(token.content);
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.title === 'string' && typeof raw.summary === 'string' && raw.view !== undefined) {
        const result = validateIntent({ ...raw, kind: 'present' }, caps);
        if (result.ok && result.value.kind === 'present') {
          env.demoId = (env.demoSerial ?? 0) + 1;
          env.demoSerial = env.demoId;
          env.page.demoUsed = true;
          const demoId = `demo-${env.demoSerial}`;
          env.page.examples.push({ id: demoId, raw });
          prefix = `<div class="book-demo" data-demo-id="${demoId}"></div><script type="application/json" data-book-demo="${demoId}">${JSON.stringify(raw).replaceAll('<', '\\u003c')}</script>`;
        }
      }
    } catch (error) {
      if (info === 'json') errors.push(`${env.page.rel}: JSON 示例无法解析：${error.message}`);
    }
  }
  const rendered = defaultFence(tokens, idx, options, env, self);
  return `${prefix}<div class="book-shiki"><button type="button" class="book-copy">复制</button>${rendered}</div>`;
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
  return self.renderToken(tokens, idx, options);
};

for (const page of pages) {
  if (!existsSync(page.path)) continue;
  const content = read(page.path);
  const outRel = page.rel === 'README.md' ? 'index.html' : page.rel.replace(/\.md$/, '.html');
  const pageEnv = { rel: page.rel, path: page.path, outRel, examples: [], demoUsed: false };
  const rendered = md.render(content, { page: pageEnv });
  page.outRel = outRel;
  page.title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? page.label;
  page.rendered = rendered;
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
  url: page.outRel,
  text: read(page.path).replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]+)`/g, '$1').replace(/[#>*_|]/g, ' ').replace(/\s+/g, ' ').slice(0, 1200),
}));
writeFileSync(join(distRoot, 'assets/search.json'), JSON.stringify(search));
for (const [index, page] of pages.entries()) {
  const rootPrefix = rootPrefixFor(page.outRel);
  const prev = pages[index - 1];
  const next = pages[index + 1];
  const pager = `${prev ? `<a href="${rootPrefix}${rootHref(prev.rel)}">← ${esc(prev.label)}</a>` : '<span></span>'}${next ? `<a href="${rootPrefix}${rootHref(next.rel)}">${esc(next.label)} →</a>` : '<span></span>'}`;
  const html = `<!doctype html>
<html lang="zh-CN" data-root="${rootPrefix}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="DIU 交互卡片插件、DSH、Harness Studio 与幼儿园案例使用手册">
  <title>${esc(page.title)} · DIU 手册</title>
  <link rel="stylesheet" href="${rootPrefix}assets/iui-theme.css">
  <link rel="stylesheet" href="${rootPrefix}assets/book.css">
</head>
<body>
  <header class="book-topbar">
    <button type="button" class="book-nav-toggle" id="book-nav-toggle" aria-expanded="false" aria-controls="book-sidebar">目录</button>
    <a class="book-brand" href="${rootPrefix}${rootHref('README.md')}">DIU 手册</a>
    <div class="book-search-wrap">
      <input class="book-search" id="book-search" type="search" placeholder="搜索手册…" aria-label="搜索手册">
      <div class="book-search-results" id="book-search-results"></div>
    </div>
    <a class="book-repo" href="https://github.com/michaelChe956/dsh-interactive-ui" rel="noreferrer">GitHub ↗</a>
  </header>
  <div class="book-layout">
    <aside class="book-sidebar" id="book-sidebar"><nav aria-label="手册目录">${sidebarFor(page.rel)}</nav></aside>
    <main class="book-main">
      <article class="book-content">${page.rendered}</article>
      <nav class="book-pager" aria-label="上一页和下一页">${pager}</nav>
    </main>
  </div>
  <script type="module" src="${rootPrefix}assets/book.js"></script>
</body>
</html>`;
  const output = join(distRoot, page.outRel);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, html, { mode: 0o644 });
}
makeReadable(distRoot);
console.log(`静态阅读站已生成：${distRoot}`);
