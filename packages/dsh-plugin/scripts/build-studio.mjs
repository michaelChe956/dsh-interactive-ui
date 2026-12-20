/**
 * 打包脚本的入口：实现已迁到包根的 build-studio.mjs。
 * 这里保留一行委托，package.json 的 build 仍然指向本文件。
 */
await import('../build-studio.mjs');
