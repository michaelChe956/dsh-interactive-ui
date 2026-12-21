/**
 * 布局渲染器：Stack、Grid、Group、Tabs、Divider。
 *
 * 外壳把子组件渲染在根元素之后、同一个节点容器里，所以布局的根元素只是一个带类名的标记：排列、间距、
 * 边框由主题里 `.iui-node:where(:has(> .iui-stack))` 这样的规则负责。页签用序号修饰类标出当前页，
 * 主题据此只显示对应的面板。
 */
import { useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import type { RendererDefinition } from '../catalog.js';
import { cx, isCount, isText, optionalFlag, optionalPick, optionalText, type Props } from './shared.js';

/** 支持的间距档位（像素）；宿主给的数字就近取档。 */
const GAPS: readonly number[] = [0, 4, 8, 12, 16, 24];
const GRID_COLUMNS = 6;
/** 页签上限：主题为每个序号准备了一条面板显示规则。 */
const MAX_TABS = 12;

const gapClass = (base: string, gap: unknown, fallback: number): string => {
  const wanted = typeof gap === 'number' ? gap : fallback;
  const nearest = GAPS.reduce((best, step) => (Math.abs(step - wanted) < Math.abs(best - wanted) ? step : best));
  return `${base}--gap-${nearest}`;
};

const isGap = (value: unknown): boolean => value === undefined || isCount(value, 0, 64);

export const STACK: RendererDefinition = {
  type: 'Stack',
  version: '1.0.0',
  validateProps: (props) => optionalPick(props.direction, ['vertical', 'horizontal']) && isGap(props.gap) && optionalFlag(props.wrap),
  render: (props) => {
    if (props.children === undefined || props.children.length === 0) {
      return null;
    }
    return (
      <div
        className={cx(
          'iui-stack',
          props.direction === 'horizontal' && 'iui-stack--horizontal',
          gapClass('iui-stack', props.gap, 8),
          props.wrap === false && 'iui-stack--nowrap',
        )}
      >
        {isText(props.label) ? <div className="iui-stack__label">{props.label}</div> : null}
      </div>
    );
  },
};

/** 列宽权重：正数数组，长度等于列数（未声明 columns 时按数组长度）。 */
const isWidths = (value: unknown, columns: unknown): boolean => {
  if (value === undefined) {
    return true;
  }
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  const count = isCount(columns, 1, GRID_COLUMNS) ? columns : value.length;
  return value.length === count && value.every((weight) => typeof weight === 'number' && Number.isFinite(weight) && weight > 0);
};

export const GRID: RendererDefinition = {
  type: 'Grid',
  version: '1.0.0',
  validateProps: (props) =>
    (props.columns === undefined || isCount(props.columns, 1, GRID_COLUMNS)) && isGap(props.gap) && isWidths(props.widths, props.columns),
  render: (props) => {
    if (props.children === undefined || props.children.length === 0) {
      return null;
    }
    return (
      <div className={cx('iui-grid', `iui-grid--columns-${props.columns ?? 2}`, gapClass('iui-grid', props.gap, 12))}>
        {isText(props.label) ? <div className="iui-grid__label">{props.label}</div> : null}
      </div>
    );
  },
};

export const GROUP: RendererDefinition = {
  type: 'Group',
  version: '1.0.0',
  validateProps: (props) => optionalText(props.description),
  render: (props, ctx) => {
    const title = isText(props.label) && props.label !== '' ? props.label : undefined;
    const description = isText(props.description) && props.description !== '' ? props.description : undefined;
    if (title === undefined && description === undefined) {
      return <div className="iui-group" />;
    }
    const titleId = `${ctx.idPrefix}-title`;
    return (
      <div className="iui-group">
        <div className="iui-group__head">
          {title === undefined ? null : (
            <h3 className="iui-group__title" id={titleId}>
              {title}
            </h3>
          )}
          {description === undefined ? null : (
            <p className="iui-group__desc">
              {description}
            </p>
          )}
        </div>
      </div>
    );
  },
};

// ---------- 页签 ----------

export interface Tab {
  readonly id: string;
  readonly label: string;
}

/**
 * 页签清单：options 的 value 是子组件 ID、label 是页签标题，顺序即页签顺序；
 * 没有给 options 时按子组件顺序、以 ID 为标题。options 必须与子组件一一对应。
 */
export function readTabs(props: Props): readonly Tab[] | null {
  const children = props.children ?? [];
  if (props.options === undefined) {
    return children.map((id) => ({ id, label: id }));
  }
  const tabs = props.options.map((option) => ({ id: option.value, label: option.label }));
  const ids = tabs.map((tab) => tab.id);
  if (new Set(ids).size !== ids.length || ids.length !== children.length || children.some((id) => !ids.includes(id))) {
    return null;
  }
  return tabs;
}

interface TabListProps {
  readonly tabs: readonly Tab[];
  readonly active: number;
  readonly onSelect: (index: number) => void;
  readonly label: string | undefined;
  readonly idPrefix: string;
  /** 面板由本组件渲染时给出面板 ID；面板在外壳的兄弟节点上时省略。 */
  readonly panelId?: ((index: number) => string) | undefined;
}

/** 页签条：单选语义；左右方向键与首尾键切换，焦点随即移到新页签。 */
export function TabList({ tabs, active, onSelect, label, idPrefix, panelId }: TabListProps): ReactElement {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const last = tabs.length - 1;
    let next: number | null = null;
    if (event.key === 'ArrowRight') {
      next = index === last ? 0 : index + 1;
    } else if (event.key === 'ArrowLeft') {
      next = index === 0 ? last : index - 1;
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = last;
    }
    if (next === null) {
      return;
    }
    event.preventDefault();
    onSelect(next);
    // 新页签此刻还是 tabindex=-1，但可以被程序聚焦。
    buttons.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className="iui-tabs__list">
      {tabs.map((tab, index) => {
        const selected = index === active;
        return (
          <button
            key={tab.id}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${index}`}
            className="iui-tabs__tab"
            aria-selected={selected}
            aria-controls={panelId?.(index)}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

function TabsView({ tabs, label, initial }: { readonly tabs: readonly Tab[]; readonly label: string | undefined; readonly initial: number }): ReactElement {
  const [active, setActive] = useState(() => Math.min(Math.max(initial, 0), tabs.length - 1));
  const idPrefix = useId();
  return (
    <div className={`iui-tabs iui-tabs--at-${active}`}>
      <TabList tabs={tabs} active={active} onSelect={setActive} label={label} idPrefix={idPrefix} />
    </div>
  );
}

export const TABS: RendererDefinition = {
  type: 'Tabs',
  version: '1.0.0',
  validateProps: (props) => {
    const tabs = readTabs(props);
    return tabs !== null && tabs.length > 0 && tabs.length <= MAX_TABS && (props.initialTab === undefined || isCount(props.initialTab, 0, tabs.length - 1));
  },
  render: (props) => {
    const tabs = readTabs(props) ?? [];
    return <TabsView tabs={tabs} label={props.label} initial={isCount(props.initialTab, 0, tabs.length - 1) ? props.initialTab : 0} />;
  },
};

export const DIVIDER: RendererDefinition = {
  type: 'Divider',
  version: '1.0.0',
  validateProps: () => true,
  render: (props, ctx) => {
    if (isText(props.label) && props.label !== '') {
      const labelId = `${ctx.idPrefix}-label`;
      return (
        <div className="iui-divider iui-divider--label" role="separator" aria-labelledby={labelId}>
          <span className="iui-divider__label" id={labelId}>
            {props.label}
          </span>
        </div>
      );
    }
    return <hr className="iui-divider" />;
  },
};

export const LAYOUT: readonly RendererDefinition[] = [STACK, GRID, GROUP, TABS, DIVIDER];
