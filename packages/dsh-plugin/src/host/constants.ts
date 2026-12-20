/**
 * 原生宿主的常量。
 *
 * 私有 profile 的范围、内联卡的版本标识、各类时限。时限只能收紧，不能放宽。
 */
import { DEFAULT_LIMITS } from '@iui/protocol';

/** 私有 profile 的租户标识与主体标识：单人 profile 里所有通过认证的浏览器都是所有者。 */
export const NATIVE_TENANT = 'dsh-private-profile';
export const NATIVE_ACTOR = 'owner';

/** 内联卡没有业务来源：来源版本与规则版本各用一个固定值。 */
export const INLINE_SOURCE_VERSION = 'inline-1';

/** agent 动作的绑定版本：模型申请的普通对话动作都按同一份绑定准备与执行。 */
export const AGENT_BINDING_VERSION = 'iui-agent-1';

/** 预检有效期；读取时已过期就重新预检并记录，不改变卡片版本。 */
export const VALIDATION_TTL_MS = 30 * 60_000;

/** 创建命令落库后等待成功结果的上限；超过即视为未发布并清理。 */
export const PENDING_PUBLISH_TIMEOUT_MS = 10 * 60_000;

/** 单次领取并执行的 outbox 任务数上限。 */
export const OUTBOX_BATCH = 16;

/** 浏览器请求体的上限：展开快照最多 2 MiB，再留一点信封余量。 */
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024 + 64 * 1024;

/** 浏览器请求的读取与应答超时。 */
export const REQUEST_TIMEOUT_MS = 15_000;

/** 相对于宿主挂载点的路径前缀；浏览器半侧与宿主共用，两端都只依赖协议包。 */
export const API_PREFIX = '/api/interactive-ui/v1';

/** 默认的草稿有效期与只读保留期（毫秒）。 */
export const DRAFT_TTL_MS = DEFAULT_LIMITS.draftTtlMs;
