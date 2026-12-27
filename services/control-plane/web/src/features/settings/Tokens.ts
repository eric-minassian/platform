/**
 * Settings › Access's tokens: mint one for a script that can't sign in, see the ones minted lately
 * and how each stands, and end them all at once by rotating the stages' keys. A token is shown once,
 * where it was asked for: it lives in this component's Model alone, which history doesn't keep.
 */
import { AppAccess, PROD_STAGE, stageProtected } from '@ericminassian/platform-core';
import { type AppName, StageName as StageNameSchema } from '@ericminassian/platform-core/platform-api';
import { Redacted, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, type Query, Router, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { agoFormat, momentFormat } from '#domain/format';
import { timeFormat } from '#domain/time';
import {
  lifeWords,
  type MintedToken,
  TOKEN_LIVES,
  TOKENS_DAYS,
  readsPastTokens,
  tokensOf,
} from '#domain/tokens';
import { ListActivity } from '../../queries/changes.ts';
import { MintAccessToken, MintedAccess, RotateAccess } from '../../queries/settings.ts';
import { AccessAsk, AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { writeClipboard } from '../../ui/clipboard.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { heldHeights, heldRoom, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button, EmptyState, Section, Skeleton, StageName, Status } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { Term } from '../../ui/Term.ts';
import { ActorName } from '../deployments/parts.ts';
import { listed } from './DeleteApp.ts';
import { SettingBox, SettingRow, SettingRows } from './rows.ts';

const TokensMessage = UiSchema.TaggedEnum({
  PickedStage: { stage: Schema.String },
  PickedLife: { seconds: Schema.Int },
  ClickedMint: {},
  ClickedRotate: {},
  ClosedReview: {},
  ConfirmedMint: {},
  ConfirmedRotate: {},
  Minted: { token: MintedAccess, seconds: Schema.Int },
  Rotated: { stages: Schema.Array(Schema.String) },
  Failed: { reason: Schema.String },
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
  ClickedDone: {},
  ClickedMore: {},
});
type Msg = typeof TokensMessage.Type;
type H = Html.H<Msg>;

/** Puts a token on the clipboard, wrapped until it's written, so nothing that lists Commands shows it. */
const CopyToken = Command.make(
  'CopyToken',
  { args: { value: Schema.Redacted(Schema.String) } },
  ({ value }) => writeClipboard(Redacted.value(value)),
);

const MintButton = Html.ref('AccessMint', 'button');
const CopyButton = Html.ref('AccessCopy', 'button');

/** Stages side by side; more of them is a menu. */
const SEGMENTS_MAX = 3;

const Shown = Schema.Struct({ token: MintedAccess, seconds: Schema.Int, copied: Schema.Boolean });

const TokenStage = Schema.Struct({
  stage: Schema.String,
  host: Schema.optional(Schema.String),
  deployed: Schema.Boolean,
});
type TokenStage = typeof TokenStage.Type;

const SettingsRoute = AppRoute.subset(['Settings']);

const TokensProps = Schema.Struct({
  /** Its `ask` opens a review; closing that drops it from the address. */
  route: SettingsRoute,
  /** The saved policy: a token is for a stage it protects. */
  protect: AppAccess.fields.protect,
  stages: Schema.Array(TokenStage),
});
type Props = typeof TokensProps.Type;

const dropAsk = ({ route }: Props) =>
  Router.patchSearch(SettingsRoute, route, { ask: undefined }, { history: 'replace' }).pipe(Command.asNoop);

export const Tokens = Html.component({
  name: 'AccessTokens',
  props: TokensProps,
  model: Schema.Struct({
    /** The stage picked; null is the first one a token can open. */
    stage: Schema.NullOr(Schema.String),
    seconds: Schema.Int,
    /** What's asked about; kept as its review closes, so it fades out with its words. */
    asked: Schema.NullOr(AccessAsk),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    shown: Schema.NullOr(Shown),
  }),
  message: TokensMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    activity: {
      query: ListActivity,
      args: ({ props }) =>
        props.stages.some((stage) => stage.deployed)
          ? { app: props.route.params.app, group: 'access' as const }
          : undefined,
    },
  },
  // A token is never kept past the page it was minted on.
  restore: false,
}).make({
  init: () => ({
    stage: null,
    seconds: TOKEN_LIVES[0].seconds,
    asked: null,
    asking: false,
    error: null,
    shown: null,
  }),
  update: {
    PickedStage: ($, { stage }) => $.evolve({ stage }),
    PickedLife: ($, { seconds }) => $.evolve({ seconds }),
    ClickedMint: ($) => $.evolve({ asked: 'mint', asking: true, error: null }),
    ClickedRotate: ($) => $.evolve({ asked: 'rotate', asking: true, error: null }),
    ClosedReview: ($) =>
      $.evolve({ asked: $.props.route.search.ask ?? $.model.asked, asking: false }).run(dropAsk($.props)),
    ConfirmedMint: ($) => {
      const { app } = $.props.route.params;
      const stage = pickedOf($.props, $.model.stage);
      const { seconds } = $.model;
      return stage === undefined
        ? $.evolve({ asking: false })
        : $.evolve({ error: null }).run(
            MintAccessToken.make({ app, stage: StageNameSchema.make(stage), seconds }).pipe(
              Command.match({
                onSuccess: (token) => TokensMessage.Minted({ token, seconds }),
                onFailure: (failure) => TokensMessage.Failed({ reason: failureMessage(failure) }),
              }),
            ),
          );
    },
    Minted: ($, { token, seconds }) =>
      $.evolve({ asked: 'mint', asking: false, shown: { token, seconds, copied: false } })
        // The form the review would hand focus back to has given way to the token.
        .run(dropAsk($.props), HtmlCommand.Focus.make({ ref: CopyButton }).pipe(Command.asNoop))
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `minted:${$.props.route.params.app}`,
            title: `Minted an access token for ${token.stage}`,
            type: 'success',
          },
        }),
    ConfirmedRotate: ($) => {
      const stages = protectedOf($.props);
      return $.evolve({ error: null }).run(
        RotateAccess.make({ app: $.props.route.params.app }).pipe(
          Command.match({
            onSuccess: () => TokensMessage.Rotated({ stages }),
            onFailure: (failure) => TokensMessage.Failed({ reason: failureMessage(failure) }),
          }),
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    Rotated: ($, { stages }) =>
      $.evolve({ asked: 'rotate', asking: false, shown: null })
        .run(dropAsk($.props))
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `rotated:${$.props.route.params.app}`,
            title: `Rotated the keys of ${stages.length > 3 ? `${stages.length} stages` : listed(stages)}`,
            type: 'success',
          },
        }),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
    ClickedCopy: ($) =>
      $.model.shown === null
        ? $.model
        : $.run(
            CopyToken.make({ value: $.model.shown.token.value }).pipe(
              Command.map((ok) => TokensMessage.CompletedCopy({ ok })),
            ),
          ),
    CompletedCopy: ($, { ok }) =>
      ok
        ? $.evolve({ shown: $.model.shown === null ? null : { ...$.model.shown, copied: true } })
        : $.send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: 'copied', title: 'Couldn’t copy to the clipboard', type: 'error' },
          }),
    ClickedDone: ($) =>
      $.evolve({ shown: null }).run(HtmlCommand.Focus.make({ ref: MintButton }).pipe(Command.asNoop)),
    ClickedMore: ($) => $.loadMore('activity'),
  },
  view: (h, model) => {
    const { route, stages } = h.props;
    const { app } = route.params;
    const asked = route.search.ask ?? model.asked;
    const asking = model.asking || route.search.ask !== undefined;
    const { activity } = h.queries;
    const now = Date.now();
    const utc = h.reads.prefs?.utc === true;
    const until = untilFormat(utc, now);
    const undeployed = stages.every((stage) => !stage.deployed);
    const closed = protectedOf(h.props);
    const stage = pickedOf(h.props, model.stage);
    const tokens = AsyncResult.isSuccess(activity) ? tokensOf(activity.value.items, now) : undefined;
    const valid = tokens?.filter((token) => token.state === 'valid') ?? [];
    // A change of keys ends the token on screen with the rest: it goes with them.
    const over = tokens?.some(
      (token) =>
        token.stage === model.shown?.token.stage &&
        token.expiresAt === model.shown.token.expiresAt &&
        token.state !== 'valid',
    );
    const shown = over ? null : model.shown;
    const why = undeployed
      ? 'No stage yet: the first deploy creates prod'
      : closed.length === 0
        ? 'Every stage is open to anyone: there’s nothing a token would open'
        : undefined;
    return Section(h, {
      title: 'Access tokens',
      children: [
        h.p
          .class('set-lead')
          .children(
            'An ',
            Term(h, { key: 'term', props: { term: 'token', text: 'access token' } }),
            ' opens a protected stage for a script that can’t sign in, such as one publishing to a private site from another machine.',
          ),
        shown === null
          ? mint(h, {
              app,
              stages,
              closed,
              stage,
              seconds: model.seconds,
              why,
              until: until(now + model.seconds * 1000),
            })
          : minted(h, shown, stages.find((each) => each.stage === shown.token.stage)?.host, until),
        ...(undeployed
          ? []
          : [
              recent(h, {
                app,
                tokens,
                valid: valid.length,
                // Once the log is read past the days the list is of, nothing further back is in it.
                more:
                  AsyncResult.isSuccess(activity) && !readsPastTokens(activity.value.items, now)
                    ? activity.value.more
                    : { _tag: 'End' },
                failure: failureOf(activity),
                utc,
                now,
              }),
              SettingBox(h, {
                title: 'Rotate keys',
                level: 3,
                children: [
                  'New keys for every protected stage: every token and sign-in cookie stops working at once. Who’s let in stays the same.',
                ],
                action: [
                  Button(h, { size: 's', icon: 'refresh-cw', disabled: why !== undefined })
                    .id(h.id('rotate'))
                    .attrs({ title: why, 'aria-description': why })
                    .on('click', () => (why === undefined ? TokensMessage.ClickedRotate() : undefined))
                    .children('Rotate keys'),
                ],
              }),
            ]),
        asked === 'rotate' && why === undefined
          ? rotateReview(h, { app, stages, closed, valid, until, open: asking, error: model.error })
          : asked === 'mint' && stage !== undefined
            ? mintReview(h, {
                app,
                stage,
                host: stages.find((each) => each.stage === stage)?.host,
                life: lifeOf(model.seconds),
                until: until(now + model.seconds * 1000),
                open: asking,
                error: model.error,
              })
            : null,
      ],
    }).class('set-section set-tokens');
  },
});

