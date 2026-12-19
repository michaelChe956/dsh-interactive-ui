import { fileURLToPath } from 'node:url';
import type { ConfigEnv, UserConfig } from 'vite';

export default async function configure({ mode }: ConfigEnv): Promise<UserConfig> {
  // 单元测试继续按各包的正常入口解析，不装载图鉴专用插件和别名。
  if (mode === 'test') return {};

  const { default: react } = await import('@vitejs/plugin-react');
  return {
    plugins: [react()],
    resolve: {
      alias: [
        { find: /^@iui\/protocol$/, replacement: fileURLToPath(new URL('./packages/protocol/src/index.ts', import.meta.url)) },
        { find: /^@iui\/react$/, replacement: fileURLToPath(new URL('./packages/react/src/index.ts', import.meta.url)) },
        { find: /^@iui\/react\/theme\.css$/, replacement: fileURLToPath(new URL('./packages/react/src/theme.css', import.meta.url)) },
        { find: /^@gallery\/fake-controller$/, replacement: fileURLToPath(new URL('./packages/react/test/fake-controller.ts', import.meta.url)) },
      ],
      dedupe: ['react', 'react-dom'],
    },
  };
}
