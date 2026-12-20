/**
 * 打包浏览器半侧：把 src/client/index.tsx 连同 @iui/react、@iui/core、@iui/protocol 打成一个文件，
 * 包成 DSH 模块加载器认得的形状（window.__ModuleLoader__.load）。React 一律由宿主页面提供，不打包。
 * esbuild 取自工作区根上 vite 的依赖，不新增依赖项。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(root, '..', '..');

/** 沿 vite 的真实位置找到它依赖的 esbuild，避免依赖提升方式的变化。 */
function loadEsbuild() {
  const requireVite = createRequire(pathToFileURL(path.join(workspace, 'node_modules', 'vite', 'package.json')));
  const requireFromVite = createRequire(requireVite.resolve('vite/package.json'));
  return requireFromVite(requireFromVite.resolve('esbuild'));
}

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

const esbuild = loadEsbuild();
const result = await esbuild.build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'src', 'client', 'index.tsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  // 宿主页面已经带着 React；样式当文本打进来，由入口注入文档
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  loader: { '.css': 'text' },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});
const code = result.outputFiles[0].text;
const bundle = `/* 生成文件：由 scripts/build-client.mjs 从 src/client/index.tsx 打包，勿手改。 */
window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;
${code}
    return module.exports;
  },
});
`;
await writeFile(path.join(root, 'dist', 'client.js'), bundle);
console.log(`浏览器半侧已打包：dist/client.js（${Buffer.byteLength(bundle)} 字节）`);
