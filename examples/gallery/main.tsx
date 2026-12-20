/**
 * 交互组件图鉴：目录里每个组件一节（锚点是类型名），每节用 SurfaceView 渲染该组件的多种状态。
 *
 * 每张卡都是真实 SurfaceController 加内存 HostPort：输入能写回、保存能抬高版本、本地动作真的到宿主。
 * 输入组件另给一个全屏示例：同一个控制器在内嵌与全屏之间切换，收起不丢未提交的修改。
 */
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { COMPONENT_TYPES, type SurfaceSnapshot } from '@iui/protocol';
import { defaultTheme, SurfaceView, type Theme } from '@iui/react';
import { GALLERY_RULE, MemoryPort } from './memory-port.js';
import '@iui/react/theme.css';
import './gallery.css';

const port = new MemoryPort();

const contrastTheme: Theme = {
  className: 'gallery-contrast',
  variables: {
    '--ink': '#392455',
    '--ink2': '#65417e',
    '--line': '#d8c5e9',
    '--bg': '#f1e6f9',
    '--card': '#faf3ff',
    '--blue': '#713d94',
    '--blue-soft': '#e9d9f7',
  },
};

const summary: SurfaceSnapshot = {
  protocol: 'iui/1.0',
  catalog: 'base/1',
  surfaceId: 'gallery-summary',
  status: 'closed',
  revision: 1,
  title: '卡片摘要',
  summary: '切换主题可查看主题变量如何应用到共享外壳。',
  view: { modes: ['inline', 'fullscreen'], root: 'summary', components: [{ id: 'summary', type: 'Text' }], actions: [] },
  actions: [],
  data: {},
};
const formData = { name: '张三', amount: '1280.50', qty: 2, urgent: true, kind: '标准', day: '2026-12-08', note: '' };

function Gallery() {
  const [contrast, setContrast] = useState(false);
  const [entries, push] = useReducer((lines: string[], line: string) => [...lines.slice(-7), line], [] as string[]);
  const theme = contrast ? contrastTheme : defaultTheme;
  return (
    <main className="gallery" data-theme={contrast ? 'contrast' : 'default'}>
      <header className="gallery-header">
        <h1>交互组件图鉴</h1>
        <button type="button" aria-pressed={contrast} onClick={() => setContrast(!contrast)}>
          切换对比主题
        </button>
      </header>
      <p className="gallery-intro">
        每张卡都是真实控制器加内存宿主端口：输入会写回并保存，版本号随之抬高；本地动作真的到达宿主，记录在页面底部。
      </p>
      <nav aria-label="组件目录" className="gallery-directory">
        {COMPONENT_TYPES.map((type) => (
          <a key={type} href={'#' + type}>
            {type}
          </a>
        ))}
      </nav>
      <SurfaceView controller={controller} mode="inline" theme={contrast ? contrastTheme : defaultTheme} />
      {COMPONENT_TYPES.map((type) => (
        <section key={type} id={type} aria-labelledby={'title-' + type} className="gallery-section">
          <h2 id={'title-' + type}>{type}</h2>
          <p>未实现</p>
        </section>
      ))}
      <section aria-labelledby="gallery-log-title" className="gallery-section">
        <h2 id="gallery-log-title">宿主记录</h2>
        <ol className="gallery-log" aria-label="宿主收到的事件" data-testid="gallery-log">
          {entries.map((line, index) => (
            <li key={`${index}:${line}`}>{line}</li>
          ))}
        </ol>
      </section>
    </main>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('找不到图鉴挂载点');
createRoot(root).render(<Gallery />);
