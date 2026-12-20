import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigEnv, Plugin, UserConfig } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));
const examplesDir = resolve(root, 'examples') + sep;
const EXAMPLE_SOURCES: Readonly<Record<string, string>> = {
  '@iui/core': resolve(root, 'packages/core/src/index.ts'),
  '@iui/protocol': resolve(root, 'packages/protocol/src/index.ts'),
  '@iui/react': resolve(root, 'packages/react/src/index.ts'),
  '@iui/react/theme.css': resolve(root, 'packages/react/src/theme.css'),
};

/** 只为 examples/ 下的导入方把工作区包指到源码入口；各包自己的单测解析不变。 */
function iuiExamplesSource(): Plugin {
  return {
    name: 'iui-examples-source',
    enforce: 'pre',
    resolveId(source, importer) {
      const entry = EXAMPLE_SOURCES[source];
      if (entry === undefined || importer === undefined) return null;
      const from = importer.startsWith('file:') ? fileURLToPath(importer) : importer;
      return from.startsWith(examplesDir) ? entry : null;
    },
  };
}

export default async function configure({ mode }: ConfigEnv): Promise<UserConfig> {
  // 单元测试继续按各包的正常入口解析，不装载图鉴专用插件和别名。
  // 例外：examples/ 下的模块按包名用公开 API 时指到源码入口（示例目录没有自己的 node_modules）。
  if (mode === 'test') return { plugins: [iuiExamplesSource()] };

  const { default: react } = await import('@vitejs/plugin-react');
  return {
    plugins: [react()],
    resolve: {
      alias: [
        { find: /^@iui\/protocol$/, replacement: fileURLToPath(new URL('./packages/protocol/src/index.ts', import.meta.url)) },
        { find: /^@iui\/core$/, replacement: fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)) },
        { find: /^@iui\/react$/, replacement: fileURLToPath(new URL('./packages/react/src/index.ts', import.meta.url)) },
        { find: /^@iui\/react\/theme\.css$/, replacement: fileURLToPath(new URL('./packages/react/src/theme.css', import.meta.url)) },
        { find: /^@gallery\/fake-controller$/, replacement: fileURLToPath(new URL('./packages/react/test/fake-controller.ts', import.meta.url)) },
      ],
      dedupe: ['react', 'react-dom'],
    },
  };
}
