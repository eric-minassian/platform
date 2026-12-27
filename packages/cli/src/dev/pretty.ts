import {
  type CapturedEmail,
  isTelemetryEvent,
  type TelemetryEvent,
  type Vital,
  VITAL_SPECS,
  vitalRating,
} from '@ericminassian/platform-core';
import pc from 'picocolors';

/**
 * Human formatting for telemetry lines (`{"_p":1,...}`) printed by the SDK in
 * the local web server and worker. Non-telemetry lines pass through as-is.
 * Returns null for lines that are noise locally (spans, Lambda START/END).
 */
export function prettyLine(line: string, opts: { spans?: boolean } = {}): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (/^(START|END) RequestId:/.test(trimmed)) return null;
  if (trimmed.startsWith('REPORT RequestId:')) {
    const dur = /Duration: ([\d.]+) ms/.exec(trimmed)?.[1];
    return pc.dim(`lambda invocation ${dur ? `${Math.round(Number(dur))}ms` : 'done'}`);
  }
  // Lambda prefixes console output with "<ts>\t<requestId>\t<LEVEL>\t" in text log format.
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart === -1) return trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(jsonStart));
  } catch {
    return trimmed;
  }
  if (!isTelemetryEvent(parsed)) return trimmed;
  return formatEvent(parsed, opts);
}

export function formatEvent(e: TelemetryEvent, opts: { spans?: boolean } = {}): string | null {
  const trace = e.trace ? pc.dim(` ${e.trace.slice(0, 8)}`) : '';
  switch (e.t) {
    case 'req': {
      const color = e.status >= 500 ? pc.red : e.status >= 400 ? pc.yellow : pc.green;
      return `${pc.bold(e.method.padEnd(6))} ${e.path ?? e.route} ${color(String(e.status))} ${pc.dim(`${Math.round(e.dur)}ms`)}${e.cold ? pc.magenta(' cold') : ''}${trace}`;
    }
    case 'err': {
      const head = `${pc.red('✗')} ${pc.red(`${e.name}: ${e.message}`)}${e.route ? pc.dim(` at ${e.route}`) : ''}${e.job ? pc.dim(` in ${e.job}`) : ''}${trace}`;
      const stack = e.stack
        ?.split('\n')
        .slice(1, 4)
        .map((l) => pc.dim(`    ${l.trim()}`))
        .join('\n');
      return stack ? `${head}\n${stack}` : head;
    }
    case 'job': {
      const status = e.status === 'ok' ? pc.green('ok') : pc.red('error');
      return `${pc.cyan('job')} ${e.kind}:${e.name} ${status} ${pc.dim(`${Math.round(e.dur)}ms`)}${e.attempt && e.attempt > 1 ? pc.yellow(` attempt ${e.attempt}`) : ''}${trace}`;
    }
    case 'log': {
      const { _p, t, ts, app, stage, rev, trace: tr, span, parent, level, msg, ...fields } = e;
      const color =
        level === 'error'
          ? pc.red
          : level === 'warn'
            ? pc.yellow
            : level === 'debug'
              ? pc.dim
              : (s: string) => s;
      const extra = Object.keys(fields).length ? pc.dim(` ${JSON.stringify(fields)}`) : '';
      return `${color(level.toUpperCase().padEnd(5))} ${msg}${extra}${trace}`;
    }
    case 'metric':
      return pc.blue(`metric ${e.name}=${e.value}${e.unit ? ` ${e.unit}` : ''}`);
    // Only refusals: a line per allowed check would drown the requests.
    case 'limit':
      return e.ok ? null : pc.yellow(`rate limit ${e.name}: over`);
    case 'env': {
      const detail = e.initMs !== undefined ? ` (${Math.round(e.initMs)}ms init)` : '';
      return pc.dim(`${e.runtime} environment ${e.event}${detail}`);
    }
    case 'span':
      return opts.spans
        ? pc.dim(`  span ${e.op}${e.name ? ` ${e.name}` : ''} ${Math.round(e.dur)}ms ${e.status}`)
        : null;
    // Browser analytics: what needs a look (poor vitals, failed calls), and product events.
    case 'view':
      return poorVitals(e, ['ttfb', 'fcp'], e.route);
    case 'leave':
      return poorVitals(e, ['lcp', 'inp', 'cls'], e.route);
    case 'call': {
      const outcome = e.reason === 'http' ? String(e.status) : e.reason;
      return `${pc.red('✗')} ${pc.bold(e.method.padEnd(6))} ${e.route} ${pc.red(outcome)} ${pc.dim(`${Math.round(e.ms)}ms`)}${trace}`;
    }
    case 'track':
      return `${pc.cyan('event')} ${e.name}${e.props ? pc.dim(` ${JSON.stringify(e.props)}`) : ''}`;
    case 'exposure':
      return pc.dim(`flag ${e.flag} = ${e.variant}`);
    case 'replay':
      return null;
    // What a collection is, for the console: the code that declares it is open beside this terminal.
    case 'coll':
      return null;
    default:
      // Every type this CLI knows is handled above; one from a newer SDK prints nothing.
      e satisfies never;
      return null;
  }
}

const VITAL_NAMES: Record<Vital, string> = { lcp: 'LCP', inp: 'INP', cls: 'CLS', fcp: 'FCP', ttfb: 'TTFB' };

/** `poor LCP 4.6s (img.hero) on /board`, or null when none of `vitals` is poor. */
function poorVitals(
  e: Partial<Record<Vital, number>> & { lcpEl?: string; inpEl?: string; clsEl?: string },
  vitals: readonly Vital[],
  route: string,
): string | null {
  const els: Partial<Record<Vital, string | undefined>> = { lcp: e.lcpEl, inp: e.inpEl, cls: e.clsEl };
  const poor = vitals.flatMap((v) => {
    const value = e[v];
    if (value === undefined || vitalRating(v, value) !== 'poor') return [];
    const shown = VITAL_SPECS[v].unit === 'score' ? value.toFixed(2) : formatDuration(value);
    return [`${VITAL_NAMES[v]} ${shown}${els[v] ? pc.dim(` (${els[v]})`) : ''}`];
  });
  return poor.length ? `${pc.yellow('poor')} ${poor.join(', ')} ${pc.dim('on')} ${route}` : null;
}

/** One captured message, for the dev terminal: who it's to, its subject, and where to read it. */
export function formatMail(mail: CapturedEmail, url: string): string {
  return `to ${mail.to.join(', ')} ${pc.dim('·')} ${mail.subject} ${pc.dim(url)}`;
}

/** Prefix every line of a child process stream. */
export function prefixer(label: string, write: (s: string) => void, opts: { spans?: boolean } = {}) {
  let buf = '';
  return (chunk: Buffer | string) => {
    buf += chunk.toString();
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      const pretty = prettyLine(line, opts);
      if (pretty !== null) write(`${label} ${pretty.split('\n').join(`\n${label} `)}\n`);
      idx = buf.indexOf('\n');
    }
  };
}

/** `850ms`, `4.2s`, `3m 05s`, `2h 10m`. */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${String(Math.floor((ms % 60_000) / 1_000)).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}