/** The stages a token would open: up, and closed by the saved policy. */
const protectedOf = (props: Pick<Props, 'stages' | 'protect'>): ReadonlyArray<string> =>
  props.stages
    .filter((stage) => stage.deployed && stageProtected(props.protect, stage.stage))
    .map((stage) => stage.stage);

/** The stage picked while it's one a token can open, else the first: a preview before prod. */
const pickedOf = (props: Pick<Props, 'stages' | 'protect'>, picked: string | null): string | undefined => {
  const closed = protectedOf(props);
  return picked !== null && closed.includes(picked)
    ? picked
    : (closed.find((stage) => stage !== PROD_STAGE) ?? closed[0]);
};

const lifeOf = (seconds: number): string =>
  TOKEN_LIVES.find((life) => life.seconds === seconds)?.label ?? lifeWords(seconds * 1000);

/** When a token ends, as a sentence says it: "Dec 3, 16:40 UTC", and today's by the clock alone. */
const untilFormat = (utc: boolean, now: number) => {
  const day = timeFormat(utc, { month: 'short', day: 'numeric' });
  const clock = timeFormat(utc, { hour: '2-digit', minute: '2-digit' });
  const full = momentFormat(utc, 'minute');
  return (at: string | number) => `${day(at) === day(now) ? clock(at) : full(at)}${utc ? ' UTC' : ''}`;
};

