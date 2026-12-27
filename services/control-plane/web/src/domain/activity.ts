/**
 * A change in words: "demo set new-ranking to 50% on prod", then what that came
 * to, "was 25%". It's said in parts, so a row can set identifiers in code type.
 * What a change to data, files or a job was made on is left out on prod, which
 * is what these are about unless they say otherwise.
 */
import {
  ACTIVITY_GROUPS,
  ActivityEvent,
  type ActivityChange,
  type ActivityGroup,
  type ActivityKind,
  AlertCondition,
  describeQuery,
  PROD_STAGE,
  SeriesQuery,
} from '@ericminassian/platform-core';
import { absurd, Option, Schema } from 'effect';
import type { IconName } from '#ui/icons';
import { describeCondition } from './alerts.ts';
import { splitWords } from './compare.ts';
import { counted, shortId } from './format.ts';

export const ACTIVITY_LABEL: Readonly<
  Record<ActivityGroup, { readonly label: string; readonly icon: IconName }>
> = {
  deploys: { label: 'Deploys', icon: 'rocket' },
  flags: { label: 'Flags', icon: 'flag' },
  data: { label: 'Data', icon: 'database' },
  files: { label: 'Files', icon: 'hard-drive' },
  jobs: { label: 'Jobs', icon: 'list-checks' },
  alerts: { label: 'Alerts', icon: 'siren' },
  secrets: { label: 'Secrets', icon: 'key-round' },
  access: { label: 'Access', icon: 'lock' },
  settings: { label: 'Settings', icon: 'settings' },
};

const ICON: Readonly<Record<ActivityKind, IconName>> = {
  deploy: 'rocket',
  rollback: 'undo-2',
  'stage.destroy': 'trash',
  'flag.update': 'flag',
  'flag.remove': 'flag',
  'experiment.start': 'flag',
  'experiment.stop': 'flag',
  'data.insert': 'plus',
  'data.update': 'pencil',
  'data.delete': 'trash',
  'storage.put': 'upload',
  'storage.delete': 'trash',
  'job.send': 'send',
  'job.invoke': 'play',
  'cron.run': 'play',
  'dead.redrive': 'rotate-ccw',
  'dead.discard': 'trash',
  'alert.create': 'siren',
  'alert.update': 'siren',
  'alert.remove': 'siren',
  'issue.mute': 'bell-off',
  'issue.resolve': 'circle-check',
  'issue.reopen': 'circle-dot',
  'secret.set': 'key-round',
  'secret.remove': 'key-round',
  'access.update': 'lock',
  'access.rotate': 'lock',
  'access.token': 'lock',
  'app.create': 'plus',
  'app.update': 'settings',
  'email.pause': 'mail',
  'email.resume': 'mail',
  'email.suppress': 'mail',
  'email.unsuppress': 'mail',
  'realtime.publish': 'radio-tower',
};

/** What a rollback replaced, and whether that was an earlier deployment: then it rolled forward again. */
const replacedBy = ({ note, deployment }: Pick<ActivityEvent, 'note' | 'deployment'>) => {
  const id = /^Replaced (\S+)$/.exec(note ?? '')?.[1];
  // Ids sort by when they were made.
  return { id, forward: id !== undefined && deployment !== undefined && id < deployment };
};

/** A change's mark: what was done, or that it put another one back. */
export const activityIcon = (
  event: Pick<ActivityEvent, 'kind' | 'revertOf' | 'note' | 'deployment'>,
): IconName =>
  event.revertOf !== undefined
    ? 'undo-2'
    : event.kind === 'rollback' && replacedBy(event).forward
      ? 'redo-2'
      : ICON[event.kind];

const GROUPS = Object.keys(ACTIVITY_GROUPS) as ReadonlyArray<ActivityGroup>;

export const groupOf = (kind: ActivityKind): ActivityGroup =>
  GROUPS.find((group) => (ACTIVITY_GROUPS[group] as ReadonlyArray<ActivityKind>).includes(kind)) ??
  'settings';

