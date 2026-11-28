/**
 * A recorded session, played with rrweb's own replayer (loaded only when a
 * session has a recording), scaled to the panel, with the session's moments
 * marked on its scrubber.
 *
 * Chunks are JSON arrays of rrweb events. The replay bucket stores them with
 * `Content-Encoding: gzip`, so the browser hands them over decoded; a body
 * that still starts with gzip's magic bytes (served without that header) is
 * decompressed here. Chunks of a multi-page session sort by `seq`, and each
 * page's first chunk carries its full snapshot, which is all the replayer
 * needs to cross from one page to the next.
 */
import type { ReplayResponse } from '@ericminassian/platform-core';
import { Pause, Play, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fmtOffset } from '../../lib/analytics.ts';
import { cn, keyed } from '../../lib/utils.ts';
import { ErrorNotice, type Tone } from '../page.tsx';
import { Button } from '../ui/button.tsx';
import { Label } from '../ui/label.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';
import { Spinner } from '../ui/spinner.tsx';
import { Switch } from '../ui/switch.tsx';

type Replayer = import('@rrweb/replay').Replayer;
type Chunk = ReplayResponse['chunks'][number];
type RecordedEvent = { readonly timestamp: number; readonly type: number; readonly data?: unknown };

export interface ReplayMarker {
  /** Epoch ms. */
  readonly ts: number;
  readonly tone: Tone;
  readonly label: string;
}

/** A moment to jump to and play from; a new `nonce` jumps again to the same moment. */
export interface ReplaySeek {
  readonly ts: number;
  readonly nonce: number;
}

const MARK_COLOR: Record<Tone, string> = {
  ok: 'bg-ok-mark',
  warn: 'bg-warn-mark',
  bad: 'bg-bad-mark',
  info: 'bg-info-mark',
  muted: 'bg-subtle',
};

const SPEEDS = [1, 2, 4, 8] as const;

/** Chunks fetched at once. */
const PARALLEL = 4;

async function chunkEvents(chunk: Chunk): Promise<RecordedEvent[]> {
  const response = await fetch(chunk.url);
  if (!response.ok)
    throw new Error(`Couldn't load part ${chunk.seq} of the recording (HTTP ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const text = gzipped
    ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
    : new TextDecoder().decode(bytes);
  const events: unknown = JSON.parse(text);
  if (!Array.isArray(events)) throw new Error(`Part ${chunk.seq} of the recording isn't a list of events`);
  return events as RecordedEvent[];
}

/** Every chunk's events, in `seq` order, a few chunks at a time. */
async function loadEvents(
  chunks: readonly Chunk[],
  progress: (loaded: number) => void,
): Promise<RecordedEvent[]> {
  const ordered = chunks.toSorted((a, b) => a.seq - b.seq);
  const parts: RecordedEvent[][] = Array.from({ length: ordered.length }, () => []);
  let next = 0;
  let loaded = 0;
  const worker = async () => {
    while (next < ordered.length) {
      const i = next++;
      parts[i] = await chunkEvents(ordered[i]!);
      progress(++loaded);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, ordered.length) }, worker));
  return parts.flat().toSorted((a, b) => a.timestamp - b.timestamp);
}

type Status =
  | { readonly kind: 'loading'; readonly loaded: number }
  | { readonly kind: 'ready' }
  | { readonly kind: 'failed'; readonly error: unknown };

