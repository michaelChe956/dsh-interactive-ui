/**
 * 等宽舞台：给单张卡一个与原型消息内容盒等宽的容器，只用于单元诊断。
 *
 * 独立示例与原型同视口自然排版，不人为改宽；需要单独核对一张卡时才用舞台。
 * 位置可以按原型消息内容盒的实时坐标安放：亚像素位置不同会让文字的点阵不同。
 */
export const STAGE_CLASS = 'fill-stage';

/** 可以上舞台的单张卡：四个区域各一种。 */
export type StageCard = 'ra' | 'rb' | 'rc' | 'rd';

export interface StageOptions {
  /** 原型消息内容盒的实时宽度，由对照用例在运行时读取，不硬编码。 */
  readonly width: number;
  /** 缺省与消息气泡同为白色。 */
  readonly background?: string;
  /** 固定定位的左上角：与原型消息内容盒同位时，两侧的文字点阵才可比。 */
  readonly left?: number | undefined;
  readonly top?: number | undefined;
}

export interface Stage {
  readonly element: HTMLElement;
  /** 舞台内容盒的实际宽度。 */
  readonly contentWidth: number;
}

/** 舞台沿用消息气泡的盒模型：1px 边框与 11px 14px 内边距，内容盒才是对照的区域。 */
export const STAGE_CHROME = { border: 1, paddingX: 14, paddingY: 11 } as const;

export function createStage(root: HTMLElement, options: StageOptions): Stage {
  const element = document.createElement('div');
  element.className = STAGE_CLASS;
  // box-sizing 是 border-box：宽度加上两侧的边框与内边距，内容盒恰好是给定的参考宽度。
  const extra = 2 * (STAGE_CHROME.border + STAGE_CHROME.paddingX);
  element.style.width = `${options.width + extra}px`;
  element.style.background = options.background ?? '#fff';
  if (options.left !== undefined && options.top !== undefined) {
    element.style.position = 'fixed';
    element.style.left = `${options.left - STAGE_CHROME.border - STAGE_CHROME.paddingX}px`;
    element.style.top = `${options.top - STAGE_CHROME.border - STAGE_CHROME.paddingY}px`;
  }
  root.append(element);
  const rect = element.getBoundingClientRect();
  return { element, contentWidth: rect.width - extra };
}

/** 诊断入口的地址参数：stage 是卡片类型，width 是舞台宽度，x、y 是可选的安放位置。 */
export interface StageQuery {
  readonly card: StageCard;
  readonly type: string;
  readonly width: number;
  readonly left: number | undefined;
  readonly top: number | undefined;
}

export function readStageQuery(search: string): StageQuery | undefined {
  const params = new URLSearchParams(search);
  const card = params.get('stage');
  if (card === null) return undefined;
  // 舞台宽度必须由对照用例按原型的实时内容盒给出，不设缺省值。
  const width = Number(params.get('width'));
  if (!(card === 'ra' || card === 'rb' || card === 'rc' || card === 'rd')) throw new Error(`未知的舞台卡片：${card}`);
  if (!Number.isFinite(width) || width <= 0) throw new Error('舞台入口必须用 width 指定原型消息内容盒的宽度');
  const left = Number(params.get('x'));
  const top = Number(params.get('y'));
  return {
    card,
    type: params.get('type') ?? 'basic',
    width,
    left: params.has('x') && Number.isFinite(left) ? left : undefined,
    top: params.has('y') && Number.isFinite(top) ? top : undefined,
  };
}