/** Some words, or an identifier among them. */
export type Said = string | { readonly id: string };
type Phrase = ReadonlyArray<Said>;

export interface ActivityWords {
  /** "demo", or "CI" for a repository's workflow. */
  readonly who: string;
  /** What they did, to what and where. */
  readonly did: Phrase;
  /** What it came to: a deployment's message, what a flag was at before. Absent when `did` says it all. */
  readonly detail: Phrase | undefined;
}

export const whoOf = (actor: string): string =>
  actor.startsWith('ci:') ? 'CI' : actor === 'platform' ? 'The platform' : actor;

const id = (text: string): Said => ({ id: text });

/** The longest a value or a title runs in a line. */
const SHOWN_CHARS = 60;
const short = (text: string) => (text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS - 1)}…` : text);

/** A value in a sentence: words as they are, anything else as JSON. */
const plain = (value: unknown): string =>
  value === undefined
    ? 'not set'
    : typeof value === 'string'
      ? value === ''
        ? '""'
        : short(value)
      : short(JSON.stringify(value));

const firstLine = (text: string) => text.split('\n')[0]!;

/** A variant in a change's values: an on/off flag's two are said `on` and `off`. */
export const variantIn = (value: unknown): string =>
  value === 'true' ? 'on' : value === 'false' ? 'off' : plain(value);

const onOff = (value: unknown): string => (value === true ? 'on' : value === false ? 'off' : plain(value));
const percent = (value: unknown) => (typeof value === 'number' ? `${value}%` : plain(value));

/**
 * What a field of the platform's own is called, and its values in words: a document's are as they're stored.
 */
interface FieldSaid {
  readonly label: string;
  readonly value?: (value: unknown) => string;
}
const FLAG_FIELDS: Readonly<Record<string, FieldSaid>> = {
  enabled: { label: 'state', value: onOff },
  rollout: { label: 'rollout', value: percent },
  serve: { label: 'serves', value: variantIn },
};
const RULE_FIELDS: Readonly<Record<string, FieldSaid>> = {
  'condition.op': { label: 'fires' },
  'condition.threshold': { label: 'threshold' },
  'condition.minutes': {
    label: 'window',
    value: (minutes) => (typeof minutes === 'number' ? `${minutes} min` : plain(minutes)),
  },
  missing: { label: 'missing data' },
  notify: { label: 'email', value: onOff },
  enabled: { label: 'checks', value: onOff },
};
const fieldSaid = (kind: ActivityKind, path: string): FieldSaid | undefined =>
  kind.startsWith('flag.') ? FLAG_FIELDS[path] : kind.startsWith('alert.') ? RULE_FIELDS[path] : undefined;

/** The first field changed, and how many more were: `status: ok → paused`. */
const fieldsChanged = ({
  kind,
  changes = [],
}: Pick<ActivityEvent, 'kind' | 'changes'>): Phrase | undefined => {
  const [first, ...others] = changes;
  if (first === undefined) return undefined;
  const { label, value: said = plain } = fieldSaid(kind, first.path) ?? {};
  return [
    label ?? id(first.path),
    // A change too large to keep its values says only what it touched.
    first.before === undefined && first.after === undefined
      ? ''
      : first.before === undefined
        ? `: ${said(first.after)}`
        : first.after === undefined
          ? ' removed'
          : `: ${said(first.before)} → ${said(first.after)}`,
    others.length === 0 ? '' : ` and ${others.length} more ${others.length === 1 ? 'field' : 'fields'}`,
  ];
};

const changeTo = (changes: ReadonlyArray<ActivityChange>, path: string) =>
  changes.find((change) => change.path === path);

/** What a document was, in a line: its title or name. */
const titleIn = (changes: ReadonlyArray<ActivityChange>, side: 'before' | 'after'): Phrase | undefined => {
  const title = ['title', 'name', 'email', 'subject']
    .map((path) => changeTo(changes, path)?.[side])
    .find((value) => typeof value === 'string' && value !== '');
  return typeof title === 'string' ? [`“${short(title)}”`] : undefined;
};

/** Which documents several were, by the key each change of them starts with. */
const keysOf = (changes: ReadonlyArray<ActivityChange>): Phrase | undefined => {
  const keys = [...new Set(changes.map(({ path }) => path.split('.')[0]!))];
  if (keys.length === 0) return undefined;
  const shown = keys.slice(0, 3);
  return [
    ...shown.flatMap((key, i): Said[] => (i === 0 ? [id(key)] : [', ', id(key)])),
    keys.length > shown.length ? ` and ${keys.length - shown.length} more` : '',
  ];
};

/** Whether a change is to a flag's pins: `users` whole, or one person's. */
const ofPins = ({ path }: ActivityChange) => path === 'users' || path.startsWith('users.');

/** The most people a line names; the change itself has them all. */
const PINS_NAMED = 3;

const people = (pins: ReadonlyArray<{ readonly who: string; readonly after?: unknown }>): Phrase => [
  ...pins.slice(0, PINS_NAMED).flatMap(({ who, after }, i): Said[] => [
    ...(i === 0 ? [] : [', ']),
    id(who),
    // What it's for needs no saying: only another value does.
    after === undefined || after === 'true' ? '' : ` to ${variantIn(after)}`,
  ]),
  pins.length > PINS_NAMED ? ` and ${pins.length - PINS_NAMED} more` : '',
];

/** Who a flag's change pinned to a value and who it let go: `pinned demo@example.com to off`. */
export const pinsSaid = (changes: ReadonlyArray<ActivityChange>): Phrase | undefined => {
  const each = changes.filter(ofPins).flatMap(({ path, before, after }) => {
    if (path !== 'users') return [{ who: path.slice('users.'.length), before, after }];
    const [was, is] = [before, after].map((side) =>
      typeof side === 'object' && side !== null ? (side as Record<string, unknown>) : {},
    );
    return [...new Set([...Object.keys(was!), ...Object.keys(is!)])]
      .map((who) => ({ who, before: was![who], after: is![who] }))
      .filter((pin) => pin.before !== pin.after);
  });
  const added = each.filter((pin) => pin.after !== undefined);
  const removed = each.filter((pin) => pin.after === undefined);
  if (each.length === 0) return undefined;
  return [
    ...(added.length === 0 ? [] : ['pinned ', ...people(added)]),
    added.length === 0 || removed.length === 0 ? '' : ', ',
    ...(removed.length === 0 ? [] : ['unpinned ', ...people(removed)]),
  ];
};

/** What moved on a flag: its first field, and who's pinned. */
const flagChanged = (kind: ActivityKind, changes: ReadonlyArray<ActivityChange>): Phrase | undefined => {
  const pins = pinsSaid(changes);
  const fields = fieldsChanged({ kind, changes: changes.filter((change) => !ofPins(change)) });
  return pins === undefined || fields === undefined ? (fields ?? pins) : [...fields, ', ', ...pins];
};

/** A flag's change: turned on or off, set to a share, or made to serve one variant. */
const flagWords = (target: string, on: string, changes: ReadonlyArray<ActivityChange>) => {
  const enabled = changeTo(changes, 'enabled');
  const rollout = changeTo(changes, 'rollout');
  const serve = changeTo(changes, 'serve');
  if (enabled?.after === false) return { did: ['turned off ', id(target), on] };
  if (rollout !== undefined && (enabled !== undefined || changes.length === 1))
    return {
      did: ['set ', id(target), ` to ${percent(rollout.after)}${on}`],
      detail: [enabled === undefined ? `was ${percent(rollout.before)}` : 'was off'],
    };
  if (enabled?.after === true && changes.length === 1) return { did: ['turned on ', id(target), on] };
  if (serve !== undefined && changes.length === 1)
    return {
      did: ['set ', id(target), ' to serve ', variantIn(serve.after), on],
      detail: serve.before === undefined ? undefined : [`was ${variantIn(serve.before)}`],
    };
  return {
    did: ['changed the flag ', id(target), on],
    detail: flagChanged('flag.update', changes),
  };
};

const asSplit = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Finite));
/** The variants an experiment's start split its users over: "50/50 list and cards". */
export const splitIn = (changes: ReadonlyArray<ActivityChange>): string | undefined => {
  const split = asSplit(changeTo(changes, 'split')?.after);
  return Option.isSome(split) ? splitWords(split.value, variantIn) : undefined;
};

/** What stopping an experiment left everyone with: "everyone gets cards", "turned off". */
export const stoppedWords = (note: string | undefined): string => {
  const shipped = /^Shipped (\S+)$/.exec(note ?? '')?.[1];
  return shipped === undefined ? 'turned off' : `everyone gets ${variantIn(shipped)}`;
};

const splitSaid = (changes: ReadonlyArray<ActivityChange>): Phrase | undefined => {
  const split = splitIn(changes);
  return split === undefined ? undefined : [split];
};

const asQuery = Schema.decodeUnknownOption(SeriesQuery);
const asCondition = Schema.decodeUnknownOption(AlertCondition);

/** What a new rule watches and when it fires, from what it was made with. */
const ruleOf = (changes: ReadonlyArray<ActivityChange>): Phrase | undefined => {
  const query = asQuery(changeTo(changes, 'query')?.after);
  const condition = asCondition(changeTo(changes, 'condition')?.after);
  return Option.isSome(query) && Option.isSome(condition)
    ? [
        `${describeQuery(query.value)} ${describeCondition({ query: query.value, condition: condition.value })}`,
      ]
    : undefined;
};

/** What an issue is called, by its id and the title kept with the change. */
const issueNamed = (target: string | undefined, note: string | undefined): Phrase => {
  const [kind = '', ...rest] = (target ?? '').split(':');
  switch (kind) {
    case 'secret':
      return ['the unset secret ', id(rest.join(':'))];
    case 'dead':
      return ['the dead letters on ', id(rest.slice(1).join(':'))];
    case 'down':
      return ['the stage being down'];
    default:
      return note === undefined
        ? [kind === 'alert' ? 'a firing alert' : kind === 'err' ? 'an error' : 'an issue']
        : [`“${firstLine(note)}”`];
  }
};

/** Several of a kind of thing, or one: "3 dead letters", "a dead letter". */
const severalOr = (count: number | undefined, one: string, many: string) =>
  count === undefined || count === 1 ? one : `${count} ${many}`;

export const activityWords = (event: ActivityEvent): ActivityWords => {
  const { kind, target = '', count, note, stage, changes = [] } = event;
  const who = whoOf(event.actor);
  const on = stage === undefined ? '' : ` on ${stage}`;
  const off = stage === PROD_STAGE ? '' : on;
  const several = count !== undefined && count > 1;
  const say = (did: Phrase, detail?: Phrase): ActivityWords => ({
    who,
    did,
    detail: event.failed === true ? ['failed'] : detail,
  });
  const noted: Phrase | undefined = note === undefined ? undefined : [firstLine(note)];
  if (event.revertOf !== undefined)
    return say(
      [
        'reverted ',
        ...(kind.startsWith('alert.') ? [`the alert rule “${target}”`] : [id(target)]),
        kind.startsWith('flag.') ? on : off,
      ],
      several
        ? [`${count} documents`]
        : kind.startsWith('flag.')
          ? flagChanged(kind, changes)
          : fieldsChanged(event),
    );
  switch (kind) {
    case 'deploy':
      return say(
        [
          'deployed ',
          ...(event.deployment === undefined ? [] : [id(shortId(event.deployment)), ' ']),
          `to ${stage ?? PROD_STAGE}`,
        ],
        event.commit === undefined
          ? noted
          : [id(event.commit.slice(0, 7)), note === undefined ? '' : ` ${firstLine(note)}`],
      );
    case 'rollback': {
      const { id: replaced, forward } = replacedBy(event);
      return say(
        [
          `rolled ${stage ?? PROD_STAGE} ${forward ? 'forward' : 'back'}`,
          ...(event.deployment === undefined ? [] : [' to ', id(shortId(event.deployment))]),
        ],
        replaced === undefined ? noted : ['replaced ', id(shortId(replaced))],
      );
    }
    case 'stage.destroy':
      return say(['deleted the stage ', id(stage ?? target)], noted);
    case 'flag.update': {
      const words = flagWords(target, on, changes);
      return say(words.did, words.detail);
    }
    case 'flag.remove':
      return say(['removed the flag ', id(target), on], noted);
    case 'experiment.start':
      return say(['started an experiment on ', id(target), off], splitSaid(changes) ?? noted);
    case 'experiment.stop':
      return say(['stopped the experiment on ', id(target), off], [stoppedWords(note)]);
    case 'data.insert':
      return several
        ? say([`added ${count} documents to `, id(target), off], keysOf(changes))
        : say(['added ', id(target), off], titleIn(changes, 'after'));
    case 'data.update':
      return several
        ? say([`edited ${count} documents in `, id(target), off], keysOf(changes))
        : say(['edited ', id(target), off], fieldsChanged(event));
    case 'data.delete':
      return several
        ? say([`deleted ${count} documents from `, id(target), off], keysOf(changes))
        : say(['deleted ', id(target), off], titleIn(changes, 'before'));
    case 'storage.put':
      return several
        ? say([`uploaded ${count} files to `, id(target), off], noted)
        : say(['uploaded ', id(target), off], noted);
    case 'storage.delete':
      return several
        ? say([`deleted ${count} files from `, id(target), off], noted)
        : say(['deleted ', id(target), off], noted);
    case 'job.send':
      return say(['sent a message to ', id(target), off], noted);
    case 'job.invoke':
      return say(['ran the job ', id(target), off], noted);
    case 'cron.run':
      return say(['ran the cron ', id(target), off], noted);
    case 'dead.redrive':
    case 'dead.discard':
      return say(
        [
          `${kind === 'dead.redrive' ? 'redrove' : 'discarded'} ${severalOr(count, 'a dead letter', 'dead letters')}`,
          ...(target === '' ? [] : [' on ', id(target)]),
          target === '' ? on : off,
        ],
        noted,
      );
    case 'alert.create':
      return say([`added the alert rule “${target}”`, off], ruleOf(changes) ?? noted);
    case 'alert.update':
      return say([`changed the alert rule “${target}”`, off], fieldsChanged(event) ?? noted);
    case 'alert.remove':
      return say([`deleted the alert rule “${target}”`, off], noted);
    case 'issue.mute':
    case 'issue.resolve':
    case 'issue.reopen':
      return say([
        kind === 'issue.mute' ? 'muted ' : kind === 'issue.resolve' ? 'resolved ' : 'reopened ',
        ...issueNamed(event.target, note),
        off,
      ]);
    case 'secret.set':
    case 'secret.remove':
      return say(
        [
          kind === 'secret.set' ? 'set the secret ' : 'removed the secret ',
          id(target),
          stage === undefined ? ' on every stage' : on,
        ],
        noted,
      );
    case 'access.update':
      return say(['changed who can open ', id(stage ?? event.app)], fieldsChanged(event) ?? noted);
    case 'access.rotate':
      return say(['signed everyone out of ', id(stage ?? event.app)], noted);
    case 'access.token':
      return say(['created an access token for ', id(stage ?? event.app)], noted);
    case 'app.create':
      return say(['created the app'], noted);
    case 'app.update':
      return say(['changed the app’s settings'], fieldsChanged(event) ?? noted);
    case 'email.pause':
      return say(['paused sending email', on], noted);
    case 'email.resume':
      return say(['resumed sending email', on], noted);
    case 'email.suppress':
      return say(['put ', id(target), ' on the suppression list', off], noted);
    case 'email.unsuppress':
      return say(['took ', id(target), ' off the suppression list', off], noted);
    case 'realtime.publish':
      return say(['published to ', id(target), off], noted);
    default:
      return absurd<never>(kind);
  }
};

export const textOf = (phrase: Phrase): string =>
  phrase.map((part) => (typeof part === 'string' ? part : part.id)).join('');

/** It all in one line, for a title or a toast. */
export const activityText = (event: ActivityEvent): string => {
  const { who, did } = activityWords(event);
  return `${who} ${textOf(did)}`;
};

/** A value as a change shows it: a text as it is, anything else as JSON, nothing as "not set". */
export const changeValue = (value: unknown): string =>
  value === undefined ? 'not set' : typeof value === 'string' ? `"${value}"` : JSON.stringify(value);

/** One side of a field, and whether it's said in words instead of as data: a rule's query and condition. */
const sideOf = (
  event: ActivityEvent,
  side: 'before' | 'after',
  { path, ...change }: ActivityChange,
): { readonly value: string; readonly prose?: boolean } | undefined => {
  const value = change[side];
  if (value === undefined) return undefined;
  if (path === 'rollout') return { value: percent(value) };
  if (event.kind.startsWith('alert.')) {
    const query = asQuery(value);
    if (path === 'query' && Option.isSome(query)) return { value: describeQuery(query.value), prose: true };
    const condition = asCondition(value);
    const of = asQuery(changeTo(event.changes ?? [], 'query')?.[side]);
    if (path === 'condition' && Option.isSome(condition) && Option.isSome(of))
      return { value: describeCondition({ query: of.value, condition: condition.value }), prose: true };
  }
  return { value: changeValue(value) };
};

/** What it changed, each field's line taken away and line added; `back` for what a revert would do. */
export const activityLines = (event: ActivityEvent, back: boolean) =>
  (event.changes ?? []).flatMap((change) => {
    const [from, to] = back ? (['after', 'before'] as const) : (['before', 'after'] as const);
    const [was, is] = [sideOf(event, from, change), sideOf(event, to, change)];
    return [
      ...(was === undefined ? [] : [{ kind: 'removed' as const, field: change.path, ...was }]),
      ...(is === undefined ? [] : [{ kind: 'added' as const, field: change.path, ...is }]),
    ];
  });

/** How much it changed: "update · 1 field", "delete · 2 documents". */
export const activityExtent = (event: ActivityEvent): string => {
  const [group, verb = ''] = event.kind.split('.');
  const fields = event.changes?.length ?? 0;
  const count =
    event.count !== undefined && event.count > 1
      ? `${event.count} ${group === 'data' ? 'documents' : 'of them'}`
      : counted(fields, 'field');
  return group === 'data' ? `${verb} · ${count}` : count;
};

/**
 * What a revert checks first. A document's fields must be as the change left them, whatever else
 * was edited since; a flag's and a rule's must be whole.
 */
export const revertCondition = (event: ActivityEvent): string => {
  const { kind, changes = [], count = 1 } = event;
  if (kind === 'data.delete') return 'Only if nothing has taken its place since';
  const [first, ...others] = changes;
  if (
    kind === 'data.update' &&
    count === 1 &&
    first !== undefined &&
    first.after !== undefined &&
    others.length === 0
  )
    return `Only if ${first.path} is still ${changeValue(first.after)}`;
  if (kind === 'data.update' && count === 1) return 'Only if these fields haven’t changed since';
  return 'Only if nothing has changed it since';
};

/** What it changed, short enough for a button: `src_31`, `new-ranking`. */
export const targetName = (event: ActivityEvent): string | undefined =>
  event.kind.startsWith('data.') ? event.target?.split('/').pop() : event.target;
