/**
 * The platform at three zoom levels (architecture/model.ts): you and the
 * platform, the platform's parts, one stage's resources. Selecting a part
 * opens its card: what it is, the pages that go deeper, its code at the
 * built commit and its recent commits (src/generated/architecture.json). A
 * part that opens a level goes down into it; the breadcrumb and Escape come
 * back up.
 */
import { Button } from '@ericminassian/platform-control-plane/ui/button.tsx';
import { Kbd } from '@ericminassian/platform-control-plane/ui/kbd.tsx';
import { cn } from 'cn';
import { ChevronRight, Maximize2, X } from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import generated from '../../generated/architecture.json';
import {
  ALL_NODES,
  type ArchitectureData,
  type Cell,
  LEVELS,
  type Level,
  type LevelId,
  type MapNode,
} from '../architecture/model.ts';
import { Inline } from '../inline.tsx';
import { BLOCKS, blockUrl, CONCEPTS, conceptUrl, DESIGN_SECTIONS, designUrl } from '../site-links.ts';
import { CodeLinks, Commits, type PageLink, PageLinks } from './details.tsx';
import { Wires, type WireSpec } from './wires.tsx';

const data = generated as unknown as ArchitectureData;
const NODE = new Map(ALL_NODES.map((n) => [n.id, n]));
const levelOf = (id: LevelId) => LEVELS.find((l) => l.id === id)!;

// ---------------------------------------------------------------------------
// Placement: a CSS grid per level, wide from a 36rem container and narrow below.

const span = (c: Cell) => ({
  col: `${c.col} / span ${c.colSpan ?? 1}`,
  row: `${c.row} / span ${c.rowSpan ?? 1}`,
});

function cellStyle(node: MapNode): CSSProperties {
  if (!node.at) return {};
  const w = span(node.at.wide);
  const n = span(node.at.narrow);
  return { '--wc': w.col, '--wr': w.row, '--nc': n.col, '--nr': n.row } as CSSProperties;
}

// ---------------------------------------------------------------------------
// Moving focus between parts with the arrow keys, by where they sit.

const DIRECTION: Record<string, readonly [number, number]> = {
  ArrowRight: [1, 0],
  ArrowLeft: [-1, 0],
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
};