export function ReplayPlayer({
  chunks,
  markers,
  seek,
  onTime,
  className,
}: {
  chunks: readonly Chunk[];
  markers: readonly ReplayMarker[];
  seek?: ReplaySeek | undefined;
  /** The moment on screen (epoch ms), as it plays. */
  onTime?: (ts: number) => void;
  className?: string;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const replayer = useRef<Replayer | null>(null);
  const [status, setStatus] = useState<Status>({ kind: 'loading', loaded: 0 });
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [meta, setMeta] = useState({ start: 0, total: 0 });
  const [size, setSize] = useState({ width: 1280, height: 800 });
  const [scale, setScale] = useState(0);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [skipIdle, setSkipIdle] = useState(true);
  const onTimeRef = useRef(onTime);
  useEffect(() => {
    onTimeRef.current = onTime;
  });

  // Load the chunks and the replayer together, then build the player once.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [{ Replayer: ReplayerClass }, events] = await Promise.all([
          import('@rrweb/replay'),
          loadEvents(chunks, (loaded) => !cancelled && setStatus({ kind: 'loading', loaded })),
          import('@rrweb/replay/dist/style.css'),
        ]);
        if (cancelled || !root.current) return;
        if (events.length < 2) throw new Error('This recording is too short to play.');
        const first = events.find((e) => e.type === 4 && typeof e.data === 'object');
        const recorded = first?.data as { width?: number; height?: number } | undefined;
        if (recorded?.width && recorded.height) setSize({ width: recorded.width, height: recorded.height });
        const r = new ReplayerClass(events as never, {
          root: root.current,
          skipInactive: true,
          mouseTail: false,
          showWarning: false,
          triggerFocus: false,
        });
        r.on('resize', (d) => {
          const dim = d as { width?: number; height?: number };
          if (dim.width && dim.height) setSize({ width: dim.width, height: dim.height });
        });
        r.on('finish', () => setPlaying(false));
        const m = r.getMetaData();
        setMeta({ start: m.startTime, total: m.totalTime });
        // Draws the first frame without playing.
        r.pause(0);
        replayer.current = r;
        setStatus({ kind: 'ready' });
      } catch (error) {
        if (!cancelled) setStatus({ kind: 'failed', error });
      }
    })();
    return () => {
      cancelled = true;
      replayer.current?.destroy();
      replayer.current = null;
    };
  }, [chunks]);

  // Fit the recorded viewport into the panel's width, and at most most of the window's height.
  useEffect(() => {
    const el = viewport.current;
    if (!el) return undefined;
    const fit = () => {
      const max = Math.max(240, window.innerHeight * 0.62);
      setScale(Math.min(el.clientWidth / size.width, max / size.height, 1));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [size]);

  // While playing, follow the replayer's clock.
  useEffect(() => {
    if (!playing) return undefined;
    let frame = 0;
    let last = -1;
    const tick = () => {
      const r = replayer.current;
      if (r) {
        const t = Math.min(r.getCurrentTime(), meta.total);
        // A tenth of a second is as fine as the time and the scrubber need.
        if (Math.abs(t - last) >= 100) {
          last = t;
          setCurrent(t);
          onTimeRef.current?.(meta.start + t);
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, meta]);

  const changeSpeed = (next: (typeof SPEEDS)[number]) => {
    setSpeed(next);
    replayer.current?.setConfig({ speed: next });
  };
  const changeSkip = (next: boolean) => {
    setSkipIdle(next);
    replayer.current?.setConfig({ skipInactive: next });
  };

  const seekTo = useCallback(
    (offset: number, play: boolean) => {
      const r = replayer.current;
      if (!r) return;
      const at = Math.max(0, Math.min(offset, meta.total));
      if (play) r.play(at);
      else r.pause(at);
      setPlaying(play);
      setCurrent(at);
      onTimeRef.current?.(meta.start + at);
    },
    [meta],
  );

  const toggle = () => {
    const r = replayer.current;
    if (!r) return;
    if (playing) {
      r.pause();
      setPlaying(false);
      setCurrent(r.getCurrentTime());
    } else seekTo(current >= meta.total ? 0 : current, true);
  };

  // A moment picked on the timeline plays from there, once per pick.
  const handled = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!seek || status.kind !== 'ready' || handled.current === seek.nonce) return;
    handled.current = seek.nonce;
    seekTo(seek.ts - meta.start, true);
  }, [seek, status.kind, seekTo, meta.start]);

  const ready = status.kind === 'ready';
  const ended = ready && !playing && meta.total > 0 && current >= meta.total;
  const height = scale ? size.height * scale : undefined;

  return (
    <section
      id="replay"
      aria-label="Replay"
      className={cn('flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card', className)}
    >
      <div
        ref={viewport}
        className="relative w-full overflow-hidden bg-muted"
        style={{
          height: height ?? undefined,
          aspectRatio: height ? undefined : `${size.width} / ${size.height}`,
        }}
      >
        <div
          ref={root}
          aria-hidden
          className="absolute top-0 left-1/2 origin-top [&_iframe]:border-0 [&_iframe]:bg-white"
          style={{
            width: size.width,
            height: size.height,
            transform: `translateX(-50%) scale(${scale || 0.0001})`,
          }}
        />
        {status.kind === 'loading' && (
          <div className="absolute inset-0 grid place-items-center bg-muted">
            <div className="flex items-center gap-2.5 text-[13px] text-muted-foreground" aria-live="polite">
              <Spinner />
              Loading the recording · {status.loaded} of {chunks.length}
            </div>
          </div>
        )}
        {status.kind === 'failed' && (
          <div className="absolute inset-0 grid place-items-center bg-muted p-6">
            <ErrorNotice error={status.error} className="max-w-md" />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-3 py-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={playing ? 'Pause' : ended ? 'Replay from the start' : 'Play'}
          disabled={!ready}
          onClick={toggle}
        >
          {playing ? <Pause /> : ended ? <RotateCcw /> : <Play />}
        </Button>
        <span className="w-[5.75rem] shrink-0 font-mono text-[12px] text-muted-foreground tabular">
          {fmtOffset(current)} / {fmtOffset(meta.total)}
        </span>
        <Scrubber
          current={current}
          total={meta.total}
          start={meta.start}
          markers={markers}
          disabled={!ready}
          onSeek={(offset) => seekTo(offset, playing)}
        />
        <div className="flex items-center gap-2">
          <Select
            items={SPEEDS.map((s) => ({ value: String(s), label: `${s}×` }))}
            value={String(speed)}
            disabled={!ready}
            onValueChange={(v) => {
              const next = SPEEDS.find((x) => String(x) === v);
              if (next) changeSpeed(next);
            }}
          >
            <SelectTrigger size="sm" aria-label="Speed" className="w-16">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SPEEDS.map((s) => (
                <SelectItem key={s} value={String(s)}>
                  {s}×
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Switch
            id="replay-skip"
            size="sm"
            checked={skipIdle}
            disabled={!ready}
            onCheckedChange={changeSkip}
          />
          <Label htmlFor="replay-skip" className="font-normal whitespace-nowrap text-muted-foreground">
            Skip idle
          </Label>
        </div>
      </div>
    </section>
  );
}

/**
 * The playhead over the recording, with the session's moments marked. A
 * range input underneath takes the pointer and the keyboard (arrows step a
 * second, Page Up and Down ten); the track and marks above it are drawn.
 */
function Scrubber({
  current,
  total,
  start,
  markers,
  disabled,
  onSeek,
}: {
  current: number;
  total: number;
  start: number;
  markers: readonly ReplayMarker[];
  disabled: boolean;
  onSeek: (offset: number) => void;
}) {
  const share = total ? Math.min(1, current / total) : 0;
  const marks = keyed(markers, (m) => `${m.ts}:${m.label}`);
  return (
    <div className="group relative flex h-7 min-w-40 flex-1 items-center rounded-sm has-[input:disabled]:opacity-50 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring has-[input:focus-visible]:outline-solid">
      <div aria-hidden className="pointer-events-none relative h-1.5 w-full rounded-full bg-accent">
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-foreground/80"
          style={{ width: `${share * 100}%` }}
        />
        {total > 0 &&
          marks.map(({ key, item: m }) => {
            const x = (m.ts - start) / total;
            if (x < 0 || x > 1) return null;
            return (
              <span
                key={key}
                className={cn(
                  'absolute -top-1 h-3.5 w-0.5 -translate-x-1/2 rounded-full',
                  MARK_COLOR[m.tone],
                )}
                style={{ left: `${x * 100}%` }}
              />
            );
          })}
        <span
          className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-foreground shadow-sm transition-transform group-hover:scale-110 group-active:scale-110"
          style={{ left: `${share * 100}%` }}
        />
      </div>
      <input
        type="range"
        aria-label="Position"
        aria-valuetext={`${fmtOffset(current)} of ${fmtOffset(total)}`}
        min={0}
        max={Math.max(total, 1)}
        step={1000}
        value={Math.min(current, total)}
        disabled={disabled}
        onChange={(e) => onSeek(Number(e.currentTarget.value))}
        className="absolute inset-0 h-full w-full cursor-default opacity-0"
      />
    </div>
  );
}
