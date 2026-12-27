/**
 * A demo session's recording: rrweb events, as `@rrweb/record` writes them, of a visitor going
 * through atlas. The first event pair draws the page; every later page is a mutation, as in the
 * single-page app it is; between them the pointer moves to what's clicked, a search is typed and an
 * item saved, and a long stay has a stretch where nothing is done. All of it is a function of the
 * session, so any chunk can be cut from it again.
 */

/** rrweb's serialized node types, event types and sources. */
const NODE = { document: 0, doctype: 1, element: 2, text: 3 } as const;
const EVENT = { fullSnapshot: 2, incremental: 3, meta: 4 } as const;
const SOURCE = { mutation: 0, mouseMove: 1, mouseInteraction: 2, scroll: 3, input: 5 } as const;
const CLICK = 2;

export interface RecordedEvent {
  readonly type: number;
  readonly data: unknown;
  readonly timestamp: number;
}

interface Visit {
  readonly start: number;
  readonly end: number;
  readonly dev: 'desktop' | 'mobile' | 'tablet';
  readonly pages: ReadonlyArray<{
    readonly route: string;
    readonly path: string;
    readonly at: number;
    readonly ms: number;
  }>;
  readonly events: ReadonlyArray<{ readonly name: string; readonly at: number }>;
}

type Attributes = Readonly<Record<string, string>>;
type Tree =
  | string
  | { readonly tag: string; readonly of: Attributes; readonly children: ReadonlyArray<Tree> };