function neighbor(from: HTMLElement, all: readonly HTMLElement[], [dx, dy]: readonly [number, number]) {
  const c = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const o = c(from);
  let best: HTMLElement | undefined;
  let score = Infinity;
  for (const el of all) {
    if (el === from) continue;
    const p = c(el);
    const along = (p.x - o.x) * dx + (p.y - o.y) * dy;
    if (along <= 1) continue;
    const across = Math.abs((p.x - o.x) * dy) + Math.abs((p.y - o.y) * dx);
    const s = along + across * 2;
    if (s < score) {
      score = s;
      best = el;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------

function Part({
  node,
  selected,
  onPick,
  controls,
}: {
  node: MapNode;
  selected: boolean;
  onPick: (node: MapNode, el: HTMLElement) => void;
  controls: string;
}) {
  const first = node.names?.[0];
  return (
    <button
      type="button"
      data-node={node.id}
      aria-pressed={node.opens ? undefined : selected}
      aria-controls={node.opens ? undefined : controls}
      onClick={(e) => onPick(node, e.currentTarget)}
      className={cn(
        'group/part relative z-[1] grid w-full min-w-0 cursor-default content-center gap-0.5 rounded-lg border bg-background px-3 py-2.5 text-left shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-[border-color,background-color,box-shadow] outline-hidden select-none',
        'hover:border-border-strong hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid',
        node.outside && 'border-dashed bg-transparent shadow-none',
        node.opens && 'min-h-[4.5rem] border-border-strong pr-9',
        selected && 'border-foreground/70 bg-muted shadow-[0_0_0_1px_var(--foreground)]',
      )}
    >
      <span className="text-[13px] leading-5 font-medium">{node.title}</span>
      <span className="text-[11.5px] leading-4 text-pretty text-subtle">{node.sub}</span>
      {first && (
        <span className="mt-1 font-mono text-[11px] leading-4 break-all text-muted-foreground">
          {first[1]}
        </span>
      )}
      {node.opens && (
        <>
          <Maximize2
            aria-hidden
            className="absolute top-2.5 right-2.5 size-3.5 text-subtle transition-colors group-hover/part:text-foreground"
          />
          <span className="sr-only">, opens its parts</span>
        </>
      )}
    </button>
  );
}

function MapLevel({
  level,
  current,
  onPick,
  controls,
}: {
  level: Level;
  current: string;
  onPick: (node: MapNode, el: HTMLElement) => void;
  controls: string;
}) {
  const [wc, wr] = level.grid!.wide;
  const [nc, nr] = level.grid!.narrow;
  const wires = useMemo<WireSpec[]>(
    () =>
      level.wires.map((w) => {
        const touches = w.from === current || w.to === current;
        return { ...w, state: touches ? 'lit' : 'idle' };
      }),
    [level, current],
  );
  return (
    <div className="relative">
      <div
        className="grid [grid-template-columns:repeat(var(--n-cols),minmax(0,1fr))] [grid-template-rows:repeat(var(--n-rows),auto)] gap-x-5 gap-y-9 @xl:[grid-template-columns:repeat(var(--w-cols),minmax(0,1fr))] @xl:[grid-template-rows:repeat(var(--w-rows),auto)] @xl:gap-x-8 @xl:gap-y-12"
        style={{ '--w-cols': wc, '--w-rows': wr, '--n-cols': nc, '--n-rows': nr } as CSSProperties}
      >
        {level.nodes.map((n) => (
          <div
            key={n.id}
            className="flex min-w-0 items-center justify-center *:max-w-[11rem] [grid-column:var(--nc)] [grid-row:var(--nr)] @xl:[grid-column:var(--wc)] @xl:[grid-row:var(--wr)]"
            style={cellStyle(n)}
          >
            <Part node={n} selected={current === n.id} onPick={onPick} controls={controls} />
          </div>
        ))}
      </div>
      <Wires wires={wires} layout={level.id} />
    </div>
  );
}

function GroupLevel({
  level,
  current,
  onPick,
  controls,
}: {
  level: Level;
  current: string;
  onPick: (node: MapNode, el: HTMLElement) => void;
  controls: string;
}) {
  return (
    <div className="grid gap-3 @md:grid-cols-2 @2xl:grid-cols-3">
      {level.groups!.map((g) => (
        <section
          key={g.title}
          aria-label={g.title}
          className="grid content-start gap-1.5 rounded-xl border border-dashed p-2"
        >
          <h4 className="px-1 pt-0.5 text-[11.5px] font-medium text-subtle">{g.title}</h4>
          {g.nodes.map((id) => (
            <Part
              key={id}
              node={NODE.get(id)!}
              selected={current === id}
              onPick={onPick}
              controls={controls}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

function Card({
  node,
  id,
  closable,
  onClose,
  onOpen,
}: {
  node: MapNode;
  id: string;
  closable: boolean;
  onClose: () => void;
  /** Absent when the part opens the level already showing. */
  onOpen: (() => void) | undefined;
}) {
  const extra = data.nodes[node.id];
  const pages: PageLink[] = [
    ...node.concepts.map((c) => ({ kind: 'Concept', label: CONCEPTS[c], href: conceptUrl(c) })),
    ...node.blocks.map((b) => ({ kind: 'Build', label: BLOCKS[b], href: blockUrl(b) })),
    ...node.design.map((d) => ({ kind: 'Design', label: DESIGN_SECTIONS[d], href: designUrl(d) })),
    ...(node.reference ?? []).map((r) => ({ kind: 'Reference', ...r })),
  ];
  return (
    <section id={id} aria-label={node.title} className="arrive grid gap-4 p-4 @xl:p-5">
      <header className="flex items-start justify-between gap-3">
        <div className="grid gap-0.5">
          <h3 className="text-[15px] leading-6 font-semibold">{node.title}</h3>
          <p className="text-[12.5px] text-subtle">{node.sub}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onOpen && (
            <Button variant="outline" size="sm" onClick={onOpen}>
              <Maximize2 aria-hidden />
              Open
            </Button>
          )}
          {closable && (
            <Button variant="ghost" size="icon-sm" aria-label={`Close ${node.title}`} onClick={onClose}>
              <X aria-hidden />
            </Button>
          )}
        </div>
      </header>
      <p className="max-w-[60ch] text-[13.5px] leading-relaxed text-pretty text-muted-foreground">
        <Inline styled text={node.summary} />
      </p>
      {node.names && (
        <dl className="grid gap-x-4 gap-y-1 text-[12.5px] @md:grid-cols-[9rem_minmax(0,1fr)]">
          {node.names.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-subtle">{label}</dt>
              <dd className="mb-1.5 font-mono text-[12px] break-all @md:mb-0">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <PageLinks links={pages} />
      <div className="grid gap-4 @2xl:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] @2xl:gap-6">
        <CodeLinks links={extra?.code ?? []} label="Code" />
        <Commits rows={extra?.commits ?? []} />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------

interface Zoom {
  readonly dir: 'in' | 'out';
  /** Where the new level grows from, in px of the figure. */
  readonly origin: string;
}

export default function SystemMap() {
  const [levelId, setLevelId] = useState<LevelId>('world');
  const [selected, setSelected] = useState<string | undefined>();
  const [zoom, setZoom] = useState<Zoom | undefined>();
  const [announce, setAnnounce] = useState('');
  const stage = useRef<HTMLDivElement>(null);
  /** Which part to focus once a level has rendered. */
  const focusNext = useRef<string | undefined>(undefined);
  const cardId = useId();

  const level = levelOf(levelId);
  // A level's own card is the part that opened it; the top level's is the platform.
  const fallback = level.parent ?? 'platform';
  const current = selected ?? fallback;
  const node = NODE.get(current)!;
  const trail = LEVELS.slice(0, LEVELS.indexOf(level) + 1);

  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = undefined;
    const scope = stage.current;
    const el =
      target === 'first'
        ? scope?.querySelector<HTMLElement>('[data-node]')
        : scope?.querySelector<HTMLElement>(`[data-node="${target}"]`);
    el?.focus({ preventScroll: true });
  }, [levelId]);

  const go = useCallback(
    (to: LevelId, from?: HTMLElement) => {
      const next = levelOf(to);
      const down = LEVELS.indexOf(next) > LEVELS.indexOf(level);
      let origin = '50% 50%';
      const box = stage.current?.getBoundingClientRect();
      if (from && box) {
        const r = from.getBoundingClientRect();
        origin = `${r.left + r.width / 2 - box.left}px ${r.top + r.height / 2 - box.top}px`;
      }
      setZoom({ dir: down ? 'in' : 'out', origin });
      setSelected(undefined);
      setLevelId(to);
      // Going down, focus lands on the new level; coming up, back on the part that opened it.
      focusNext.current = down ? 'first' : (LEVELS[LEVELS.indexOf(next) + 1]?.parent ?? 'first');
      setAnnounce(`${next.crumb}: ${next.nodes.length} parts`);
    },
    [level],
  );

  const pick = useCallback(
    (n: MapNode, el: HTMLElement) => {
      if (n.opens) go(n.opens, el);
      else setSelected((cur) => (cur === n.id ? undefined : n.id));
    },
    [go],
  );

  const up = () => {
    const i = LEVELS.indexOf(level);
    if (i > 0) go(LEVELS[i - 1]!.id);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (selected) {
        e.preventDefault();
        const was = selected;
        setSelected(undefined);
        stage.current?.querySelector<HTMLElement>(`[data-node="${was}"]`)?.focus();
      } else if (level.parent) {
        e.preventDefault();
        up();
      }
      return;
    }
    const dir = DIRECTION[e.key];
    const from = e.target as HTMLElement;
    if (!dir || !from.matches('[data-node]')) return;
    const all = [...(stage.current?.querySelectorAll<HTMLElement>('[data-node]') ?? [])];
    const to = neighbor(from, all, dir);
    if (to) {
      e.preventDefault();
      to.focus();
    }
  };

  return (
    <div
      className="not-prose @container my-8 overflow-hidden rounded-xl border bg-background"
      onKeyDown={onKey}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-3 py-2">
        <nav aria-label="Zoom level">
          <ol className="flex flex-wrap items-center gap-0.5 text-[13px]">
            {trail.map((l, i) => {
              const last = i === trail.length - 1;
              return (
                <li key={l.id} className="flex items-center gap-0.5">
                  {i > 0 && <ChevronRight aria-hidden className="size-3.5 text-subtle" />}
                  <button
                    type="button"
                    aria-current={last ? 'location' : undefined}
                    disabled={last}
                    onClick={() => go(l.id)}
                    className={cn(
                      'h-7 cursor-default rounded-md px-2 whitespace-nowrap outline-hidden focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid',
                      last
                        ? 'font-medium text-foreground'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    {l.crumb}
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        <p className="hidden items-center gap-1.5 text-xs text-subtle @xl:flex">
          <Maximize2 aria-hidden className="size-3" /> opens a level
          <span aria-hidden className="mx-1">
            ·
          </span>
          <Kbd>Esc</Kbd> goes back
        </p>
      </div>

      <div
        ref={stage}
        className="overflow-hidden bg-[radial-gradient(var(--border)_1px,transparent_1px)] [background-size:16px_16px] px-3 py-8 @xl:px-6"
      >
        <div
          key={levelId}
          className={zoom ? (zoom.dir === 'in' ? 'zoom-in' : 'zoom-out') : undefined}
          style={zoom ? { transformOrigin: zoom.origin } : undefined}
        >
          {level.groups ? (
            <GroupLevel level={level} current={current} onPick={pick} controls={cardId} />
          ) : (
            <MapLevel level={level} current={current} onPick={pick} controls={cardId} />
          )}
        </div>
      </div>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>

      <div className="border-t">
        <Card
          key={node.id}
          node={node}
          id={cardId}
          closable={selected !== undefined}
          onClose={() => {
            const was = selected;
            setSelected(undefined);
            stage.current?.querySelector<HTMLElement>(`[data-node="${was}"]`)?.focus();
          }}
          onOpen={
            node.opens && node.opens !== levelId
              ? () =>
                  go(
                    node.opens!,
                    stage.current?.querySelector<HTMLElement>(`[data-node="${node.id}"]`) ?? undefined,
                  )
              : undefined
          }
        />
      </div>
    </div>
  );
}
