/**
 * 信息渲染器：Text、Badge、Alert、Metric、Table、Chart。
 *
 * 展示内容一律作为文本节点输出；绑定值只读。表格的行只来自两处：未绑定时取声明里的静态行，绑定后
 * 只取外壳交付的可信页（当前恒为空），组件自己的页码换不来行。图表用 SVG 画，并附一份等价数据表。
 */
import { Fragment, useContext, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { HumanTouchedContext, Unknown, isPlainObject, type DeepReadonly, type RendererDefinition } from '../catalog.js';
import {
  EMPTY,
  PushButton,
  cx,
  displayValue,
  fieldValue,
  isCount,
  isNumber,
  isPointer,
  isText,
  optionalPick,
  optionalText,
  pick,
} from './shared.js';

// ---------- Text ----------

const TEXT_TONES = ['default', 'muted', 'strong', 'mono'] as const;

/** 富文本片段：字符串，或带 text 与 strong / code / br 标记的对象；br 可以单独出现表示换行。 */
type Segment = string | { readonly text?: string; readonly strong?: boolean; readonly code?: boolean; readonly br?: boolean };

/** 富文本片段清单；不合法时返回 null。 */
function readSegments(value: unknown): readonly Segment[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  for (const item of value) {
    if (isText(item)) {
      continue;
    }
    if (!isPlainObject(item) || (item['text'] === undefined && item['br'] !== true)) {
      return null;
    }
    if (item['text'] !== undefined && !isText(item['text'])) {
      return null;
    }
    if (['strong', 'code', 'br'].some((flag) => item[flag] !== undefined && typeof item[flag] !== 'boolean')) {
      return null;
    }
  }
  return value as Segment[];
}

function segmentNodes(segments: readonly Segment[]): ReactNode[] {
  return segments.map((segment, index): ReactNode => {
    if (isText(segment)) {
      return segment;
    }
    const text = segment.text ?? '';
    const styled: ReactNode =
      segment.strong === true ? (
        <strong key={index} className="iui-text__strong">
          {text}
        </strong>
      ) : segment.code === true ? (
        <code key={index} className="iui-text__code">
          {text}
        </code>
      ) : (
        text
      );
    return segment.br === true ? (
      <Fragment key={index}>
        <br />
        {styled}
      </Fragment>
    ) : (
      styled
    );
  });
}

export const TEXT: RendererDefinition = {
  type: 'Text',
  version: '1.0.0',
  validateProps: (props) => optionalText(props.text) && (props.segments === undefined || readSegments(props.segments) !== null) && optionalPick(props.tone, TEXT_TONES),
  render: (props, ctx) => {
    const bound = ctx.state.data.kind === 'value' ? ctx.state.data.address : undefined;
    const tone = pick(props.tone, TEXT_TONES, 'default');
    if (props.segments !== undefined) {
      return (
        <span className={cx('iui-text', `iui-text--${tone}`)} data-iui-path={bound?.path}>
          {segmentNodes(readSegments(props.segments) ?? [])}
        </span>
      );
    }
    let content = '';
    let resolved = tone;
    if (isText(props.text)) {
      content = props.text;
    } else if (bound !== undefined) {
      const value = fieldValue(bound);
      if (value === null || value === undefined) {
        content = EMPTY;
      } else {
        content = displayValue(value);
        if (resolved === 'default' && typeof value === 'object') {
          resolved = 'mono';
        }
      }
    }
    return (
      <span className={cx('iui-text', `iui-text--${resolved}`)} data-iui-path={bound?.path}>
        {content}
      </span>
    );
  },
};

// ---------- Badge / Alert / Metric ----------

const BADGE_TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'accent'] as const;
type BadgeTone = (typeof BADGE_TONES)[number];
const BADGE_GLYPH: Record<BadgeTone, string> = { neutral: '', info: 'i', success: '✓', warning: '!', danger: '×', accent: '◆' };
const BADGE_NAME: Record<BadgeTone, string> = { neutral: '', info: '提示', success: '成功', warning: '警告', danger: '错误', accent: '强调' };

