import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { ApiFailure } from '#domain/errors';
import { RetryReads } from '../queries/refresh.ts';
import { forgetsLocal, keepsLocal } from '../testing/storage.ts';
import { IndexTable, YIELDS } from './IndexTable.ts';
import { EmptyState } from './parts.ts';
import { Sort, sortedBy } from './table.ts';

const Store = Schema.Struct({ name: Schema.String, files: Schema.Finite });
const Message = UiSchema.TaggedEnum({ Sorted: { sort: Schema.NullOr(Sort) } });

const STORES = [
  { name: 'covers', files: 12 },
  { name: 'feeds', files: 340 },
];

/** An index as a page draws it, of what it's handed. */
const Stores = Html.component({
  name: 'Stores',
  props: Schema.Struct({
    stores: Schema.optional(Schema.Array(Store)),
    failure: Schema.optional(ApiFailure),
    filling: Schema.optional(Schema.Boolean),
    after: Schema.optional(Schema.Finite),
  }),
  model: Schema.Struct({ sort: Schema.NullOr(Sort) }),
  message: Message,
}).make({
  init: () => ({ sort: null }),
  update: ($, { sort }) => $.evolve({ sort: () => sort }),
  view: (h, model) =>
    IndexTable(h, {
      label: 'Stores',
      noun: 'the stores',
      held: 'atlas/prod',
      rows:
        h.props.stores === undefined
          ? undefined
          : sortedBy(h.props.stores, model.sort, (store, key) => (key === 'name' ? store.name : store.files)),
      failure: h.props.failure,
      filling: h.props.filling,
      id: (store) => store.name,
      name: {
        label: 'Store',
        sort: 'text',
        href: (store) => `/storage/${store.name}`,
        text: (store) => store.name,
      },
      columns: [
        {
          key: 'files',
          label: 'Files',
          width: 80,
          end: true,
          sort: 'number',
          cell: (store) => String(store.files),
        },
        {
          key: 'folders',
          label: 'Folders',
          width: [200, 340],
          yields: 1,
          after: h.props.after,
          cell: () => 'raw/',
        },
        { key: 'written', label: 'Written', width: 106, yields: 2, cell: () => 'Now' },
      ],
      sort: { by: model.sort, on: (sort) => Message.Sorted({ sort }) },
      empty: EmptyState(h, { icon: 'folder', title: 'No stores' }),
      foot: ['2 stores'],
    }),
});

const shown = (props: {
  readonly stores?: ReadonlyArray<typeof Store.Type>;
  readonly failure?: ApiFailure;
  readonly filling?: boolean;
  readonly after?: number;
}) => HtmlPlay.make(Stores, props).pipe(Effect.provide(Layer.merge(TestHost.layer(), RetryReads.layer)));

const table = HtmlLocator.role('table', { name: 'Stores' });
const hrefs = (root: Locator.Node) =>
  Locator.all(root, HtmlLocator.role('link').pipe(Locator.inside(table))).map((node) => node.attrs?.['href']);

