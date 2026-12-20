/**
 * 填单示例入口：对话外壳 + 卡片 + 全屏核对 + 各遮罩。
 *
 * 卡片一律经 @iui/react 的 SurfaceView 渲染，草稿由 @iui/core 的 SurfaceController 管理；
 * 对话推进、卡片数据与演示行为都来自隔离的演示提供方（provider.ts）。
 */
import {
  useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactElement, type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import { SurfaceView, type Theme } from '@iui/react';
import type { SurfaceSnapshot } from '@iui/protocol';
import '@iui/react/theme.css';
import './shell.css';
import './theme.css';
import { FLOW_NODES, QA_COPY, flowActionCopy, flowCardCopy, flowPopupSub, qaScriptOf, verdictCardState } from './data/approval.js';
import { CAPABILITY_GROUPS, FILL_SKILL_ID, type Capability } from './data/capabilities.js';
import type { ReceiptState } from './data/copy.js';
import { DraftController } from './controller.js';
import { presentationById } from './presentation.js';
import { FillDemo, readReferenceInput, type Block, type HostSegment, type Message, type Scheduler } from './provider.js';
import { createStage, readStageQuery, type StageQuery } from './stage.js';
import { useEscapeToClose } from './keyboard.js';

/** 主题只给可信类名：变量与卡片样式都在 theme.css 里。 */
const FILL_THEME: Theme = { className: 'fill-theme' };
/** 编辑后的合并保存窗口；演示里只是为了尽快把显示状态回写。 */
const DEBOUNCE_MS = 20;
const SYNCHRONOUS_SCHEDULER: Scheduler = (fn) => {
  fn();
  return () => {};
};

const rootNode = document.getElementById('root');
if (rootNode === null) throw new Error('找不到示例挂载点');
const mount: HTMLElement = rootNode;

/* ---------- 富文本与消息 ---------- */

function Rich({ segments }: { segments: readonly HostSegment[] }): ReactElement {
  return (
    <>
      {segments.map((segment, index): ReactNode => {
        if (typeof segment === 'string') return segment;
        if ('strong' in segment) return <b key={index}>{segment.strong}</b>;
        if ('code' in segment) return <span key={index} className="code">{segment.code}</span>;
        if ('br' in segment) return <br key={index} />;
        return <span key={index} className="loading" />;
      })}
    </>
  );
}

function Welcome(): ReactElement {
  return (
    <>
      你好，我是智能工作台助手。<br />
      点输入框左侧的 <b>＋</b> 挂载<b>专家 / 技能 / 连接器</b>，或直接提问。<br />
      <span style={{ fontSize: '12px', color: 'var(--mut)' }}>
        可挂载「💎 价值分析专家」或直接问"分析新增产品的推广量、订购量、销售金额"查看产品资费价值分析；分析后还可说"加上复购率指标""去掉档位维度""只看分省""恢复默认"动态调整。所有结论均为建议，执行动作需你确认。
      </span>
    </>
  );
}

const BADGE_TO_STATE: Readonly<Record<string, ReceiptState>> = { 已提交: 'submitted', 审批通过: 'pass', 已驳回: 'reject' };

/** 回执卡的展示状态：徽标文字说明审批状态，进度百分比驱动进度条宽度。 */
function receiptMeta(snapshot: SurfaceSnapshot): { state: ReceiptState; percent: number } | undefined {
  const view = snapshot.view;
  if (!('components' in view)) return undefined;
  const textOf = (id: string): string => {
    const segments = view.components?.find((component) => component.id === id)?.segments;
    if (!Array.isArray(segments)) return '';
    return segments.map((segment) => (typeof segment === 'string' ? segment : '')).join('');
  };
  const state = BADGE_TO_STATE[textOf('rd-badge')];
  const percent = /^整体进度 (\d+)%/.exec(textOf('rd-pct'))?.[1];
  return state === undefined || percent === undefined ? undefined : { state, percent: Number(percent) };
}

/* ---------- 宿主自己渲染的审批与流程卡片 ---------- */

/** 全流程进度卡（原型 flowCardHTML）：对话里的进度查询与全流程弹窗共用；弹窗里的任何操作先关弹窗回到主对话。 */
function FlowCard({ surfaceId, demo, inPopup }: {
  readonly surfaceId: string;
  readonly demo: FillDemo;
  readonly inPopup: boolean;
}): ReactElement | null {
  const view = demo.flowView(surfaceId);
  if (view === undefined) return null;
  const card = flowCardCopy(view.flow, view.flowCase, view.highlight);
  const act = (run: () => void): (() => void) => () => {
    if (inPopup) demo.closeFlowPopup();
    run();
  };
  const ops = [(): void => demo.startApproval(card.currentId), (): void => demo.openFlowPopup()];
  return (
    <div className="qf-card">
      <div className="qf-hd">
        <span className="qf-ic">🔗</span><span className="qf-t">{card.title}</span>
        <span className="qf-badge">{card.badge}</span>
      </div>
      <div className="qf-body">
        <div className="qf-title">{card.caseTitle}</div>
        <div className="qf-meta">工单 <span className="code">{card.caseId}</span> · {card.product} · {card.prov} · 发起人 {card.applicant}</div>
        <div className="qf-bar"><div className="qf-bar-in" style={{ width: `${card.percent}%` }} /></div>
        <div className="qf-pct">整体进度 {card.percent}%（完成 {card.doneCount}/{card.total} 环节）</div>
        <div className="qf-stat">
          {card.stat.map((text) => {
            const value = text.match(/\d+$/)?.[0] ?? '';
            return <span key={text}>{text.slice(0, text.length - value.length)}<b>{value}</b></span>;
          })}
        </div>
        <div className="qf-steps">
          {card.steps.map((step) => (
            <div key={step.key} className={`qf-step ${step.status}`} onClick={act(() => demo.openFlowStage(step.key))}>
              <div className="dot">{step.dot}</div>
              <div className="nm">{step.label}</div>
            </div>
          ))}
        </div>
        <div className="qf-list">
          {card.stages.map((stage) => (
            <div key={stage.key} className={`qf-stage${stage.highlighted ? ' hl' : ''}`}>
              <div className={`qf-stage-h ${stage.status}`} onClick={act(() => demo.openFlowStage(stage.key))}>
                <span>{stage.icon}</span><span>{stage.label}</span><span className="qf-stage-s">{stage.statusLabel}</span>
              </div>
              <div className="qf-stage-b">
                {stage.nodes.map((node) => (
                  <div key={node.id} className={`qf-node ${node.status}`} onClick={act(() => demo.startApproval(node.id))}>
                    <span className="d">{node.dot}</span>
                    <span className="n">{node.name}{node.parallel ? <span className="par-tag">并行</span> : null}</span>
                    <span className="t">{node.who} · {node.time}</span>
                    <span className="s">{node.statusLabel}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="qf-ops">
          {card.ops.map((op, index) => <button key={op.label} type="button" className={op.primary ? 'qf-btn pri' : 'qf-btn'} onClick={act(() => ops[index]?.())}>{op.label}</button>)}
        </div>
      </div>
      <div className="src">{card.source}</div>
    </div>
  );
}

function BlockView({ block, demo }: { block: Block; demo: FillDemo }): ReactElement | null {
  const qa = demo.getState().qa;
  switch (block.kind) {
    case 'intro': {
      const node = FLOW_NODES.find((item) => item.id === block.nodeId);
      if (node === undefined) return null;
      return (
        <div className="qf-detail">
          <div className="qf-dh"><span>{node.icon}</span><b>{node.name}</b><small>{QA_COPY.introMeta(node.owner)}</small></div>
          <div className="qf-advice"><b>{QA_COPY.introLead}</b>{block.intro.map((part, index) => (typeof part === 'string' ? part : <b key={index}>{'text' in part ? part.text : ''}</b>))}</div>
        </div>
      );
    }
    case 'qstep': {
      const script = qaScriptOf(block.nodeId);
      if (script === undefined) return null;
      // 进行中的卡片跟随草稿；已确认的卡片按原型留在对话里，照脚本默认值显示，点击不再改动任何状态。
      const draft = block.live ? qa : null;
      const card = verdictCardState(script, draft);
      return (
        <div className="qstep">
          <div className="qs-h"><div className="qs-n">2</div><div className="qs-q">{script.question}</div></div>
          <div className="qs-b">
            <div className="q-vd-t">{QA_COPY.verdictTitle}</div>
            <div className="q-opt-row">
              {card.options.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  className={`q-opt${option.rejected ? ' rej' : ''}${option.selected ? ' sel' : ''}`}
                  onClick={draft === null ? undefined : () => demo.chooseOption(option.label)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="q-vd-t" style={{ marginTop: 10 }}>{QA_COPY.opinionTitle} <i style={{ color: 'var(--red)', fontStyle: 'normal' }}>*</i></div>
            <textarea
              className="q-input"
              placeholder={QA_COPY.opinionPlaceholder}
              value={card.opinion}
              readOnly={draft === null}
              onChange={(event) => demo.setOpinion(event.target.value)}
            />
            {script.note === undefined ? null : <div className="q-person-info">{script.note}</div>}
            <div className="q-commit"><span className="tip">{card.tip}</span><button type="button" className="q-btn pri" onClick={draft === null ? undefined : () => demo.confirmVerdict()}>{card.commit}</button></div>
          </div>
        </div>
      );
    }
    case 'waiting':
      return <div className="q-wait"><i />{QA_COPY.waiting}</div>;
    case 'answered':
      return <div className="q-answered"><span className="ok">✓</span>{block.text}</div>;
    case 'flow-action': {
      const view = demo.flowView(block.surfaceId);
      if (view === undefined) return null;
      const copy = flowActionCopy(view.flow, block, view.flowCase);
      const { approve } = copy;
      const ops = [(): void => demo.intent(block.surfaceId, 'query-flow'), (): void => demo.openFlowPopup()];
      return (
        <div className="qf-card">
          <div className="qf-hd"><span className="qf-ic">{copy.icon}</span><span className="qf-t">{copy.title}</span><span className="qf-badge">{copy.badge}</span></div>
          <div className="qf-body">
            <div className="qf-title">{copy.caseTitle}</div>
            <div className="qf-meta">{copy.meta}</div>
            <div className="od-grid">{copy.cells.map(([label, value, highlight]) => <div key={label}><span>{label}</span><b className={highlight ? 'hl' : undefined}>{value}</b></div>)}</div>
            <div className="qf-bar"><div className="qf-bar-in" style={{ width: `${copy.percent}%` }} /></div>
            <div className="qf-pct">整体进度 {copy.percent}%（完成 {copy.doneCount}/{copy.total} 环节）</div>
            <div className="qf-approve" style={approve.rejected ? { borderColor: '#f0c9c9', background: '#fff1f1' } : undefined}>
              <div className="apt" style={approve.rejected ? { color: '#a12b2b' } : undefined}>{approve.text}</div>
              <div className="qf-ops">
                <button type="button" className="qf-btn pri" onClick={() => (approve.target === null ? demo.openFlowPopup() : demo.startApproval(approve.target))}>{approve.action}</button>
              </div>
            </div>
            <div className="qf-ops">
              {copy.ops.map((op, index) => <button key={op.label} type="button" className={op.primary ? 'qf-btn pri' : 'qf-btn'} onClick={ops[index]}>{op.label}</button>)}
            </div>
          </div>
          <div className="src">{copy.source}</div>
        </div>
      );
    }
    case 'flow-card':
      return <FlowCard surfaceId={block.surfaceId} demo={demo} inPopup={false} />;
    default:
      return null;
  }
}

/* ---------- 对话外壳 ---------- */

interface ShellProps {
  readonly demo: FillDemo;
}

function Topbar(): ReactElement {
  return (
    <div className="topbar">
      <div className="logo">运</div>
      <div><h1>公众运营平台</h1><div className="sub">企业公众业务统一运营入口</div></div>
      <div className="spacer" />
      <div className="entry-tabs">
        <button type="button">▦ 统一入口</button>
        <button type="button" className="on"><span className="spark">✦</span> 智能工作台</button>
      </div>
      <span className="env">演示环境</span>
      <div className="user"><div className="avatar">运</div><span>运营人员</span></div>
    </div>
  );
}

function Side(): ReactElement {
  return (
    <aside className="side">
      <div className="navgroup">工作空间</div>
      {/* 两组导航项各包一层：块级容器里相邻外边距会折叠，与原型一致（侧栏直接当弹性项时间距会翻倍）。 */}
      <div id="nav1">
        <div className="navitem" data-p="home"><span className="ic">🏠</span>工作台首页</div>
        <div className="navitem on" data-p="chat"><span className="ic">💬</span>AI 对话</div>
        <div className="navitem" data-p="todo"><span className="ic">✅</span>待办中心<span className="badge">4</span></div>
      </div>
      <div className="navgroup">AI 能力</div>
      <div id="nav2">
        <div className="navitem" data-p="kb"><span className="ic">📚</span>知识库</div>
        <div className="navitem" data-p="plug"><span className="ic">🧩</span>能力配置</div>
      </div>
      <div className="side-foot">演示数据已<b>脱敏</b>处理<br />AI 能力为<b>规则模拟</b>，非真实模型</div>
    </aside>
  );
}

/** 能力弹层：选中「智能填单」即挂载技能；与原型同一组 DOM，便于两侧用同样的真实点击。 */
function CapabilityPopup({ selected, onToggle, onClose }: {
  readonly selected: readonly string[];
  readonly onToggle: (id: string) => void;
  readonly onClose: () => void;
}): ReactElement {
  const [tab, setTab] = useState(CAPABILITY_GROUPS[0]!.tab);
  const group = CAPABILITY_GROUPS.find((item) => item.tab === tab) ?? CAPABILITY_GROUPS[0]!;
  return (
    <div className="cap-pop" id="capPop">
      <div className="tabs" id="capTabs">
        {CAPABILITY_GROUPS.map((item) => (
          <button key={item.tab} type="button" className={item.tab === tab ? 'on' : undefined} onClick={() => setTab(item.tab)}>{item.tab}</button>
        ))}
      </div>
      <div className="list" id="capList">
        {group.items.map((capability: Capability) => {
          const isSelected = selected.includes(capability.id);
          return (
            <div key={capability.id} className={`cap-opt${isSelected ? ' sel' : ''}`} onClick={() => onToggle(capability.id)}>
              <span className="ic">{capability.icon}</span>
              <span className="tx"><b>{capability.name}</b><small>{capability.description}</small></span>
              <span className="ck">{isSelected ? '✓' : ''}</span>
            </div>
          );
        })}
      </div>
      <div className="ft"><button type="button" onClick={onClose}>完成</button></div>
    </div>
  );
}

/** 消息气泡：助手与用户各一种；宽消息撑满对话列。 */
function Bubble({ role, wide, style, children, receipt }: {
  readonly role: 'ai' | 'me';
  readonly wide: boolean;
  readonly style?: CSSProperties | undefined;
  readonly receipt?: ReceiptState | undefined;
  readonly children: ReactNode;
}): ReactElement {
  const className = `msg${wide ? ' wide' : ''}`;
  return (
    <div className={`bub ${role}`}>
      <div className="av">{role === 'ai' ? '✦' : '我'}</div>
      <div className={className} style={style} data-fill-receipt={receipt}>{children}</div>
    </div>
  );
}

function Shell({ demo }: ShellProps): ReactElement {
  const state = useSyncExternalStore(demo.subscribe, demo.getState);
  const bodyRef = useRef<HTMLDivElement>(null);
  const controllers = useRef(new Map<string, DraftController>()).current;
  const fullscreenScroll = useRef<{ fields: number; side: number } | null>(null);
  const [input, setInput] = useState('');
  const [popupOpen, setPopupOpen] = useState(false);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [headCaps, setHeadCaps] = useState<readonly string[]>([]);

  const controllerFor = (surfaceId: string): DraftController => {
    const existing = controllers.get(surfaceId);
    if (existing !== undefined) return existing;
    const snapshot = demo.snapshotOf(surfaceId);
    const controller = new DraftController(demo.host, snapshot, { initialData: snapshot.data, debounceMs: DEBOUNCE_MS });
    controller.onCloseRequest = () => {
      rememberFullscreenScroll();
      demo.requestClose(surfaceId);
    };
    controller.onUnchangedBlur = (path) => demo.noteUnchangedBlur(surfaceId, path);
    controller.onReset = (path) => demo.noteReset(surfaceId, path);
    demo.attach(surfaceId, controller);
    controllers.set(surfaceId, controller);
    return controller;
  };

  /** 全屏关闭前记下两列的滚动位置；重开时原样恢复（原型保留同一 DOM，实测 900 → 900）。 */
  const rememberFullscreenScroll = (): void => {
    const root = document.querySelector('.iui-surface--fullscreen');
    if (root === null) return;
    const fields = root.querySelector('[data-iui-id="fs-form"]');
    const side = root.querySelector('[data-iui-id="fs-side"]');
    fullscreenScroll.current = {
      fields: fields instanceof HTMLElement ? fields.scrollTop : 0,
      side: side instanceof HTMLElement ? side.scrollTop : 0,
    };
  };

  const localIntent = (surfaceId: string) => (actionId: string, payload?: unknown): void => {
    if (state.fullscreen !== null) rememberFullscreenScroll();
    demo.intent(surfaceId, actionId, payload);
  };

  // 与原型 renderChatAll 相同：每次消息增减都把对话滚到底。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body !== null) body.scrollTop = body.scrollHeight;
  }, [state.scrollTick]);

  const send = (): void => {
    const question = input.trim();
    if (question === '') return;
    if (selected.length > 0) setHeadCaps((previous) => [...new Set([...previous, ...selected])]);
    demo.send(question);
    setInput('');
  };

  const toggleCapability = (id: string): void => {
    const next = selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
    setSelected(next);
    demo.setSkillMounted(next.includes(FILL_SKILL_ID));
  };

  const fullscreenId = state.fullscreen;
  const popup = demo.flowView(demo.latestReceiptId());
  // 全流程弹窗打开时按 Esc 关闭，与原型同一全局键盘行为；点遮罩与 ✕ 不变。
  useEscapeToClose(state.flowPopup, useCallback((): void => demo.closeFlowPopup(), [demo]));

  return (
    <>
      <Topbar />
      <div className="main">
        <Side />
        <main className="content" id="content">
          <section className="page on" id="page-chat">
            <div className="ph"><h2>AI 对话</h2><div className="desc">挂载专家 / 技能 / 连接器，多轮对话 · 所有建议需人工确认</div></div>
            <div className="chat-wrap">
              <div className="conv-col">
                <button type="button" className="new-chat">＋ 新建对话</button>
                <div className="conv-list" id="convList">
                  <div className="conv-grp">今天</div>
                  <div className="conv on"><span className="t">{`💬 ${state.title}`}</span><span className="x">✕</span></div>
                </div>
              </div>
              <div className="chat-col">
                <div className="chat-head">
                  <span>💬</span><span id="chatTitle">{state.title}</span>
                  <div className="cap-chips" id="headCaps">{headCaps.map((id) => <span key={id} className="cap-chip">{capabilityChip(id)}</span>)}</div>
                </div>
                <div className="chat-body" id="chatBody" ref={bodyRef}>
                  {state.messages.map((message: Message) => {
                    switch (message.kind) {
                      case 'welcome':
                        return <Bubble key={message.id} role="ai" wide={false}><Welcome /></Bubble>;
                      case 'text':
                        return <Bubble key={message.id} role="me" wide={false}>{message.text}</Bubble>;
                      case 'rich':
                        return <Bubble key={message.id} role="ai" wide={false}><Rich segments={message.segments} /></Bubble>;
                      case 'block':
                        return (
                          <Bubble key={message.id} role="ai" wide={message.wide}>
                            <BlockView block={message.block} demo={demo} />
                          </Bubble>
                        );
                      case 'card': {
                        const snapshot = state.cards.get(message.surfaceId);
                        const meta = snapshot === undefined ? undefined : receiptMeta(snapshot);
                        const cardStyle = meta === undefined ? undefined : ({ '--fill-progress': `${meta.percent}%` } as CSSProperties);
                        return (
                          <Bubble key={message.id} role="ai" wide={message.wide} style={cardStyle} receipt={meta?.state}>
                            <SurfaceView
                              controller={controllerFor(message.surfaceId)}
                              mode="inline"
                              theme={FILL_THEME}
                              onLocalIntent={localIntent(message.surfaceId)}
                            />
                          </Bubble>
                        );
                      }
                      default:
                        return null;
                    }
                  })}
                </div>
                <div className="chat-input">
                  <div className="qquick">
                    <b>试试问：</b>
                    <span onClick={() => setInput('查看广西179/229融合产品的审批进度')}>查看广西179/229融合产品的审批进度</span>
                    <span onClick={() => setInput('分析一下新增产品的推广量、订购量和销售金额')}>分析新增产品的推广量/订购量/销售金额</span>
                    <span onClick={() => setInput('加上复购率指标和渠道维度')}>加上复购率指标和渠道维度</span>
                    <span onClick={() => setInput('当前有哪些环节在处理')}>当前有哪些环节在处理</span>
                  </div>
                  <div className="sel-caps" id="selCaps">
                    {selected.map((id) => (
                      // 与原型同为「图标 名称 」一个文本节点加一个 b：文字节点划分一致，逐条比较才有意义。
                      <span key={id} className="sc">{`${capabilityChip(id)} `}<b onClick={() => toggleCapability(id)}>✕</b></span>
                    ))}
                  </div>
                  <div className="inrow">
                    <button type="button" className="addcap" title="添加能力" onClick={() => setPopupOpen((open) => !open)}>＋</button>
                    <input
                      id="chatIn"
                      placeholder="输入问题，或先点 ＋ 挂载能力"
                      value={input}
                      onChange={(event) => setInput(event.target.value)}
                      onKeyDown={(event) => { if (event.key === 'Enter') send(); }}
                    />
                    <button type="button" className="send" onClick={send}>发送</button>
                  </div>
                  {popupOpen
                    ? <CapabilityPopup selected={selected} onToggle={toggleCapability} onClose={() => setPopupOpen(false)} />
                    : null}
                </div>
              </div>
            </div>
          </section>
        </main>
      </div>
      {fullscreenId === null ? null : (
        <FullscreenCard
          surfaceId={fullscreenId}
          controller={controllerFor(fullscreenId)}
          onLocalIntent={localIntent(fullscreenId)}
          saved={fullscreenScroll.current}
        />
      )}
      {state.toast === null ? <div className="toast" id="toast" /> : <div className="toast on" id="toast">{state.toast.text}</div>}
      {/* 原型常驻的抽屉停在视口右侧之外：只有它的阴影透进页面右缘，属于对话页的可见部分。 */}
      <div className="drawer" id="drawer" />
      {state.flowPopup
        ? (
          <div className="fp-mask on" id="fpMask" onClick={(event) => { if (event.target === event.currentTarget) demo.closeFlowPopup(); }}>
            <div className="fp-box">
              <div className="fp-hd">
                <span className="ic">🔗</span><span className="t">{QA_COPY.flowPopupTitle}</span>
                <span className="sub" id="fpSub">{popup === undefined ? '' : flowPopupSub(popup.flow, popup.flowCase)}</span>
                <div className="spacer" />
                <button type="button" className="x" onClick={() => demo.closeFlowPopup()}>✕</button>
              </div>
              <div className="fp-bd" id="fpBody"><FlowCard surfaceId={demo.latestReceiptId()} demo={demo} inPopup /></div>
            </div>
          </div>
        )
        : null}
      {state.confirmResetAll === null ? null : (
        <>
          <div className="mask on" id="mask" />
          <div className="modal on" id="modal">
            <div className="mh" id="modalTitle">还原全部人工修改</div>
            <div className="mb" id="modalBody">{state.confirmResetAll.summary}</div>
            <div className="mf" id="modalFoot">
              <button type="button" className="btn" onClick={() => demo.cancelResetAll()}>取消</button>
              <button type="button" className="btn pri" onClick={() => { void demo.confirmResetAll(demo.resetAllTarget() ?? ''); }}>确认还原</button>
            </div>
          </div>
        </>
      )}
    </>
  );
}

/** 能力芯片的文字：图标加名称，作为一个整体字符串交给 React 生成单个文本节点。 */
function capabilityChip(id: string): string {
  const capability = CAPABILITY_GROUPS.flatMap((group) => group.items).find((item) => item.id === id);
  return capability === undefined ? id : `${capability.icon} ${capability.name}`;
}

/** 全屏核对：同一控制器的另一模式；打开时恢复上次的滚动位置。 */
function FullscreenCard({ surfaceId, controller, onLocalIntent, saved }: {
  readonly surfaceId: string;
  readonly controller: DraftController;
  readonly onLocalIntent: (actionId: string, payload?: unknown) => unknown;
  readonly saved: { readonly fields: number; readonly side: number } | null;
}): ReactElement {
  useLayoutEffect(() => {
    if (saved === null) return;
    const root = document.querySelector('.iui-surface--fullscreen');
    const fields = root?.querySelector('[data-iui-id="fs-form"]');
    const side = root?.querySelector('[data-iui-id="fs-side"]');
    if (fields instanceof HTMLElement) fields.scrollTop = saved.fields;
    if (side instanceof HTMLElement) side.scrollTop = saved.side;
  }, [saved]);
  return (
    <SurfaceView
      key={`fullscreen-${surfaceId}`}
      controller={controller}
      mode="fullscreen"
      theme={FILL_THEME}
      onLocalIntent={onLocalIntent}
    />
  );
}

/* ---------- 舞台：只供单元诊断 ---------- */

function mountStage(query: StageQuery): void {
  const demo = new FillDemo({ reference: readReferenceInput(), schedule: SYNCHRONOUS_SCHEDULER });
  demo.setSkillMounted(true);
  demo.send('帮我填一张审批单');
  const card = (index: number): string => {
    const cards = demo.getState().messages.filter((message) => message.kind === 'card');
    const message = cards[index];
    if (message === undefined || message.kind !== 'card') throw new Error('舞台模式下没有生成对应的卡片');
    return message.surfaceId;
  };
  let surfaceId = card(0);
  if (query.card !== 'ra') {
    demo.intent(surfaceId, `pick-${query.type}`);
    surfaceId = card(1);
  }
  if (query.card === 'rc' || query.card === 'rd') {
    demo.intent(surfaceId, 'upload-case');
    surfaceId = card(2);
  }
  if (query.card === 'rd') {
    demo.intent(surfaceId, 'submit');
    surfaceId = card(3);
  }
  const snapshot = demo.snapshotOf(surfaceId);
  const controller = new DraftController(demo.host, snapshot, { initialData: snapshot.data, debounceMs: DEBOUNCE_MS });
  demo.attach(surfaceId, controller);
  const stage = createStage(mount, { width: query.width, left: query.left, top: query.top });
  createRoot(stage.element).render(
    <SurfaceView controller={controller} mode="inline" theme={FILL_THEME} onLocalIntent={(actionId, payload) => demo.intent(surfaceId, actionId, payload)} />,
  );
  stage.element.setAttribute('data-stage-width', String(stage.contentWidth));
}

/* ---------- 启动 ---------- */

const stageQuery = readStageQuery(location.search);
if (stageQuery !== undefined) {
  mountStage(stageQuery);
} else {
  const presentation = presentationById(new URLSearchParams(location.search).get('presentation') === 'production' ? 'production' : 'demo');
  const demo = new FillDemo({ reference: readReferenceInput(), presentation });
  createRoot(mount).render(<Shell demo={demo} />);
}
