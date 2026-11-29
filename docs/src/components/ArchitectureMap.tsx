/**
 * The platform's architecture as a fixed diagram (React Flow, laid out by
 * hand in architecture/model.ts) with six flows to step through. Selecting a
 * part opens what it is, where its code lives at the built commit, the config
 * that shapes it and its recent commits (src/generated/architecture.json).
 */
import {
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  type Edge,
  type EdgeProps,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewportStore,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import generated from '../generated/architecture.json';
import {
  type ArchitectureData,
  type ArchNode,
  EDGES,
  edgeId,
  FLOWS,
  type Flow,
  NODE_HEIGHT,
  NODE_WIDTH,
  NODES,
  type NodeId,
} from './architecture/model.ts';
import { Inline, RepoPath } from './inline.tsx';
import { BLOCKS, blockUrl, configUrl, DESIGN_SECTIONS, designUrl, platformConfigUrl } from './site-links.ts';
import { usePrefersReducedMotion } from './use-reduced-motion.ts';
import './ui.css';
import './ArchitectureMap.css';

const data = generated as unknown as ArchitectureData;
const NODE_BY_ID = new Map(NODES.map((n) => [n.id, n]));
const node = (id: NodeId) => NODE_BY_ID.get(id)!;

// ---------------------------------------------------------------------------
// Geometry. Positions are centers; every edge is a straight segment between
// the two parts' borders, or a vertical drop into a wide part below.

interface Point {
  readonly x: number;
  readonly y: number;
}
interface Box extends Point {
  readonly w: number;
  readonly h: number;
}

const GAP = 4;
const boxOf = (n: ArchNode): Box => ({ x: n.x, y: n.y, w: n.width ?? NODE_WIDTH, h: NODE_HEIGHT });
const isWide = (b: Box) => b.w > NODE_WIDTH;
const spans = (wide: Box, x: number) => x > wide.x - wide.w / 2 && x < wide.x + wide.w / 2;

/** Where the ray from `b`'s center toward `p` leaves `b`. */
function border(b: Box, p: Point): Point {
  const dx = p.x - b.x;
  const dy = p.y - b.y;
  if (dx === 0 && dy === 0) return b;
  const s = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity);
  return { x: b.x + dx * s, y: b.y + dy * s };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function segment(a: Box, b: Box): [Point, Point] {
  if (isWide(b) && spans(b, a.x)) {
    const down = a.y < b.y ? 1 : -1;
    return [
      { x: a.x, y: a.y + (down * a.h) / 2 },
      { x: a.x, y: b.y - (down * b.h) / 2 },
    ];
  }
  if (isWide(a) && spans(a, b.x)) return segment(b, a).toReversed() as [Point, Point];
  if (isWide(a) || isWide(b)) {
    const [wide, other] = isWide(a) ? [a, b] : [b, a];
    const near = {
      x: clamp(other.x, wide.x - wide.w / 2, wide.x + wide.w / 2),
      y: clamp(other.y, wide.y - wide.h / 2, wide.y + wide.h / 2),
    };
    const far = border(other, near);
    return isWide(a) ? [near, far] : [far, near];
  }
  return [border(a, b), border(b, a)];
}

/** The segment from `from` to `to`, pulled back from both borders. */
function geometry(from: NodeId, to: NodeId) {
  const [p, q] = segment(boxOf(node(from)), boxOf(node(to)));
  const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
  const ux = (q.x - p.x) / len;
  const uy = (q.y - p.y) / len;
  const s = { x: p.x + ux * GAP, y: p.y + uy * GAP };
  const t = { x: q.x - ux * GAP, y: q.y - uy * GAP };
  // An arrowhead whose tip sits on `t`.
  const L = 8;
  const W = 4;
  const base = { x: t.x - ux * L, y: t.y - uy * L };
  const head = `M${t.x},${t.y} L${base.x - uy * W},${base.y + ux * W} L${base.x + uy * W},${base.y - ux * W} Z`;
  return { path: `M${s.x},${s.y} L${t.x},${t.y}`, shaft: `M${s.x},${s.y} L${base.x},${base.y}`, head };
}

// ---------------------------------------------------------------------------
// State: which flow and step, which part is open.

type Emphasis = 'idle' | 'dim' | 'flow' | 'active';

interface View {
  readonly flow: Flow | undefined;
  readonly step: number;
}

function emphasis(view: View) {
  const nodes = new Map<NodeId, Emphasis>();
  const edges = new Map<string, { e: Emphasis; from?: NodeId; to?: NodeId }>();
  const { flow } = view;
  for (const n of NODES) nodes.set(n.id, flow ? 'dim' : 'idle');
  for (const [a, b] of EDGES) edges.set(edgeId(a, b), { e: flow ? 'dim' : 'idle' });
  if (!flow) return { nodes, edges };
  for (const s of flow.steps) {
    for (const id of s.nodes) nodes.set(id, 'flow');
    for (const [a, b] of s.edges) edges.set(edgeId(a, b), { e: 'flow' });
  }
  const current = flow.steps[view.step];
  for (const id of current?.nodes ?? []) nodes.set(id, 'active');
  for (const [from, to] of current?.edges ?? []) edges.set(edgeId(from, to), { e: 'active', from, to });
  return { nodes, edges };
}

// ---------------------------------------------------------------------------
// React Flow pieces.

type PartData = {
  readonly part: ArchNode;
  readonly emphasis: Emphasis;
  readonly open: boolean;
  readonly onOpen: (id: NodeId) => void;
};
type PartNode = Node<PartData, 'part'>;

function PartView({ data: d }: NodeProps<PartNode>) {
  return (
    <>
      <Handle type="target" position={Position.Top} isConnectable={false} className="am-handle" />
      <button
        type="button"
        className="am-part nodrag"
        data-part={d.part.id}
        data-emphasis={d.emphasis}
        aria-pressed={d.open}
        onClick={() => d.onOpen(d.part.id)}
      >
        <span className="am-part-title">{d.part.title}</span>
        <span className="am-part-sub">{d.part.sub}</span>
      </button>
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="am-handle" />
    </>
  );
}

type LinkData = {
  readonly a: NodeId;
  readonly b: NodeId;
  readonly emphasis: Emphasis;
  readonly from?: NodeId;
};
type LinkEdge = Edge<LinkData, 'link'>;

function LinkView({ data: d }: EdgeProps<LinkEdge>) {
  if (!d) return null;
  const from = d.from ?? d.a;
  const g = geometry(from, from === d.a ? d.b : d.a);
  if (d.emphasis !== 'active') return <path className="am-link" data-emphasis={d.emphasis} d={g.path} />;
  return (
    <g className="am-link-active">
      <path className="am-link" data-emphasis="active" d={g.shaft} />
      <path className="am-link-flow" d={g.shaft} />
      <path className="am-link-head" d={g.head} />
    </g>
  );
}

const nodeTypes = { part: PartView };
const edgeTypes = { link: LinkView };

interface CanvasProps {
  readonly view: View;
  readonly open: NodeId | undefined;
  readonly onOpen: (id: NodeId) => void;
  readonly expanded: boolean;
  /** Opens the full-viewport map; absent there. */
  readonly onExpand?: () => void;
}

/** Fits the view to the current step on a narrow canvas, else to the whole map. */
function Framer({ focus, expanded }: { focus: readonly NodeId[] | undefined; expanded: boolean }) {
  const flow = useReactFlow();
  const width = useViewportStore((s) => s.width);
  const reduced = usePrefersReducedMotion();
  const settled = useRef(false);
  const key = focus?.join(',') ?? '';
  const narrow = width < 560;

  useEffect(() => {
    // Nodes have fixed sizes, so the view can fit as soon as the canvas has a width.
    if (!width) return;
    // The first fit lands at once; later ones (a step, a resize) glide unless motion is reduced.
    const duration = settled.current && !reduced ? 320 : 0;
    settled.current = true;
    // Padding is in pixels (React Flow 13).
    if (narrow && focus?.length)
      void flow.fitView({ nodes: focus.map((id) => ({ id })), padding: 28, maxZoom: 1, duration });
    else void flow.fitView({ padding: expanded ? 32 : 16, maxZoom: expanded ? 1.4 : 1, duration });
    // `focus` is keyed by its ids.
  }, [flow, width, narrow, key, expanded, reduced]);

  return null;
}

function Canvas({ view, open, onOpen, expanded, onExpand }: CanvasProps) {
  const marks = useMemo(() => emphasis(view), [view]);
  const nodes = useMemo<PartNode[]>(
    () =>
      NODES.map((part) => ({
        id: part.id,
        type: 'part',
        position: { x: part.x, y: part.y },
        width: part.width ?? NODE_WIDTH,
        height: NODE_HEIGHT,
        draggable: false,
        selectable: false,
        connectable: false,
        focusable: false,
        // React Flow lets clicks through nodes that can't be dragged or selected; these are buttons.
        style: { pointerEvents: 'all' },
        data: { part, emphasis: marks.nodes.get(part.id) ?? 'idle', open: open === part.id, onOpen },
      })),
    [marks, open, onOpen],
  );
  const edges = useMemo<LinkEdge[]>(
    () =>
      EDGES.map(([a, b]) => {
        const m = marks.edges.get(edgeId(a, b)) ?? { e: 'idle' as const };
        return {
          id: edgeId(a, b),
          source: a,
          target: b,
          type: 'link',
          focusable: false,
          selectable: false,
          zIndex: m.e === 'active' ? 1 : 0,
          data: { a, b, emphasis: m.e, ...(m.from ? { from: m.from } : {}) },
        };
      }),
    [marks],
  );
  const focus = view.flow?.steps[view.step]?.nodes;

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodeOrigin={[0.5, 0.5]}
      fitView
      fitViewOptions={{ padding: 16, maxZoom: 1 }}
      minZoom={0.25}
      maxZoom={2.5}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      panOnDrag
      panOnScroll={false}
      zoomOnScroll={expanded}
      preventScrolling={expanded}
      zoomOnPinch
      zoomOnDoubleClick={false}
      deleteKeyCode={null}
      selectionKeyCode={null}
      multiSelectionKeyCode={null}
    >
      <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
      <Controls showInteractive={false} position="top-right" aria-label="Zoom">
        {onExpand && (
          <ControlButton onClick={onExpand} aria-label="Expand the map" title="Expand">
            <ExpandIcon />
          </ControlButton>
        )}
      </Controls>
      <Framer focus={focus} expanded={expanded} />
    </ReactFlow>
  );
}

