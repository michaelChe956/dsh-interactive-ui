/**
 * 外壳焦点管理演示页：全屏对话框里的控件被卸载后，焦点与键盘处理仍留在对话框内。
 *
 * 这里登记的是验收用的演示渲染器，不是组件实现；图鉴目录页不加载本页。
 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SurfaceSnapshot } from '@iui/protocol';
import { SurfaceView, registerRenderer } from '@iui/react';
import { asController, FakeSurfaceController } from '@gallery/fake-controller';
import { installShellDemo } from './shell-demo.js';
import '@iui/react/theme.css';
import './gallery.css';

registerRenderer({
  type: 'TextInput',
  version: '0.0.0',
  validateProps: () => true,
  render: (props) => <label>{props.label}<input /></label>,
});

function card(status: 'open' | 'submitted'): SurfaceSnapshot {
  return {
    protocol: 'iui/1.0',
    catalog: 'base/1',
    surfaceId: 'gallery-shell',
    revision: 1,
    status,
    title: '外壳焦点演示',
    summary: '卡片变为只读或被撤权后，对话框里的输入控件会被卸载。',
    view: {
      modes: ['inline', 'fullscreen'],
      root: 'name',
      components: [{ id: 'name', type: 'TextInput', label: '姓名', bind: '/name' }],
      actions: [],
    },
    data: {},
    actions: [],
  };
}

const controller = new FakeSurfaceController(card('open'));
installShellDemo({
  readonly: () => controller.update({ snapshot: card('submitted') }),
  revoke: () => controller.update({ revoked: true }),
});

function ShellDemoPage() {
  const [open, setOpen] = useState(false);
  return (
    <main className="gallery">
      <h1>外壳焦点管理演示</h1>
      <p>全屏打开期间，下面的背景按钮不可交互。</p>
      <button id="gallery-background" type="button">
        背景按钮
      </button>
      <button type="button" onClick={() => setOpen(true)}>
        展开全屏
      </button>
      {open && <SurfaceView controller={asController(controller)} mode="fullscreen" />}
    </main>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('找不到演示页挂载点');
createRoot(root).render(<ShellDemoPage />);
