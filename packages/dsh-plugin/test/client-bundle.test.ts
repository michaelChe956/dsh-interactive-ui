/**
 * 浏览器半侧打包产物的物化验收：按 DSH 模块加载器的形状执行 dist/client.js，
 * 断言它向上下文登记了正文节点、三个工具视图与一份样式。产物不存在时先打包一次。
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundleFile = join(pkgRoot, 'dist', 'client.js');
const requireReact = createRequire(join(pkgRoot, '..', '..', 'package.json'));

interface Loaded {
  readonly id: string;
  readonly factory: (require: (specifier: string) => unknown) => unknown;
}

interface Registered {
  readonly definitions: { readonly kind: string }[];
  readonly slots: { readonly name: string; readonly key: string | undefined }[];
  readonly styles: string[];
  effects: number;
}

function materialize(): Registered {
  const loaded: Loaded[] = [];
  // 打包产物在自己的上下文里执行：它只看得到 window 与之后挂进去的 document
  const sandbox: { window: unknown; document?: unknown } = {
    window: {
      __ModuleLoader__: {
        load(entry: Loaded): void {
          loaded.push(entry);
        },
      },
    },
  };
  runInContext(readFileSync(bundleFile, 'utf8'), createContext(sandbox));
  expect(loaded).toHaveLength(1);
  const entry = loaded[0];
  if (entry === undefined) throw new Error('打包产物没有向模块加载器注册工厂');

  const registered: Registered = { definitions: [], slots: [], styles: [], effects: 0 };
  const style = (): { setAttribute(): void; textContent: string; remove(): void } => ({ setAttribute() {}, textContent: '', remove() {} });
  const document = {
    querySelector: () => null,
    createElement: () => style(),
    head: { append(node: { textContent: string }): void { registered.styles.push(node.textContent); } },
  };
  const ctx = {
    effect(execute: () => unknown): void {
      registered.effects += 1;
      execute();
    },
    uiConversation: {
      events: {
        register(definition: { readonly kind: string }): () => void {
          registered.definitions.push(definition);
          return () => undefined;
        },
      },
    },
    slots: {
      register(slot: { readonly name: string; readonly key?: string }): () => void {
        registered.slots.push({ name: slot.name, key: slot.key });
        return () => undefined;
      },
      inject(_name: string, callback: () => () => void): () => void {
        return callback();
      },
    },
  };
  // 宿主页面只提供 React 一族；其余模块都必须打在包里
  const provided = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']);
  const plugin = entry.factory((specifier: string) => {
    if (provided.has(specifier)) return requireReact(specifier);
    throw new Error(`打包产物向宿主要了不该要的模块：${specifier}`);
  }) as { readonly inject: readonly string[]; apply(ctx: unknown): void };
  expect(plugin.inject).toEqual(['uiConversation', 'slots']);
  // 入口注入样式时要用 document
  sandbox.document = document;
  plugin.apply(ctx as never);
  return registered;
}

describe('浏览器半侧打包产物', () => {
  beforeAll(() => {
    if (!existsSync(bundleFile)) {
      execFileSync(process.execPath, [join(pkgRoot, 'scripts', 'build-client.mjs')], { cwd: pkgRoot, stdio: 'pipe' });
    }
  }, 60_000);

  it('向模块加载器登记以包名为标识的工厂，物化后登记正文节点、三个工具视图与一份样式', () => {
    const registered = materialize();
    expect(registered.definitions.map((definition) => definition.kind)).toEqual(['iui-surface']);
    expect(registered.slots).toEqual([
      { name: 'conversation.chat.node', key: 'iui-surface' },
      { name: 'tool.call.toolview', key: 'ui_present' },
      { name: 'tool.call.toolview', key: 'ui_update' },
      { name: 'tool.call.toolview', key: 'ui_close' },
    ]);
    expect(registered.styles).toHaveLength(1);
    expect(registered.styles[0]).toContain('.iui-surface');
    // 样式、节点定义、卡片视图与三个工具视图各登记一次
    expect(registered.effects).toBe(6);
  });
});
