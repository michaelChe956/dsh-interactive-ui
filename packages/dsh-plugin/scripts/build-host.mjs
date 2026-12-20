/**
 * 打包 Node 半侧入口：把 src/index.ts 连同 @iui/core、@iui/protocol 与本包的宿主模块打成
 * 一个 ESM 文件。这样装进独立的 DSH profile 时不需要再解析工作区里的依赖。
 * 类型声明仍由 tsc 产出；这里的产物覆盖 tsc 为 index.js 生成的逐文件输出。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { esbuild, pkgRoot } from './esbuild.mjs';

const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
const result = await esbuild.build({
  absWorkingDir: pkgRoot,
  entryPoints: [path.join(pkgRoot, 'src', 'index.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // Node 内置模块保持外置（含 node:sqlite）
  packages: 'bundle',
  logLevel: 'warning',
});
const bytes = result.outputFiles[0].contents;
await writeFile(path.join(pkgRoot, 'dist', 'index.js'), bytes);
console.log(`Node 半侧已打包：dist/index.js（${bytes.byteLength} 字节）`);