const mint = (
  h: H,
  options: {
    readonly app: string;
    readonly stages: ReadonlyArray<TokenStage>;
    readonly closed: ReadonlyArray<string>;
    readonly stage: string | undefined;
    readonly seconds: number;
    /** Why no token can be minted. */
    readonly why: string | undefined;
    readonly until: string;
  },
) => {
  const { app, stages, closed, stage, seconds, why, until } = options;
  return h.div
    .key('mint')
    .class('set-mint')
    .children(
      SettingRows(h, [
        SettingRow(h, {
          label: 'Stage',
          children: [
            stage === undefined
              ? h.span.class('t-secondary').children(why === undefined ? '' : `${why}.`)
              : stages.length <= SEGMENTS_MAX
                ? Segments(h, {
                    label: 'Stage',
                    value: stage,
                    choices: stages.map((each) => ({
                      value: each.stage,
                      label: each.stage,
                      stage: true,
                      why: closed.includes(each.stage)
                        ? undefined
                        : `${app}’s ${each.stage} is open to anyone: it needs no token`,
                    })),
                    onPick: (value) => TokensMessage.PickedStage({ stage: value }),
                  }).attr('data-size', 's')
                : MenuButton(h, {
                    key: 'stage',
                    props: {
                      look: 'button',
                      size: 's',
                      text: stage,
                      stage: true,
                      label: `Stage: ${stage}`,
                      entries: closed.map((each) => ({
                        value: each,
                        label: each,
                        stage: true,
                        selected: each === stage,
                      })),
                    },
                    onEmit: { Picked: ({ value }) => TokensMessage.PickedStage({ stage: value }) },
                  }),
          ],
        }),
        stage === undefined
          ? null
          : SettingRow(h, {
              label: 'Lasts',
              help: 'An hour unless you choose longer; 30 days at most.',
              children: [
                Segments(h, {
                  label: 'Lasts',
                  value: String(seconds),
                  choices: TOKEN_LIVES.map((life) => ({ value: String(life.seconds), label: life.label })),
                  onPick: (value) => TokensMessage.PickedLife({ seconds: Number(value) }),
                }).attr('data-size', 's'),
                h.span.class('set-aside').children(`until ${until}`),
              ],
            }),
      ]),
      h.div.class('set-foot').children(
        Button(h, { size: 's', icon: 'key-round', disabled: why !== undefined })
          .id(MINT)
          .ref(MintButton)
          .attrs({ title: why, 'aria-description': why })
          .on('click', () => (why === undefined ? TokensMessage.ClickedMint() : undefined))
          .children('Mint token'),
      ),
    );
};