describe('an index table', () => {
  it.live('names each row with a link to its page, and sorts by the header pressed', () =>
    Effect.gen(function* () {
      const play = yield* shown({ stores: STORES });
      expect(hrefs(play.root.container)).toEqual(['/storage/covers', '/storage/feeds']);
      const header = HtmlLocator.role('columnheader', { name: 'Files' });
      yield* play.click(HtmlLocator.role('button', { name: 'Files' }));
      yield* play.expect(header).toHaveAttribute('aria-sort', 'descending');
      expect(hrefs(play.root.container)).toEqual(['/storage/feeds', '/storage/covers']);
      yield* play.click(HtmlLocator.role('button', { name: 'Files' }));
      yield* play.expect(header).toHaveAttribute('aria-sort', 'ascending');
      yield* play.click(HtmlLocator.role('button', { name: 'Files' }));
      yield* play.expect(header).toHaveAttribute('aria-sort', false);
      yield* play.expect(Locator.text('2 stores')).toExist();
    }).pipe(Effect.scoped),
  );

  it.live('while it is read, holds rows under the headers, and says it is busy', () =>
    Effect.gen(function* () {
      const play = yield* shown({});
      const frame = HtmlLocator.role('region', { name: 'Stores' });
      yield* play.expect(frame).toHaveAttribute('aria-busy', 'true');
      yield* play.expect(HtmlLocator.role('columnheader', { name: 'Files' })).toExist();
      expect(hrefs(play.root.container)).toEqual([]);
      yield* play.expect(Locator.text('No stores')).toBeAbsent();
      expect(
        Locator.all(play.root.container, Locator.tag('tr').pipe(Locator.inside(Locator.tag('tbody')))),
      ).toHaveLength(4);
    }).pipe(Effect.scoped),
  );

  it.live('rows whose figures are still read keep the heights they had with them', () =>
    Effect.gen(function* () {
      const drawn: Record<string, unknown> = {
        'platform-console:heights': { 'Stores:atlas/prod': [52, 69] },
      };
      keepsLocal({ getItem: (key) => JSON.stringify(drawn[key] ?? {}), setItem: () => {} });
      const rows = (root: Locator.Node) =>
        Locator.all(root, Locator.tag('tr').pipe(Locator.inside(Locator.tag('tbody')))).map(
          (tr) => tr.attrs?.['style'],
        );
      expect(rows((yield* shown({ stores: STORES, filling: true })).root.container)).toEqual([
        expect.stringContaining('--room:52px'),
        expect.stringContaining('--room:69px'),
      ]);
      expect(rows((yield* shown({ stores: STORES })).root.container).join('')).not.toContain('--room');
    }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(forgetsLocal))),
  );

  it.live('a column gives way where what is left stops fitting, in its header and every row', () =>
    Effect.gen(function* () {
      const goes = (root: Locator.Node, tag: 'th' | 'td') =>
        Locator.all(root, Locator.tag(tag))
          .slice(0, 4)
          .map((cell) => /@max-\[(\d+)px\]/.exec(cell.attrs?.['class'] ?? '')?.[1]);
      const read = (yield* shown({ stores: STORES })).root.container;
      // The names' 160 and what's there by then: all of it, 546; without the folders, 346.
      expect(goes(read, 'th')).toEqual([undefined, undefined, '550', '350']);
      expect(goes(read, 'td')).toEqual(goes(read, 'th'));
      // As it will be once it's read, so nothing gives way as the rows land.
      expect(goes((yield* shown({})).root.container, 'td')).toEqual(goes(read, 'th'));
    }).pipe(Effect.scoped),
  );

  it.live('a column can wait for the names to have more than their least', () =>
    Effect.gen(function* () {
      const at = (node: Locator.Node | undefined) =>
        /@max-\[(\d+)px\]/.exec(node?.attrs?.['class'] ?? '')?.[1];
      const read = (yield* shown({ stores: STORES, after: 300 })).root.container;
      // 140 more than the names' 160, for the folders alone.
      expect(Locator.all(read, Locator.tag('td')).slice(0, 4).map(at)).toEqual([
        undefined,
        undefined,
        '690',
        '350',
      ]);
    }).pipe(Effect.scoped),
  );

  it('every width a column can give way at has its class', () => {
    const [from, to, step] = /@max-\[\{(\d+)\.\.(\d+)\.\.(\d+)\}px\]\/index:hidden/
      .exec(readFileSync(new URL('../index.css', import.meta.url), 'utf8'))!
      .slice(1)
      .map(Number);
    expect(YIELDS).toEqual({ from, to, step });
  });

  it.live('a failed read is one row with Retry, under the headers and never as nothing there', () =>
    Effect.gen(function* () {
      const failure = new ApiFailure({ kind: 'server', status: 500, message: 'The platform had a problem.' });
      const play = yield* shown({ failure });
      yield* play.expect(Locator.text('Couldn’t load the stores').pipe(Locator.inside(table))).toExist();
      yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
      yield* play.expect(HtmlLocator.role('region', { name: 'Stores' })).toHaveAttribute('aria-busy', false);
      yield* play.expect(Locator.text('No stores')).toBeAbsent();
    }).pipe(Effect.scoped),
  );

  it.live('with nothing to list, says so once, without headers over nothing', () =>
    Effect.gen(function* () {
      const play = yield* shown({ stores: [] });
      yield* play.expect(Locator.text('No stores')).toExist();
      yield* play.expect(table).toBeAbsent();
      yield* play.expect(Locator.text('2 stores')).toBeAbsent();
    }).pipe(Effect.scoped),
  );
});
