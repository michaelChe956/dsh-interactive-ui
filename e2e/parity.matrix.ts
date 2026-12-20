import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Viewport } from '../examples/fill/parity/env.js';
import type { RegionKey } from '../examples/fill/parity/reference.js';

/** 分册 §2、§7 记录的对照页几何（保留两位小数），只用于核对基座；实现不得硬编码。 */
export interface DocumentedGeometry {
  readonly width: number | null;
  readonly height: number | null;
}

/** 分册 §1 固定视口矩阵；DPR 固定为 env 的 DEVICE_SCALE_FACTOR。 */
export interface MatrixViewport extends Viewport {
  readonly label: string;
  readonly documented: Readonly<Record<RegionKey, DocumentedGeometry>>;
}

const UNRECORDED: DocumentedGeometry = { width: null, height: null };
const contentWidth = (value: number): DocumentedGeometry => ({ width: value, height: null });

export const VIEWPORTS = [
  {
    width: 1440, height: 900, label: '1440×900',
    documented: {
      'R-A': contentWidth(736.08), 'R-B': UNRECORDED, 'R-C': contentWidth(842),
      'R-C@fullscreen': { width: 1388, height: 848 }, 'R-D': contentWidth(842),
    },
  },
  {
    width: 1280, height: 800, label: '1280×800',
    documented: {
      'R-A': UNRECORDED, 'R-B': UNRECORDED, 'R-C': contentWidth(682),
      'R-C@fullscreen': { width: 1228, height: 748 }, 'R-D': UNRECORDED,
    },
  },
  {
    width: 1150, height: 800, label: '1150×800',
    documented: {
      'R-A': contentWidth(492.47), 'R-B': UNRECORDED, 'R-C': contentWidth(552),
      'R-C@fullscreen': UNRECORDED, 'R-D': UNRECORDED,
    },
  },
  {
    width: 1024, height: 768, label: '1024×768',
    documented: {
      'R-A': contentWidth(386.63), 'R-B': UNRECORDED, 'R-C': contentWidth(426),
      'R-C@fullscreen': { width: 972, height: 716 }, 'R-D': UNRECORDED,
    },
  },
] as const satisfies readonly MatrixViewport[];

/** 撑满区域内容盒的块级子节点：独立核对区域确实取自实时元素盒。 */
export const REGION_SPANS: Readonly<Record<RegionKey, string>> = {
  'R-A': '#chatBody .type-pick',
  'R-B': '#chatBody .case-hint',
  'R-C': '#chatBody .fill-card',
  'R-C@fullscreen': '#fillViewer.on .fv-hd',
  'R-D': '#chatBody .qf-card',
};

/** 手选路径的首问：不含进度、价值分析等其它意图词。 */
export const FIRST_QUESTION = '帮我填一张审批单';
/** 基座走通手选路径所点的单据类型（DOC_TPL 键）。 */
export const PICKED_TYPE = 'basic';
/** 自动识别路径的触发问句：含「叠加包」，按 DOC_TPL 键序识别为 addon（分册 §4 实测）。 */
export const AUTO_QUESTION = '新增叠加包';

/** 分册 §2 的状态矩阵；每格都是与实时 HTML 对照的必测用例。 */
export const STATES: readonly { readonly id: string; readonly name: string }[] = [
  { id: 'S1', name: '待选类型' },
  { id: 'S2', name: '已选类型（手选）' },
  { id: 'S3', name: '解析中' },
  { id: 'S4', name: '草稿就绪' },
  { id: 'S5', name: '编辑中' },
  { id: 'S6', name: '已改' },
  { id: 'S7', name: '单项还原' },
  { id: 'S8', name: '重新预检' },
  { id: 'S9', name: '全部还原' },
  { id: 'S10', name: '已提交' },
  { id: 'S11', name: '回执已通过 / 已驳回' },
];

const observations = new URL('./artifacts/parity/', import.meta.url);

/** 把简短观测写入被 git 忽略的 e2e/artifacts/parity/<name>.json 供复核；不含原件内容或截图。 */
export async function recordObservation(name: string, data: unknown): Promise<void> {
  const directory = fileURLToPath(observations);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${name}.json`), JSON.stringify(data, null, 2) + '\n', 'utf8');
}
