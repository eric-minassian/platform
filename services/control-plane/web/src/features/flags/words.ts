/**
 * A flag's changes in the few words its own history has room for, where the flag is named already:
 * `off → on for 25%`, `pinned demo@example.com`, `started an experiment`.
 */
import type { ActivityChange, ActivityEvent } from '@ericminassian/platform-core';
import { pinsSaid, type Said, splitIn, stoppedWords, variantIn } from '#domain/activity';
import { share } from './settings.ts';

const rolloutIn = (value: unknown): string => (typeof value === 'number' ? share(value) : String(value));

/** How the rules moved: `off → on for 25%`, `25% → 50%`, `list → cards`. */
const moved = (changes: ReadonlyArray<ActivityChange>): string | undefined => {
  const of = (path: string) => changes.find((change) => change.path === path);
  const [enabled, rollout, serve] = [of('enabled'), of('rollout'), of('serve')];
  const serves =
    serve === undefined
      ? undefined
      : serve.before === undefined
        ? `serves ${variantIn(serve.after)}`
        : `${variantIn(serve.before)} → ${variantIn(serve.after)}`;
  if (enabled !== undefined) {
    if (enabled.after !== true) return 'on → off';
    const to = rollout === undefined ? undefined : rollout.after;
    const goes =
      typeof to !== 'number' ? '' : to >= 100 ? ' for everyone' : ` for ${rolloutIn(rollout!.after)}`;
    const variant = serve?.after === undefined || serve.after === 'true' ? 'on' : variantIn(serve.after);
    return `off → ${variant}${goes}`;
  }
  if (rollout === undefined) return serves;
  const words =
    rollout.before === undefined
      ? `rollout ${rolloutIn(rollout.after)}`
      : `${rolloutIn(rollout.before)} → ${rolloutIn(rollout.after)}`;
  return serves === undefined ? words : `${serves}, ${words}`;
};

/** What a change did to the flag it names. */
export const flagWords = (event: Pick<ActivityEvent, 'kind' | 'changes' | 'note' | 'revertOf'>): Said[] => {
  const { kind, changes = [], note } = event;
  if (kind === 'experiment.start') {
    const split = splitIn(changes);
    return [`started an experiment${split === undefined ? '' : `, ${split}`}`];
  }
  if (kind === 'experiment.stop') return [`stopped the experiment, ${stoppedWords(note)}`];
  if (kind === 'flag.remove') return ['deleted its rules'];
  const [rules, pins] = [moved(changes), pinsSaid(changes)];
  const words: Said[] = [
    ...(rules === undefined ? [] : [rules]),
    ...(rules === undefined || pins === undefined ? [] : [', ']),
    ...(pins ?? []),
  ];
  const said = words.length === 0 ? ['changed its rules'] : words;
  return event.revertOf === undefined ? said : ['reverted: ', ...said];
};

/** The value a change left, for a mark on a chart: `25%`, `off`, `cards`. Nothing for its pins. */
export const markOf = (event: Pick<ActivityEvent, 'kind' | 'changes'>): string | undefined => {
  if (event.kind === 'experiment.start') return 'experiment';
  if (event.kind === 'experiment.stop') return 'experiment stopped';
  const of = (path: string) => event.changes?.find((change) => change.path === path)?.after;
  if (of('enabled') === false) return 'off';
  const [rollout, serve] = [of('rollout'), of('serve')];
  if (typeof serve === 'string' && serve !== 'true') return variantIn(serve);
  if (rollout !== undefined) return rolloutIn(rollout);
  return of('enabled') === true ? 'on' : undefined;
};
