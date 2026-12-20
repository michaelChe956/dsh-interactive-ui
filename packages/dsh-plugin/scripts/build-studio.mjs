/**
 * 打包 Studio 受管进程入口：把 src/studio-entry.ts 连同通道客户端、@iui/core、@iui/protocol 打成
 * 一个 Node 用的 ESM 文件，并写出带版本与内容摘要的清单，供消费方核对后部署。
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { esbuild, pkgRoot } from './esbuild.mjs';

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
const artifact = 'studio-entry.mjs';
const bytes = result.outputFiles[0].contents;
await writeFile(path.join(pkgRoot, 'dist', artifact), bytes);
const manifest = {
  name: pkg.name,
  version: pkg.version,
  artifact,
  bytes: bytes.byteLength,
  sha256: createHash('sha256').update(bytes).digest('hex'),
};
await writeFile(path.join(pkgRoot, 'dist', 'studio-entry.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Studio 入口已打包：dist/${artifact}（${manifest.bytes} 字节，sha256 ${manifest.sha256.slice(0, 16)}…）`);
