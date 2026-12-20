/**
 * 打包 Studio 受管桥接的产物。
 *
 * 把 src/studio-entry.ts 连同通道客户端、@iui/core、@iui/protocol 打成单个 Node 用的 ESM 文件，
 * 并写出带版本与内容摘要的清单：消费方按清单里的版本与 SHA-256 核对之后才复制部署。
 *
 * 两份产物同源：
 * - dist/studio/bridge.mjs：Studio 侧的受管桥接入口，部署时复制这一份；
 * - dist/studio-entry.mjs：包导出 "./studio-entry" 指向的同一入口。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { esbuild, pkgRoot } from './scripts/esbuild.mjs';

const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
const result = await esbuild.build({
  absWorkingDir: pkgRoot,
  entryPoints: [path.join(pkgRoot, 'src', 'studio-entry.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'warning',
});
const bytes = result.outputFiles[0].contents;
const sha256 = createHash('sha256').update(bytes).digest('hex');

/**
 * 写出一份产物与它的摘要清单。
 * 清单里的 artifact 是相对 dist 的路径，sha256 是这份产物的内容摘要。
 */
async function publish(artifact, manifestPath) {
  const target = path.join(pkgRoot, 'dist', artifact);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    artifact,
    bytes: bytes.byteLength,
    sha256,
  };
  await writeFile(path.join(pkgRoot, 'dist', manifestPath), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Studio 桥接产物已打包：dist/${artifact}（${manifest.bytes} 字节，sha256 ${sha256.slice(0, 16)}…）`);
}

await publish('studio/bridge.mjs', 'studio/bridge.manifest.json');
await publish('studio-entry.mjs', 'studio-entry.manifest.json');
