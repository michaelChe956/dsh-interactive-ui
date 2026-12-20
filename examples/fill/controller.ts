/**
 * 草稿卡控制器：在 @iui/core 的 SurfaceController 之上只补三个转告点。
 *
 * 视图请求收起（Esc、✕、返回对话）时外壳需要知道；未改值的失焦与单项还原要按原件的显示规则
 * 转告演示提供方（E3）。门禁、保存、合并与回源仍然全部是公开控制器的行为。
 */
import { SurfaceController, type EditResult } from '@iui/core';

export class DraftController extends SurfaceController {
  /** 视图请求收起：收起不等于关闭卡片，卡片状态与差量都不变。 */
  onCloseRequest: (() => void) | null = null;
  /** 未改值的失焦：数据与计数不变，原件的字段框却会标成已改。 */
  onUnchangedBlur: ((path: string) => void) | null = null;
  /** 单项还原被受理：显示标记随之清除。 */
  onReset: ((path: string) => void) | null = null;

  override closeView(): void {
    super.closeView();
    this.onCloseRequest?.();
  }

  override edit(path: string, value: unknown): EditResult {
    const result = super.edit(path, value);
    // 输入法组合中的落盘不算失焦：此时 changed 为假只是因为文字还在组合。
    if (result.ok && !result.changed && result.reason === undefined) this.onUnchangedBlur?.(path);
    return result;
  }

  override reset(path: string): EditResult {
    const result = super.reset(path);
    if (result.ok) this.onReset?.(path);
    return result;
  }
}