export const BADGE: RendererDefinition = {
  type: 'Badge',
  version: '1.0.0',
  validateProps: (props) => optionalText(props.text) && optionalPick(props.tone, BADGE_TONES),
  render: (props) => {
    const touched = useContext(HumanTouchedContext);
    const raw = isText(props.text) ? props.text : (props.label ?? '');
    // {edited} 换成整卡当前人工修改路径数；没有上下文时保留声明原文。
    const label = touched === undefined ? raw : raw.replaceAll('{edited}', String(touched.length));
    const tone = pick(props.tone, BADGE_TONES, 'neutral');
    const name = BADGE_NAME[tone];
    return (
      <span className={cx('iui-badge', `iui-badge--${tone}`)} aria-label={name === '' || label === '' ? (label || name) : `${name}：${label}`}>
        {BADGE_GLYPH[tone] === '' ? null : (
          <span className="iui-badge__icon" aria-hidden="true">
            {BADGE_GLYPH[tone]}
          </span>
        )}
        {label}
      </span>
    );
  },
};

const ALERT_TONES = ['info', 'success', 'warning', 'danger'] as const;
type AlertTone = (typeof ALERT_TONES)[number];
const ALERT_GLYPH: Record<AlertTone, string> = { info: 'i', success: '✓', warning: '!', danger: '×' };

export const ALERT: RendererDefinition = {
  type: 'Alert',
  version: '1.0.0',
  validateProps: (props) => optionalPick(props.tone, ALERT_TONES) && optionalText(props.text),
  render: (props, ctx) => {
    const tone = pick(props.tone, ALERT_TONES, 'info');
    const title = props.label;
    const titleId = `${ctx.idPrefix}-title`;
    const urgent = tone === 'warning' || tone === 'danger';
    return (
      <div className={cx('iui-alert', `iui-alert--${tone}`)} role={urgent ? 'alert' : 'status'} aria-labelledby={title === undefined ? undefined : titleId}>
        <span className="iui-alert__icon" aria-hidden="true">
          {ALERT_GLYPH[tone]}
        </span>
        <div className="iui-alert__body">
          {title === undefined ? null : (
            <div className="iui-alert__title" id={titleId}>
              {title}
            </div>
          )}
          {isText(props.text) ? <div className="iui-alert__text">{props.text}</div> : null}
        </div>
      </div>
    );
  },
};

const TRENDS = ['up', 'down', 'flat'] as const;

export const METRIC: RendererDefinition = {
  type: 'Metric',
  version: '1.0.0',
  validateProps: (props) =>
    (props.value === undefined || isText(props.value) || isNumber(props.value)) && optionalText(props.unit) && optionalText(props.delta) && optionalPick(props.trend, TRENDS),
  render: (props, ctx) => {
    const bound = ctx.state.data.kind === 'value' ? ctx.state.data.address : undefined;
    const raw = props.value !== undefined ? props.value : bound !== undefined && bound.exists ? bound.value : undefined;
    // validateProps 已限定 value 是字符串或数字，这里只需绕开索引签名的 unknown。
    const value = raw === undefined || raw === null || raw === '' ? EMPTY : displayValue(raw as DeepReadonly);
    const trend = pick(props.trend, TRENDS, 'flat');
    return (
      <div className="iui-metric" data-iui-path={bound?.path}>
        {isText(props.label) ? <span className="iui-metric__label">{props.label}</span> : null}
        <span className="iui-metric__value">
          {value}
          {isText(props.unit) ? <span className="iui-metric__unit">{props.unit}</span> : null}
        </span>
        {isText(props.delta) ? <span className={cx('iui-metric__delta', `iui-metric__delta--${trend}`)}>{props.delta}</span> : null}
      </div>
    );
  },
};

// ---------- Table ----------

interface Row {
  readonly key: string;
  readonly cells: Readonly<Record<string, DeepReadonly>>;
}

interface Sort {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
}

const MAX_COLUMNS = 50;
const MAX_STATIC_ROWS = 1000;

function readColumns(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_COLUMNS) {
    return null;
  }
  if (!value.every((column): column is string => isText(column) && column !== '')) {
    return null;
  }
  return new Set(value).size === value.length ? value : null;
}