/** What the mint review hands focus back to: its button, or, once minted, the token's Copy. */
const MINT = 'access-mint';

const TokenValue = Html.ref('AccessTokenValue', 'input');

/** The token, once: its value, how a script sends it, and how the CLI would have minted it. */
const minted = (h: H, shown: typeof Shown.Type, host: string | undefined, until: (at: string) => string) => {
  const { token, seconds, copied } = shown;
  const { stage } = token;
  const life = TOKEN_LIVES.find((each) => each.seconds === seconds);
  return h.div
    .key('minted')
    .class('set-minted')
    .attrs({ role: 'group', 'aria-label': `Token for ${stage}` })
    .children(
      h.div
        .class('set-minted-head')
        .children(
          Icon(h, 'key-round', 's'),
          h.span.class('font-medium').children(`Token for ${stage}`),
          h.span.class('set-aside').children(`${lifeOf(seconds)}, until ${until(token.expiresAt)}`),
        ),
      h.p.attr('role', 'status').children('Copy it now: it isn’t shown again.'),
      h.div.class('set-inline').children(
        h.input
          .ref(TokenValue)
          .class('ctl mono')
          .attrs({
            'data-size': 's',
            readonly: '',
            'aria-label': `Access token for ${stage}`,
            autocomplete: 'off',
            spellcheck: 'false',
          })
          .value(Redacted.value(token.value)),
        Button(h, { size: 's', icon: copied ? 'check' : 'copy' })
          .ref(CopyButton)
          .attr('aria-label', copied ? 'Copied the token' : 'Copy the token')
          .on('click', TokensMessage.ClickedCopy())
          .children(copied ? 'Copied' : 'Copy'),
      ),
      h.div.class('set-minted-use').children(
        h.p
          .class('set-sub')
          .children(
            'A script sends it as the access cookie, ',
            h.span.class('mono').children('__Host-plat-access'),
            ':',
          ),
        h.pre
          .class('code')
          .attr('tabindex', '0')
          .children(`curl --cookie "__Host-plat-access=$TOKEN" https://${host ?? new URL(token.url).host}/`),
      ),
      h.div
        .class('set-minted-foot')
        .children(
          h.p
            .class('set-sub')
            .children(
              'From a terminal: ',
              h.span
                .class('mono')
                .children(`plat access token --stage ${stage} --for ${life?.cli ?? `${seconds}s`}`),
            ),
          Button(h, { size: 's' }).on('click', TokensMessage.ClickedDone()).children('Done'),
        ),
    );
};

