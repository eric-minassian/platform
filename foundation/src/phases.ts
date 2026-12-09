/**
 * The platform deploy's phases (src/deploy.ts), in the order they run. Each
 * needs what the ones before it made: the vault deploys as an app through
 * the engine on the foundation, and telemetry needs the control plane's worker.
 */
export const PHASES = ['foundation', 'control-plane', 'vault', 'telemetry'] as const;
export type Phase = (typeof PHASES)[number];

/** `--only a,b` names a subset (run in `PHASES`' order whatever order it names them in); otherwise all. */
export function parsePhases(args: readonly string[]): Phase[] {
  const i = args.indexOf('--only');
  if (i < 0) return [...PHASES];
  const wanted = (args[i + 1] ?? '').split(',').filter(Boolean);
  const unknown = wanted.filter((p) => !(PHASES as readonly string[]).includes(p));
  if (!wanted.length || unknown.length)
    throw new Error(`--only takes a comma-separated list of: ${PHASES.join(', ')}`);
  return PHASES.filter((p) => wanted.includes(p));
}
