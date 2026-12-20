/**
 * @iui/dsh-plugin 公共出口。
 *
 * 原生宿主的存储与 Studio 通道客户端都在这里统一出口；插件入口（工具注册、Web 宿主装配）
 * 随 P04 落在同一条出口上。
 */
export * from './bridge.js';
export * from './host/sqlite.js';