const COLUMNS = ['Minted', 'By', 'Stage', 'Lasts', 'State'] as const;

const recent = (
  h: H,
  options: {
    readonly app: string;
    /** Undefined while the log is read. */
    readonly tokens: ReadonlyArray<MintedToken> | undefined;
    readonly valid: number;
    readonly more: Query.More<ApiFailure>;
    readonly failure: ApiFailure | undefined;
    readonly utc: boolean;
    readonly now: number;
  },
) => {
  const { app, tokens, valid, more, failure, utc, now } = options;
  const held = `${app}/tokens`;
  const unread = tokens === undefined && failure === undefined;
  // Rotations and changes of access share the log, so its next page may hold more tokens.
  const further = ShowMore(h, {
    list: h.id('list'),
    count: tokens?.length ?? 0,
    more,
    noun: 'older tokens',
    text: tokens?.length === 0 ? 'Look further back' : 'Show older',
    onMore: TokensMessage.ClickedMore(),
  }).key('more');
  return h.div
    .key('recent')
    .class('set-recent')
    .style(heldRoom(`${held}:all`, unread))
    .onMount(HoldsHeights({ key: `${held}:all`, reading: unread }))
    .children(
      h.h3.class('section-title set-recent-head').children(
        'Recent tokens',
        h.span.class('set-meta').children(
          `last ${TOKENS_DAYS} days${valid === 0 ? '' : ` · ${valid} valid`}`,
          HelpTip(h, {
            key: 'help',
            props: {
              label: 'About recent tokens',
              text: 'Each mint is logged with who asked. The token itself isn’t stored, so one can’t be ended on its own: Rotate keys ends them all.',
            },
          }),
        ),
      ),
      tokens === undefined
        ? failure === undefined
          ? table(h, reading(h, held)).attr('aria-busy', 'true')
          : ErrorState(h, {
              key: 'failed',
              props: { title: 'Couldn’t load the tokens minted', failure, inline: true },
            })
        : tokens.length === 0
          ? [
              h.div
                .key('none')
                .class('table-frame')
                .onMount(HoldsHeights({ key: held, parts: 'tr' }))
                .children(
                  EmptyState(h, {
                    icon: 'key-round',
                    title:
                      more._tag === 'End'
                        ? `No tokens minted in the last ${TOKENS_DAYS} days`
                        : 'No recent tokens',
                  }),
                ),
              further,
            ]
          : [
              table(h, rows(h, tokens, utc, now)).onMount(HoldsHeights({ key: held, parts: 'tbody > tr' })),
              further,
            ],
    );
};

const table = <C extends View.Children<Msg>>(h: H, body: C) =>
  h.div.class('table-frame set-table').children(
    h.table
      .id(h.id('list'))
      .class('tbl tokens')
      .attr('aria-label', 'Recent tokens')
      .children(
        h.thead.children(
          h.tr.children(COLUMNS.map((label) => h.th.key(label).attr('scope', 'col').children(label))),
        ),
        h.tbody.children(body),
      ),
  );

const STATE = {
  valid: 'Valid',
  expired: 'Expired',
  rotated: 'Ended by rotation',
  changed: 'Ended by access change',
} as const;

const rows = (h: H, tokens: ReadonlyArray<MintedToken>, utc: boolean, now: number) => {
  const ago = agoFormat(utc);
  const full = momentFormat(utc);
  const until = untilFormat(utc, now);
  return tokens.map((token) => {
    const word = STATE[token.state];
    return h.tr
      .key(token.id)
      .children(
        h.td
          .class('tokens-at')
          .children(h.time.attrs({ datetime: token.at, title: full(token.at) }).children(ago(token.at))),
        h.td.class('tokens-by').children(ActorName(h, token.by, `by:${token.id}`)),
        h.td.children(StageName(h, token.stage)),
        h.td.children(lifeWords(token.life)),
        h.td
          .class('tokens-state')
          .children(
            token.state === 'valid' ? Status(h, 'ok', word) : Status(h, 'muted', word, { muted: true }),
            h.span
              .class('set-aside')
              .children(` · ${token.state === 'valid' ? `ends ${until(token.ends)}` : ago(token.ends)}`),
          ),
      );
  });
};