// ---------------------------------------------------------------------------
// The panel under (or beside) the map: a flow's steps, or an open part.

function FlowPicker({ flow, onPick }: { flow: Flow | undefined; onPick: (id: string | undefined) => void }) {
  return (
    <div className="pd-seg" role="group" aria-label="Flows">
      <button type="button" aria-pressed={!flow} onClick={() => onPick(undefined)}>
        Overview
      </button>
      {FLOWS.map((f) => (
        <button key={f.id} type="button" aria-pressed={flow?.id === f.id} onClick={() => onPick(f.id)}>
          {f.title}
        </button>
      ))}
    </div>
  );
}

function Steps({ flow, step, onStep }: { flow: Flow; step: number; onStep: (i: number) => void }) {
  const list = useRef<HTMLOListElement>(null);
  const last = flow.steps.length - 1;
  const shown = useRef(step);
  // Keep the current step in view as it moves (not on mount, which would scroll the page to it).
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    list.current?.querySelectorAll('li')[step]?.scrollIntoView({ block: 'nearest' });
  }, [step]);
  const go = (i: number, focus: boolean) => {
    const next = clamp(i, 0, last);
    onStep(next);
    if (focus) list.current?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLOListElement>) => {
    const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (delta) {
      e.preventDefault();
      go(step + delta, true);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      go(e.key === 'Home' ? 0 : last, true);
    }
  };
  return (
    <div className="am-steps">
      <div className="am-steps-head">
        <p className="am-flow-summary">
          <Inline text={flow.summary} />
        </p>
        <div className="am-stepper">
          <button
            type="button"
            className="pd-btn icon"
            aria-label="Previous step"
            disabled={step === 0}
            onClick={() => go(step - 1, false)}
          >
            <Chevron dir="left" />
          </button>
          <span className="am-count" aria-live="polite">
            {step + 1} / {flow.steps.length}
          </span>
          <button
            type="button"
            className="pd-btn icon"
            aria-label="Next step"
            disabled={step === last}
            onClick={() => go(step + 1, false)}
          >
            <Chevron dir="right" />
          </button>
        </div>
      </div>
      <ol ref={list} className="am-step-list" aria-label={`${flow.title} steps`} onKeyDown={onKey}>
        {flow.steps.map((s, i) => (
          <li key={i}>
            <button
              type="button"
              aria-current={i === step ? 'step' : undefined}
              tabIndex={i === step ? 0 : -1}
              onClick={() => go(i, false)}
            >
              <span className="am-step-num">{i + 1}</span>
              <span className="am-step-text">
                <Inline text={s.text} />
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Part({ id, onClose, onFlow }: { id: NodeId; onClose: () => void; onFlow: (flow: string) => void }) {
  const part = node(id);
  const extra = data.nodes[id];
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [id]);
  const flows = FLOWS.filter((f) => f.steps.some((s) => s.nodes.includes(id)));
  const reading = [
    ...part.blocks.map((b) => ({ href: blockUrl(b), label: BLOCKS[b], kind: 'Building block' })),
    ...part.design.map((s) => ({ href: designUrl(s), label: DESIGN_SECTIONS[s], kind: 'Design' })),
    ...(part.reference ?? []).map((r) => ({ ...r, kind: 'Reference' })),
  ];
  return (
    <section
      className="am-part-panel"
      aria-labelledby={headingId}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="am-part-head">
        <div>
          <h3 id={headingId} ref={heading} tabIndex={-1}>
            {part.title}
          </h3>
          <p className="am-part-kind">{part.sub}</p>
        </div>
        <button
          type="button"
          className="pd-btn quiet icon"
          aria-label={`Close ${part.title}`}
          onClick={onClose}
        >
          <Cross />
        </button>
      </header>
      <p className="am-part-summary">
        <Inline text={part.summary} />
      </p>
      <dl className="am-facts">
        <div>
          <dt>Code</dt>
          <dd>
            <ul className="am-code">
              {extra.code.map((c) => (
                <li key={c.path}>
                  <a href={c.url}>
                    <RepoPath path={c.path} />
                  </a>
                </li>
              ))}
            </ul>
          </dd>
        </div>
        {part.config.length > 0 && (
          <div>
            <dt>plat.config.ts</dt>
            <dd>
              <ul className="pd-chips">
                {part.config.map((k) => (
                  <li key={k}>
                    <a href={configUrl(k)}>{k}</a>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {part.platformConfig && part.platformConfig.length > 0 && (
          <div>
            <dt>platform.config.ts</dt>
            <dd>
              <ul className="pd-chips">
                {part.platformConfig.map((k) => (
                  <li key={k}>
                    <a href={platformConfigUrl(k)}>{k}</a>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {reading.length > 0 && (
          <div>
            <dt>Pages</dt>
            <dd>
              <ul className="am-reading">
                {reading.map((r) => (
                  <li key={r.href}>
                    <span>{r.kind}</span> <a href={r.href}>{r.label}</a>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
        {flows.length > 0 && (
          <div>
            <dt>Flows</dt>
            <dd>
              <ul className="pd-chips am-flows">
                {flows.map((f) => (
                  <li key={f.id}>
                    <button type="button" onClick={() => onFlow(f.id)}>
                      {f.title}
                    </button>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
      </dl>
      {extra.commits.length > 0 && (
        <>
          <h4 className="am-commits-title">Recent commits</h4>
          <ul className="pd-rows am-commits">
            {extra.commits.map((c) => (
              <li key={c.hash}>
                <span className="pd-date">{c.date}</span>
                <a className="pd-hash" href={c.url}>
                  {c.hash}
                </a>
                <span>{c.subject}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Panel(props: {
  view: View;
  open: NodeId | undefined;
  onStep: (i: number) => void;
  onClose: () => void;
  onFlow: (flow: string) => void;
}) {
  const { view, open } = props;
  if (open) return <Part id={open} onClose={props.onClose} onFlow={props.onFlow} />;
  if (view.flow) return <Steps key={view.flow.id} flow={view.flow} step={view.step} onStep={props.onStep} />;
  return (
    <p className="am-hint">
      Select a part for what it is, where its code lives and its recent commits, or pick a flow to step
      through it.
    </p>
  );
}

// ---------------------------------------------------------------------------

export interface ArchitectureMapProps {
  /** A flow's id (`page-view`, `api-request`, `realtime`, `job`, `deploy`, `telemetry`) to start on. */
  readonly flow?: string;
}

export default function ArchitectureMap({ flow: initialFlow }: ArchitectureMapProps) {
  const [flowId, setFlowId] = useState<string | undefined>(initialFlow);
  const [step, setStep] = useState(0);
  const [open, setOpen] = useState<NodeId | undefined>();
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  const view = useMemo<View>(() => ({ flow: FLOWS.find((f) => f.id === flowId), step }), [flowId, step]);
  const pick = useCallback((id: string | undefined) => {
    setFlowId(id);
    setStep(0);
    setOpen(undefined);
  }, []);
  const onOpen = useCallback((id: NodeId) => setOpen((cur) => (cur === id ? undefined : id)), []);
  const close = useCallback(() => {
    const was = open;
    setOpen(undefined);
    // Back to the part that opened the panel, in whichever canvas is showing.
    requestAnimationFrame(() => {
      const scope = expanded ? dialog.current : root.current;
      scope?.querySelector<HTMLButtonElement>(`[data-part="${was}"]`)?.focus();
    });
  }, [open, expanded]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (expanded && !d.open) d.showModal();
    if (!expanded && d.open) d.close();
  }, [expanded]);

  const panel = <Panel view={view} open={open} onStep={setStep} onClose={close} onFlow={pick} />;

  return (
    <div ref={root} className="pd-ui not-content am">
      <div className="am-toolbar">
        <FlowPicker flow={view.flow} onPick={pick} />
      </div>
      <div className="am-canvas" role="group" aria-label="Architecture map">
        <ReactFlowProvider>
          <Canvas
            view={view}
            open={open}
            onOpen={onOpen}
            expanded={false}
            onExpand={() => setExpanded(true)}
          />
        </ReactFlowProvider>
      </div>
      {!expanded && <div className="am-panel">{panel}</div>}

      <dialog
        ref={dialog}
        className="am-dialog not-content"
        aria-label="Architecture map"
        onClose={() => {
          setExpanded(false);
          root.current?.querySelector<HTMLButtonElement>('[aria-label="Expand the map"]')?.focus();
        }}
      >
        {expanded && (
          <div className="am-dialog-body pd-ui">
            <div className="am-toolbar">
              <FlowPicker flow={view.flow} onPick={pick} />
              <button type="button" className="pd-btn" onClick={() => setExpanded(false)}>
                <Cross />
                Close
              </button>
            </div>
            <div className="am-dialog-main">
              <div className="am-canvas" role="group" aria-label="Architecture map">
                <ReactFlowProvider>
                  <Canvas view={view} open={open} onOpen={onOpen} expanded />
                </ReactFlowProvider>
              </div>
              <div className="am-panel">{panel}</div>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={dir === 'left' ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Cross() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M4 4l8 8M12 4l-8 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