/** 声明里的静态行：只取声明列；行键取 rowKey 列的值，缺省或重复时补上下标。 */
function staticRows(columns: readonly string[], value: unknown, rowKey: string | undefined): readonly Row[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_STATIC_ROWS) {
    return null;
  }
  const seen = new Map<string, number>();
  const rows: Row[] = [];
  for (const [index, item] of value.entries()) {
    if (!isPlainObject(item)) {
      return null;
    }
    const cells: Record<string, DeepReadonly> = {};
    for (const column of columns) {
      cells[column] = (item[column] ?? null) as DeepReadonly;
    }
    const raw = rowKey === undefined ? undefined : item[rowKey];
    const base = isText(raw) || isNumber(raw) ? String(raw) : `row-${index}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    rows.push({ key: count === 0 ? base : `${base}-${count}`, cells });
  }
  return rows;
}

const collator = new Intl.Collator(['zh-Hans-CN', 'en'], { numeric: true, sensitivity: 'base' });

function compareCells(a: DeepReadonly, b: DeepReadonly): number {
  if (isNumber(a)) {
    return isNumber(b) ? a - b : -1;
  }
  if (isNumber(b)) {
    return 1;
  }
  return collator.compare(displayValue(a), displayValue(b));
}

const isEmptyCell = (value: DeepReadonly | undefined): boolean => value === null || value === undefined;

/** 按声明列排序；空值不参与比较、升序降序都排在最后，相等的行保持原顺序，行键随行走。 */
const sortRows = (rows: readonly Row[], sort: Sort | null): readonly Row[] => {
  if (sort === null) {
    return rows;
  }
  const sign = sort.direction === 'asc' ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const a = left.row.cells[sort.column];
      const b = right.row.cells[sort.column];
      if (isEmptyCell(a) || isEmptyCell(b)) {
        return isEmptyCell(a) && isEmptyCell(b) ? left.index - right.index : isEmptyCell(a) ? 1 : -1;
      }
      const order = compareCells(a, b);
      return order !== 0 ? order * sign : left.index - right.index;
    })
    .map((entry) => entry.row);
};

const cellText = (value: DeepReadonly | undefined): string => (value === null || value === undefined ? EMPTY : displayValue(value));

interface TableViewProps {
  readonly label: string | undefined;
  readonly columns: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly rows: readonly Row[];
  readonly pageSize: number;
  readonly sortable: readonly string[];
  readonly emptyText: string;
}

/** 表格：声明列、稳定行键、排序与翻页都是视图内的本地状态，不发意图。 */
function TableView({ label, columns, headers, rows, pageSize, sortable, emptyText }: TableViewProps): ReactElement {
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<Sort | null>(null);
  const ordered = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const pages = Math.max(1, Math.ceil(ordered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = ordered.slice(current * pageSize, (current + 1) * pageSize);
  const toggleSort = (column: string): void => {
    setSort((last) => (last?.column !== column ? { column, direction: 'asc' } : last.direction === 'asc' ? { column, direction: 'desc' } : null));
    setPage(0);
  };
  return (
    <div className="iui-table">
      <table>
        {label === undefined ? null : <caption>{label}</caption>}
        <thead>
          <tr>
            {columns.map((column) => {
              const direction = sort?.column === column ? sort.direction : undefined;
              return (
                <th
                  key={column}
                  scope="col"
                  aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : sortable.includes(column) ? 'none' : undefined}
                >
                  {sortable.includes(column) ? (
                    <button type="button" className="iui-table__sort" onClick={() => toggleSort(column)}>
                      {headers[column] ?? column}
                      <span className="iui-table__sort-mark" aria-hidden="true">
                        {direction === 'asc' ? '▲' : direction === 'desc' ? '▼' : '⇅'}
                      </span>
                    </button>
                  ) : (
                    (headers[column] ?? column)
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {visible.map((row) => (
            <tr key={row.key} data-row-key={row.key}>
              {columns.map((column) => (
                <td key={column}>{cellText(row.cells[column])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 ? <p className="iui-table__empty">{emptyText}</p> : null}
      {pages > 1 ? (
        <div className="iui-table__pager">
          <PushButton className="iui-table__page" label="上一页" disabled={current === 0} onClick={() => setPage(current - 1)} />
          <span className="iui-table__status" role="status">
            第 {current + 1} / {pages} 页，共 {rows.length} 行
          </span>
          <PushButton className="iui-table__page" label="下一页" disabled={current === pages - 1} onClick={() => setPage(current + 1)} />
        </div>
      ) : null}
    </div>
  );
}

/** 表头文字：声明了 headers 就按列取，没有的列用列名。 */
function readHeaders(columns: readonly string[], value: unknown): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (isPlainObject(value)) {
    for (const column of columns) {
      const text = value[column];
      if (isText(text)) {
        headers[column] = text;
      }
    }
  }
  return headers;
}

export const TABLE: RendererDefinition = {
  type: 'Table',
  version: '1.0.0',
  validateProps: (props) =>
    readColumns(props.columns) !== null &&
    staticRows(readColumns(props.columns) ?? [], props.rows, undefined) !== null &&
    (props.headers === undefined ||
      (isPlainObject(props.headers) && Object.values(props.headers).every(isText))) &&
    (props.rowKey === undefined || isText(props.rowKey)) &&
    (props.pageSize === undefined || isCount(props.pageSize, 1, 100)) &&
    (props.sortable === undefined || typeof props.sortable === 'boolean' || (Array.isArray(props.sortable) && props.sortable.every(isText))) &&
    optionalText(props.emptyText) &&
    (props.bind === undefined || isPointer(props.bind)),
  render: (props, ctx) => {
    const slice = ctx.state.data;
    const bound = slice.kind === 'table';
    const columns = bound ? slice.columns : (readColumns(props.columns) ?? []);
    const rows = bound ? slice.rows : (staticRows(columns, props.rows, isText(props.rowKey) ? props.rowKey : undefined) ?? []);
    const sortable = props.sortable === true ? columns : Array.isArray(props.sortable) ? props.sortable.filter(isText) : [];
    return (
      <TableView
        label={props.label}
        columns={columns}
        headers={readHeaders(columns, props.headers)}
        rows={rows}
        pageSize={isCount(props.pageSize, 1, 100) ? props.pageSize : 5}
        sortable={sortable}
        emptyText={isText(props.emptyText) ? props.emptyText : '暂无数据'}
      />
    );
  },
};

// ---------- Chart ----------

interface Series {
  readonly name: string;
  readonly values: readonly number[];
}

interface ChartData {
  readonly kind: 'bar' | 'line';
  readonly categories: readonly string[];
  readonly series: readonly Series[];
}

const PALETTE = 5;
const MAX_CATEGORIES = 60;
const MAX_SERIES = 12;

/** 图表数据：类目文字数组，加若干个与类目等长的数值系列；不合法时返回 null。 */
function readChart(value: unknown): ChartData | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const categories = value['categories'];
  const series = value['series'];
  if (
    !Array.isArray(categories) ||
    categories.length === 0 ||
    categories.length > MAX_CATEGORIES ||
    !categories.every(isText) ||
    !Array.isArray(series) ||
    series.length === 0 ||
    series.length > MAX_SERIES
  ) {
    return null;
  }
  const parsed: Series[] = [];
  for (const item of series) {
    const values = isPlainObject(item) ? item['values'] : undefined;
    if (!isPlainObject(item) || !isText(item['name']) || !Array.isArray(values) || values.length !== categories.length || !values.every(isNumber)) {
      return null;
    }
    parsed.push({ name: item['name'], values });
  }
  const kind = value['kind'] === undefined ? 'bar' : value['kind'] === 'bar' || value['kind'] === 'line' ? value['kind'] : null;
  return kind === null ? null : { kind, categories, series: parsed };
}

const WIDTH = 640;
const HEIGHT = 260;
const PAD = { top: 18, right: 12, bottom: 36, left: 48 } as const;

function formatTick(value: number): string {
  if (Math.abs(value) >= 10000) {
    return value.toExponential(0).replace('e+', 'e');
  }
  return String(Math.round(value * 100) / 100);
}

const truncate = (label: string): string => (label.length > 10 ? `${label.slice(0, 9)}…` : label);

/** SVG 图：柱状图分组并排、折线图连线加点；颜色全部来自主题变量，悬停与读屏文字在 title 里。 */
function ChartSvg({ data, titleId, descId, name }: { readonly data: ChartData; readonly titleId: string; readonly descId: string; readonly name: string }): ReactElement {
  const plotWidth = WIDTH - PAD.left - PAD.right;
  const plotHeight = HEIGHT - PAD.top - PAD.bottom;
  const all = data.series.flatMap((series) => series.values);
  const low = Math.min(0, ...all);
  const high = Math.max(0, ...all);
  const span = high - low || 1;
  const y = (value: number): number => PAD.top + plotHeight - ((value - low) / span) * plotHeight;
  const group = plotWidth / data.categories.length;
  const count = data.series.length;
  const barWidth = data.kind === 'bar' ? (group * 0.72) / count : 0;
  const center = (index: number): number => PAD.left + index * group + group / 2;
  const ticks = [low, low + span / 2, high];
  const showValues = count === 1 && data.categories.length <= 12;
  return (
    <svg className="iui-chart__svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-labelledby={`${titleId} ${descId}`}>
      <title id={titleId}>{name}</title>
      <desc id={descId}>
        {data.kind === 'bar' ? '柱状图' : '折线图'}：{data.categories.length} 个类目，{count} 个系列；等价数据表见图下方。
      </desc>
      {ticks.map((tick, index) => (
        <g key={index}>
          <line className="iui-chart__gridline" x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} />
          <text className="iui-chart__tick" x={PAD.left - 6} y={y(tick) + 4} textAnchor="end">
            {formatTick(tick)}
          </text>
        </g>
      ))}
      {data.categories.map((category, index) => (
        <text key={index} className="iui-chart__tick" x={center(index)} y={HEIGHT - 12} textAnchor="middle">
          <title>{category}</title>
          {truncate(category)}
        </text>
      ))}
      {data.kind !== 'bar'
        ? null
        : data.series.map((series, s) =>
            series.values.map((value, index) => {
              const middle = center(index) - (barWidth * count) / 2 + barWidth * s + barWidth / 2;
              const top = Math.min(y(0), y(value));
              const height = Math.abs(y(value) - y(0));
              return (
                <g key={`${s}:${index}`}>
                  <rect className={`iui-chart__bar iui-chart__bar--${s % PALETTE}`} x={middle - barWidth / 2} y={top} width={barWidth} height={height}>
                    <title>{`${data.categories[index] ?? ''}：${series.name} ${value}`}</title>
                  </rect>
                  {showValues && value !== 0 ? (
                    <text className="iui-chart__value" x={middle} y={value >= 0 ? top - 4 : top + height + 12} textAnchor="middle">
                      {formatTick(value)}
                    </text>
                  ) : null}
                </g>
              );
            }),
          )}
      {data.kind !== 'line'
        ? null
        : data.series.map((series, s) => (
            <g key={s}>
              <polyline
                className={`iui-chart__line iui-chart__line--${s % PALETTE}`}
                points={series.values.map((value, index) => `${center(index)},${y(value)}`).join(' ')}
              />
              {series.values.map((value, index) => (
                <circle
                  key={index}
                  className={`iui-chart__point iui-chart__point--${s % PALETTE}`}
                  cx={center(index)}
                  cy={y(value)}
                  r={3.5}
                >
                  <title>{`${data.categories[index] ?? ''}：${series.name} ${value}`}</title>
                </circle>
              ))}
            </g>
          ))}
    </svg>
  );
}

export const CHART: RendererDefinition = {
  type: 'Chart',
  version: '1.0.0',
  validateProps: (props) => (props.chart === undefined || readChart(props.chart) !== null) && (props.bind === undefined || isPointer(props.bind)),
  render: (props, ctx) => {
    const bound = ctx.state.data.kind === 'value' ? ctx.state.data.address : undefined;
    const source = props.chart !== undefined ? props.chart : bound !== undefined && bound.exists ? bound.value : undefined;
    const data = readChart(source);
    if (data === null) {
      return <Unknown text="无法显示的图表" />;
    }
    const titleId = `${ctx.idPrefix}-title`;
    const descId = `${ctx.idPrefix}-desc`;
    const name = isText(props.label) && props.label !== '' ? props.label : '图表';
    return (
      <div className="iui-chart" data-iui-path={bound?.path}>
        <ChartSvg data={data} titleId={titleId} descId={descId} name={name} />
        <div className="iui-chart__legend">
          {data.series.map((series, index) => (
            <span key={series.name} className="iui-chart__legend-item">
              <i className={`iui-chart__swatch iui-chart__swatch--${index % PALETTE}`} aria-hidden="true" />
              {series.name}
            </span>
          ))}
        </div>
        <details className="iui-chart__data">
          <summary className="iui-chart__summary">等价数据表</summary>
          <div className="iui-table iui-table--plain">
            <table>
              <caption>{name}（等价数据表）</caption>
              <thead>
                <tr>
                  <th scope="col">类目</th>
                  {data.series.map((series) => (
                    <th key={series.name} scope="col">
                      {series.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.categories.map((category, index) => (
                  <tr key={index}>
                    <th scope="row">{category}</th>
                    {data.series.map((series) => (
                      <td key={series.name}>{series.values[index]}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </div>
    );
  },
};

export const INFO: readonly RendererDefinition[] = [TEXT, BADGE, ALERT, METRIC, TABLE, CHART];