const reading = (h: H, held: string) =>
  (heldHeights(held) ?? [40, 40, 40]).map((height, i) =>
    h.tr
      .key(String(i))
      .style({ height: `${height}px` })
      .children(
        h.td.class('tokens-at').children(Skeleton(h, 'h-3 w-10')),
        h.td.class('tokens-by').children(Skeleton(h, 'h-3 w-24')),
        h.td.children(Skeleton(h, 'h-3 w-10')),
        h.td.children(Skeleton(h, 'h-3 w-10')),
        h.td.class('tokens-state').children(Skeleton(h, 'h-3 w-36')),
      ),
  );

const fact = (h: H, label: string, value: string, more: ReadonlyArray<string> = []) =>
  h.div.key(label).children(
    h.dt(label),
    h.dd(
      value,
      more.map((line) => h.div.key(line).class('set-sub').children(line)),
    ),
  );

const mintReview = (
  h: H,
  options: {
    readonly app: AppName;
    readonly stage: string;
    readonly host: string | undefined;
    readonly life: string;
    readonly until: string;
    readonly open: boolean;
    readonly error: string | null;
  },
) => {
  const { app, stage, host, life, until, open, error } = options;
  return ReviewDialog(h, {
    key: 'mint',
    open,
    title: `Mint an access token for ${stage}`,
    where: { app, stage: StageNameSchema.make(stage) },
    target: [`access token · ${life}`],
    access: `${stage} · anyone with this token can open it until ${until}`,
    body: [
      h.dl
        .class('set-facts')
        .children(
          fact(h, 'Lasts', `${life}, until ${until}`),
          host === undefined ? null : fact(h, 'Opens', host),
        ),
      h.p
        .class('set-note')
        .children(
          `Whoever holds it can open ${stage} until then. It isn’t stored, so it can’t be ended on its own: Rotate keys ends every token at once.`,
        ),
    ],
    confirmLabel: 'Mint token',
    running: h.isRunning(MintAccessToken),
    error,
    returnTo: MINT,
    onConfirm: TokensMessage.ConfirmedMint(),
    onClose: TokensMessage.ClosedReview(),
  });
};

const rotateReview = (
  h: H,
  options: {
    readonly app: AppName;
    readonly stages: ReadonlyArray<TokenStage>;
    readonly closed: ReadonlyArray<string>;
    readonly valid: ReadonlyArray<MintedToken>;
    readonly until: (at: string) => string;
    readonly open: boolean;
    readonly error: string | null;
  },
) => {
  const { app, stages, closed, valid, until, open, error } = options;
  const names = closed.length > 3 ? `${closed.length} stages` : listed(closed);
  const stop = `${valid.length} valid ${valid.length === 1 ? 'token stops' : 'tokens stop'} working`;
  return ReviewDialog(h, {
    key: 'rotate',
    open,
    title: `Rotate ${app}’s access keys`,
    where: closed.length === 1 ? { app, stage: StageNameSchema.make(closed[0]!) } : { app },
    target: [`access keys of ${names}`],
    access: `everyone on ${names} signs in again${valid.length === 0 ? '' : ` · ${stop}`}`,
    body: [
      h.dl
        .class('set-facts')
        .children(
          closed.map((stage) =>
            h.div
              .key(stage)
              .children(
                h.dt.children(StageName(h, stage)),
                h.dd(stages.find((each) => each.stage === stage)?.host ?? ''),
              ),
          ),
        ),
      h.dl
        .class('set-facts')
        .attr('data-bare', '')
        .children(
          valid.length === 0
            ? fact(h, 'Tokens', 'None is valid now')
            : fact(
                h,
                'Tokens',
                stop,
                valid.map((token) => `${token.by}’s for ${token.stage}, until ${until(token.expiresAt)}`),
              ),
          fact(h, 'Signed in', `Everyone signed in to ${names} signs in again`),
          fact(h, 'Let in', 'The same people as now'),
        ),
      h.p
        .class('set-note')
        .children('From a terminal: ', h.span.class('mono').children('plat access rotate')),
    ],
    confirmLabel: 'Rotate keys',
    running: h.isRunning(RotateAccess),
    error,
    returnTo: h.id('rotate'),
    onConfirm: TokensMessage.ConfirmedRotate(),
    onClose: TokensMessage.ClosedReview(),
  });
};