/** `div.row` with its children: a class after a dot, an id after a hash. */
const el = (name: string, children: ReadonlyArray<Tree> = [], of: Attributes = {}): Tree => {
  const [, tag = 'div', id, classes] = /^(\w+)(?:#([\w-]+))?(?:\.([\w. -]+))?$/.exec(name) ?? [];
  return {
    tag,
    of: {
      ...(id === undefined ? {} : { id }),
      ...(classes === undefined ? {} : { class: classes.replaceAll('.', ' ') }),
      ...of,
    },
    children,
  };
};

const SCREENS = {
  desktop: { width: 1280, height: 800 },
  tablet: { width: 820, height: 1180 },
  mobile: { width: 390, height: 844 },
} as const;

const STYLE = `
*{box-sizing:border-box}a{color:inherit;text-decoration:none}body{margin:0;background:#fff;color:#18181b;font:15px/1.5 system-ui,sans-serif}
.app{display:grid;grid-template-columns:200px 1fr;min-height:100vh}
nav{display:flex;flex-direction:column;gap:4px;padding:24px 16px;border-right:1px solid #f0f0f1;background:#fafafa}
nav b{margin:0 0 14px 10px;font-size:19px;letter-spacing:-.02em}
nav a{padding:7px 10px;border-radius:8px;color:#52525b}nav a.on{background:#ececef;color:#18181b;font-weight:600}
main{padding:32px 40px;min-width:0}h1{margin:0;font-size:24px;letter-spacing:-.02em}
.head{display:flex;align-items:center;justify-content:space-between;margin-bottom:24px}
button{height:36px;padding:0 16px;border:0;border-radius:9px;background:#18181b;color:#fff;font:600 14px system-ui}
button.done{background:#2563eb}
.table{border:1px solid #ececef;border-radius:12px;overflow:hidden}
.row{display:grid;grid-template-columns:2fr 1fr 1fr 1fr;align-items:center;height:52px;padding:0 18px;border-bottom:1px solid #f0f0f1}
.row:last-child{border:0}.row.th{height:40px;background:#fafafa;color:#71717a;font-size:13px;font-weight:600}
.health{color:#15803d}.health.bad{color:#dc2626}
input{width:100%;height:46px;padding:0 16px;border:1px solid #d4d4d8;border-radius:11px;font:16px system-ui}
.tags{display:flex;gap:8px;margin:16px 0 14px}.tags span{padding:4px 13px;border:1px solid #e4e4e7;border-radius:20px;color:#52525b;font-size:14px}
.result{display:flex;align-items:center;gap:16px;padding:13px 0;border-bottom:1px solid #f0f0f1}
.thumb{flex:none;width:72px;height:48px;border-radius:8px;background:linear-gradient(135deg,#dbeafe,#e0e7ff)}
.result a{display:block;color:#18181b;font-weight:600}.result small,.meta{color:#71717a;font-size:13px}
p.meta{margin:-14px 0 20px}article p{margin:0 0 18px;max-width:68ch;color:#3f3f46;line-height:1.7}
dl{display:grid;grid-template-columns:140px 1fr;gap:14px;margin:0}dt{color:#71717a}dd{margin:0;font-weight:500}
@media(max-width:700px){.app{display:block}nav{position:sticky;top:0;flex-direction:row;overflow:hidden;padding:10px 14px;border:0;border-bottom:1px solid #f0f0f1}
nav b{margin:2px 8px 0 0}nav a{padding:5px 8px}main{padding:20px 16px}.row{grid-template-columns:2fr 1fr 1fr}.row>:nth-child(3){display:none}}
`;

const TITLES = [
  'Release notes for 0.6',
  'Indexing feeds faster',
  'A smaller search index',
  'Notes from the meetup',
  'Ranking by freshness',
  'What a queue is for',
] as const;
const SITES = ['example.org', 'news.example.net', 'blog.example.com'] as const;
const SOURCES = [
  ['Example News', '431', '3m', 'ok'],
  ['Release feed', '860', '11m', 'ok'],
  ['Design weekly', '712', '9m', 'ok'],
  ['Systems digest', '655', '22m', 'failing'],
  ['Database notes', '1,204', '4m', 'ok'],
  ['Web platform', '318', '17m', 'ok'],
] as const;
const NAV = [
  ['Search', '/search'],
  ['Sources', '/sources'],
  ['Settings', '/settings'],
] as const;

const results = (count: number, from: number) =>
  Array.from({ length: count }, (_, i) =>
    el('div.result', [
      el('div.thumb'),
      el('div', [
        el('a', [TITLES[(from + i) % TITLES.length] ?? '']),
        el('small', [`${SITES[(from + i) % SITES.length] ?? ''} · ${1 + ((from + i * 3) % 9)}h ago`]),
      ]),
    ]),
  );

const PROSE =
  'Feeds are read on a schedule that follows how often each one changes, so a quiet source costs next to nothing and a busy one is never far behind. What changed is written once, and the index picks it up from there.';

/** What a page has in it, by its route. */
const contentOf = (route: string, salt: number): ReadonlyArray<Tree> => {
  switch (route) {
    case '/':
      return [el('div.head', [el('h1', ['Latest'])]), ...results(6, salt)];
    case '/search':
      return [
        el('input#search', [], { type: 'search', placeholder: 'Search items', value: '' }),
        el(
          'div.tags',
          ['databases', 'web', 'queues', 'design'].map((tag) => el('span', [tag])),
        ),
        ...results(5, salt + 1),
      ];
    case '/items/:id':
      return [
        el('div.head', [el('h1', [TITLES[salt % TITLES.length] ?? '']), el('button#save', ['Save'])]),
        el('p.meta', ['From ', el('a', [SOURCES[salt % SOURCES.length]?.[0] ?? ''])]),
        el(
          'article',
          Array.from({ length: 8 }, () => el('p', [PROSE])),
        ),
      ];
    case '/sources':
      return [
        el('div.head', [el('h1', ['Sources']), el('button#add', ['Add source'])]),
        el('div.table', [
          el(
            'div.row.th',
            ['Source', 'Items', 'Last fetch', 'Health'].map((head) => el('span', [head])),
          ),
          ...SOURCES.map(([name, items, fetched, health]) =>
            el('div.row', [
              el('a', [name]),
              el('span', [items]),
              el('span', [fetched]),
              el(health === 'ok' ? 'span.health' : 'span.health.bad', [health]),
            ]),
          ),
        ]),
      ];
    case '/sources/:id': {
      const [name, items, fetched, health] = SOURCES[salt % SOURCES.length] ?? SOURCES[0];
      return [
        el('div.head', [el('h1', [name]), el('button#refresh', ['Refresh now'])]),
        el('dl', [
          el('dt', ['Items']),
          el('dd', [items]),
          el('dt', ['Last fetch']),
          el('dd', [`${fetched} ago`]),
          el('dt', ['Status']),
          el('dd', [health]),
        ]),
      ];
    }
    default:
      return [
        el('div.head', [el('h1', ['Settings'])]),
        el('dl', [
          el('dt', ['Digest']),
          el('dd', ['Weekly']),
          el('dt', ['Layout']),
          el('dd', ['Compact']),
          el('dt', ['Time zone']),
          el('dd', ['UTC']),
        ]),
      ];
  }
};

interface Drawn {
  /** The page's own box in `main`, which the next page takes the place of. */
  readonly id: number;
  /** The elements someone presses, by tag, id or text. */
  readonly targets: ReadonlyMap<string, number>;
  /** The text in each element that has only that. */
  readonly texts: ReadonlyMap<string, number>;
}

type Serialized = Readonly<Record<string, unknown>> & {
  readonly id: number;
  readonly childNodes?: ReadonlyArray<Serialized>;
};

/** A page's nodes, numbered from `from`, and where in them the pointer goes. */
const serialize = (tree: Tree, from: number): { readonly node: Serialized; readonly drawn: Drawn } => {
  let next = from;
  const targets = new Map<string, number>();
  const texts = new Map<string, number>();
  const walk = (each: Tree): Serialized => {
    const id = next++;
    if (typeof each === 'string') return { type: NODE.text, textContent: each, id };
    const [only] = each.children;
    for (const name of [each.of['id'], each.tag, typeof only === 'string' ? only : undefined])
      if (name !== undefined && !targets.has(name)) targets.set(name, id);
    const childNodes = each.children.map(walk);
    if (each.of['id'] !== undefined && typeof only === 'string' && childNodes[0] !== undefined)
      texts.set(each.of['id'], childNodes[0].id);
    return { type: NODE.element, tagName: each.tag, attributes: each.of, childNodes, id };
  };
  const node = walk(tree);
  return { node, drawn: { id: node.id, targets, texts } };
};

/** A mutation's additions are one node each, a parent before its children. */
const additions = (
  node: Serialized,
  parentId: number,
): ReadonlyArray<{ readonly parentId: number; readonly nextId: null; readonly node: Serialized }> => [
  { parentId, nextId: null, node: { ...node, ...(node.childNodes === undefined ? {} : { childNodes: [] }) } },
  ...(node.childNodes ?? []).flatMap((child) => additions(child, node.id)),
];

/** Each page's nodes have numbers of their own, far from the frame's and each other's. */
const FRAME_FROM = 2;
const pageFrom = (i: number) => 1_000 * (i + 1);

/** `random` draws a number in [0, 1) for a key: the same key, the same number. */
export const recordingOf = (
  app: string,
  visit: Visit,
  random: (key: number) => number,
): ReadonlyArray<RecordedEvent> => {
  const screen = SCREENS[visit.dev];
  const wide = visit.dev !== 'mobile';
  const events: RecordedEvent[] = [];
  const incremental = (timestamp: number, data: Readonly<Record<string, unknown>>) => {
    if (timestamp <= visit.end) events.push({ type: EVENT.incremental, data, timestamp });
  };

  const linkId = (i: number) => `nav${i}`;
  const frame = serialize(
    el('div.app', [
      el('nav', [
        el('b', [app]),
        ...NAV.map(([name, path], i) =>
          el(path === visit.pages[0]?.route ? 'a.on' : 'a', [name], { id: linkId(i), href: path }),
        ),
      ]),
      el('main'),
    ]),
    100,
  );
  const mainId = frame.drawn.targets.get('main') ?? frame.node.id;
  const drawnOf = (i: number) =>
    serialize(
      el('div.page', contentOf(visit.pages[i]?.route ?? '/', Math.floor(random(i) * 60))),
      pageFrom(i),
    );

  let page = drawnOf(0);
  const body = {
    ...frame.node,
    childNodes: (frame.node.childNodes ?? []).map((each) =>
      each.id === mainId ? { ...each, childNodes: [page.node] } : each,
    ),
  };
  const head = serialize(el('head', [el('style', [STYLE])]), FRAME_FROM + 1);
  const document = {
    type: NODE.document,
    id: 1,
    childNodes: [
      { type: NODE.doctype, name: 'html', publicId: '', systemId: '', id: FRAME_FROM },
      {
        type: NODE.element,
        tagName: 'html',
        attributes: { lang: 'en' },
        id: 20,
        childNodes: [
          head.node,
          { type: NODE.element, tagName: 'body', attributes: {}, id: 21, childNodes: [body] },
        ],
      },
    ],
  };
  events.push(
    {
      type: EVENT.meta,
      data: { href: `https://${app}.example.com${visit.pages[0]?.path ?? '/'}`, ...screen },
      timestamp: visit.start,
    },
    {
      type: EVENT.fullSnapshot,
      data: { node: document, initialOffset: { left: 0, top: 0 } },
      timestamp: visit.start + 5,
    },
  );

  let pointer = { x: screen.width * 0.6, y: screen.height * 0.55 };
  /** The pointer goes to a place over the half second before `at`, and is over `id` there. */
  const moveTo = (at: number, to: { readonly x: number; readonly y: number }, id: number) => {
    const steps = 5;
    for (let step = 1; step <= steps; step++) {
      const share = step / steps;
      incremental(at - 500 + step * 90, {
        source: SOURCE.mouseMove,
        positions: [
          {
            x: Math.round(pointer.x + (to.x - pointer.x) * share),
            y: Math.round(pointer.y + (to.y - pointer.y) * share),
            id,
            timeOffset: 0,
          },
        ],
      });
    }
    pointer = to;
  };
  const click = (at: number, id: number, to: { readonly x: number; readonly y: number }) => {
    moveTo(at, to, id);
    incremental(at, { source: SOURCE.mouseInteraction, type: CLICK, id, x: to.x, y: to.y });
  };
  /** Where things are on the page, near enough for a pointer. */
  const left = wide ? 240 : 16;
  const button = { x: screen.width - (wide ? 90 : 60), y: wide ? 50 : 82 };
  const link = (i: number) => (wide ? { x: 70, y: 82 + i * 39 } : { x: 100 + i * 70, y: 26 });
  const inList = (row: number) => ({ x: left + 160, y: (wide ? 120 : 160) + row * 75 });

  visit.pages.forEach((each, i) => {
    if (i > 0) {
      const was = page;
      page = drawnOf(i);
      incremental(each.at, {
        source: SOURCE.mutation,
        texts: [],
        attributes: NAV.map(([, path], k) => ({
          id: frame.drawn.targets.get(linkId(k)),
          attributes: { class: each.route.startsWith(path) ? 'on' : '' },
        })),
        removes: [{ parentId: mainId, id: was.drawn.id }],
        adds: additions(page.node, mainId),
      });
      incremental(each.at + 10, { source: SOURCE.scroll, id: 1, x: 0, y: 0 });
    }
    const { targets, texts } = page.drawn;
    const until = visit.pages[i + 1]?.at ?? visit.end;
    // What was done here that the app tracked: the click or the typing it came of.
    for (const event of visit.events.filter(({ at }) => at >= each.at && at < until)) {
      const search = targets.get('search');
      const save = targets.get('save');
      const saveText = texts.get('save');
      if (event.name === 'search.run' && search !== undefined) {
        click(event.at - 900, search, { x: left + 200, y: wide ? 55 : 90 });
        for (const typed of [1, 3, 5])
          incremental(event.at - 800 + typed * 130, {
            source: SOURCE.input,
            id: search,
            text: '*'.repeat(typed),
            isChecked: false,
          });
      } else if (event.name === 'item.saved' && save !== undefined && saveText !== undefined) {
        click(event.at - 60, save, button);
        incremental(event.at, {
          source: SOURCE.mutation,
          texts: [{ id: saveText, value: 'Saved' }],
          attributes: [{ id: save, attributes: { class: 'done' } }],
          removes: [],
          adds: [],
        });
      } else if (event.name === '$rage_click') {
        const target =
          targets.get('refresh') ?? targets.get('add') ?? targets.get('failing') ?? page.drawn.id;
        for (let press = 3; press >= 0; press--) click(event.at - press * 180, target, button);
      }
    }
    // Reads for a while, then looks away until it's nearly time to go on.
    const reading = Math.min(until - each.at, 9_000 + random(20 + i) * 22_000);
    for (let t = 1_600; t < reading; t += 1_900 + random(40 + i) * 900) {
      const at = Math.round(each.at + t);
      moveTo(
        at,
        {
          x: Math.round(left + (screen.width - left - 40) * random(at % 9_973)),
          y: Math.round(screen.height * (0.15 + 0.7 * random((at + 7) % 9_973))),
        },
        page.drawn.id,
      );
      if (each.route === '/items/:id' && t > 3_000)
        incremental(at + 200, {
          source: SOURCE.scroll,
          id: 1,
          x: 0,
          y: Math.round(Math.min(620, ((t - 3_000) / 20_000) * 620)),
        });
    }
    // Then what took it to the next page: a link in the bar, or the thing it opened.
    const next = visit.pages[i + 1];
    if (next === undefined) return;
    const nav = NAV.findIndex(([, path]) => path === next.route);
    const opened = targets.get('a');
    if (nav !== -1) click(next.at - 120, frame.drawn.targets.get(linkId(nav)) ?? mainId, link(nav));
    else if (opened !== undefined) click(next.at - 120, opened, inList(0));
    else click(next.at - 120, frame.drawn.targets.get('b') ?? mainId, { x: 50, y: wide ? 40 : 26 });
  });
  events.push({
    type: EVENT.incremental,
    data: {
      source: SOURCE.mouseMove,
      positions: [{ x: Math.round(pointer.x), y: Math.round(pointer.y), id: page.drawn.id, timeOffset: 0 }],
    },
    timestamp: visit.end,
  });
  return events.toSorted((a, b) => a.timestamp - b.timestamp);
};
