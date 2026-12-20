/**
 * 两个打包脚本共用的 esbuild 定位：取工作区根上 vite 依赖的 esbuild，不新增依赖项。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(pkgRoot, '..', '..');

/** 沿 vite 的真实位置找到它依赖的 esbuild，避免依赖提升方式的变化。 */
function loadEsbuild() {
  const requireVite = createRequire(pathToFileURL(path.join(workspace, 'node_modules', 'vite', 'package.json')));
  const requireFromVite = createRequire(requireVite.resolve('vite/package.json'));
  return requireFromVite(requireFromVite.resolve('esbuild'));
}

export const esbuild = loadEsbuild();
