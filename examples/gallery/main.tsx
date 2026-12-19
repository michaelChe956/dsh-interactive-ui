import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { COMPONENT_TYPES, type SurfaceSnapshot } from '@iui/protocol';
import { defaultTheme, SurfaceView, type Theme } from '@iui/react';
import { fakeController } from '@gallery/fake-controller';
import '@iui/react/theme.css';
import './gallery.css';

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
const controller = fakeController(summary);

function Gallery() {
  const [contrast, setContrast] = useState(false);
  return (
    <main className="gallery">
      <header className="gallery-header">
        <h1>交互组件图鉴</h1>
        <button type="button" aria-pressed={contrast} onClick={() => setContrast(!contrast)}>切换对比主题</button>
      </header>
      <nav aria-label="组件目录" className="gallery-directory">
        {COMPONENT_TYPES.map((type) => <a key={type} href={'#' + type}>{type}</a>)}
      </nav>
      <SurfaceView controller={controller} mode="inline" theme={contrast ? contrastTheme : defaultTheme} />
      {COMPONENT_TYPES.map((type) => (
        <section key={type} id={type} aria-labelledby={'title-' + type} className="gallery-section">
          <h2 id={'title-' + type}>{type}</h2>
          <p>未实现</p>
        </section>
      ))}
    </main>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('找不到图鉴挂载点');
createRoot(root).render(<Gallery />);
