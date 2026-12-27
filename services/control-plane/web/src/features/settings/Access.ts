/**
 * Settings › Access: which of the app's stages only some people can open, and who gets in beside its
 * org's members and platform admins: other platform members, who sign in with GitHub, and anyone
 * else by email address or domain. Drafted here and saved as one policy, reviewed, since saving
 * signs everyone out. Tokens for scripts that can't sign in are the section under it (`Tokens`). The
 * console's own app keeps the platform's sign-in, so its policy is only read.
 */
import {
  AppAccess,
  type AppSummary,
  OPEN_ACCESS,
  type PlatformMember,
  platformNames,
  PROD_STAGE,
  stageProtected,
} from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd, Duration, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type AccessDraft, accessAfter, isNoDraft, NO_DRAFT, typedAddress, withListed } from '#domain/access';
import { hostsOf, prodHostOf, stagesUp } from '#domain/deployments';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { sameLogin } from '#domain/orgs';
import { tokensOf } from '#domain/tokens';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListActivity } from '../../queries/changes.ts';
import { ListMembers } from '../../queries/orgs.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { SetAccess } from '../../queries/settings.ts';
import { AppRoute } from '../../routes.ts';
import { placeOf } from '../../shell/queued.ts';
import { type Work, WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { Diff, type DiffLine } from '../../ui/Diff.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { MemberName } from '../../ui/members.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, IconButton, Section, Skeleton, SkeletonText, StageName } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { SearchSelect } from '../../ui/SearchSelect.ts';
import { Term } from '../../ui/Term.ts';
import { listed } from './DeleteApp.ts';
import { type Protect, PROTECT_CHOICES } from './protection.ts';
import { SettingRow, SettingRows, SettingsColumn } from './rows.ts';
import { Tokens } from './Tokens.ts';

const SettingsRoute = AppRoute.subset(['Settings']);

/** A stage as this tab reads it: `deployed` is false for prod before the app's first deploy. */
const AccessStage = Schema.Struct({
  stage: Schema.String,
  host: Schema.optional(Schema.String),
  deployed: Schema.Boolean,
});
export type AccessStage = typeof AccessStage.Type;

/** What the tab showed of an app: its next load draws it so until the record is read. */
const Shown = Schema.Struct({
  org: Schema.String,
  owners: Schema.Array(Schema.String),
  access: AppAccess,
  stages: Schema.Array(AccessStage),
});
type Shown = typeof Shown.Type;

const accessMemory = stageMemory('access', Shown);

const RememberAccess = Command.make(
  'RememberAccess',
  { args: { app: Schema.String, shown: Shown } },
  ({ app, shown }) => accessMemory.write(app, shown),
);

const shownOf = (summary: AppSummary): Shown => {
  const stages = stagesUp(summary).map((stage) => ({
    stage: stage.stage,
    host: hostsOf(summary, stage)[0]!,
    deployed: true,
  }));
  return {
    org: summary.app.org,
    owners: summary.app.owners,
    access: summary.app.access ?? OPEN_ACCESS,
    stages: stages.length > 0 ? stages : [{ stage: PROD_STAGE, host: prodHostOf(summary), deployed: false }],
  };
};

const AccessMessage = UiSchema.TaggedEnum({ ReadSummary: {} });

export const Access = Html.component({
  name: 'SettingsAccess',
  props: Schema.Struct({ route: SettingsRoute }),
  model: Schema.Struct({ remembered: Schema.NullOr(Shown) }),
  message: AccessMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: () => AccessMessage.ReadSummary(),
    },
  },
}).make({
  init: ({ props }) => ({ remembered: accessMemory.read(props.route.params.app) }),
  update: ($) => {
    const { summary } = $.queries;
    return AsyncResult.isSuccess(summary)
      ? $.run(
          RememberAccess.make({ app: $.props.route.params.app, shown: shownOf(summary.value) }).pipe(
            Command.asNoop,
          ),
        )
      : $.model;
  },
  view: (h, model) => {
    const { app } = h.props.route.params;
    const { summary } = h.queries;
    const shown = AsyncResult.isSuccess(summary) ? shownOf(summary.value) : model.remembered;
    const fixed = app === platformNames.controlPlaneApp;
    const failure = failureOf(summary);
    return PageBody(h, {
      children: SettingsColumn(
        h,
        shown === null
          ? [
              failure === undefined
                ? reading(h, app)
                : ErrorState(h, {
                    key: 'failed',
                    props: { title: `Couldn’t load who can open ${app}`, failure, inline: true },
                  }),
            ]
          : [
              Policy(h, { key: 'policy', props: { app, ...shown, fixed } }),
              fixed
                ? null
                : Tokens(h, {
                    key: 'tokens',
                    props: { route: h.props.route, protect: shown.access.protect, stages: shown.stages },
                  }),
            ],
      ),
    });
  },
});

const titleOf = (app: string) => `Who can open ${app}’s stages`;

/** A first visit's wait: the policy's own rows, since every app has them. */
const reading = <M>(h: Html.H<M>, app: string) =>
  Section(h, {
    title: titleOf(app),
    children: [
      SettingRows(h, [
        SettingRow(h, {
          label: 'Protection',
          children: [
            h.div.class('set-modes').children(
              PROTECT_CHOICES.map((choice) =>
                h.div
                  .key(choice.value)
                  .class('set-mode')
                  .children(
                    Skeleton(h, 'mt-px mb-0.5 size-3.5 rounded-full'),
                    h.div
                      .class('set-mode-text')
                      .children(
                        h.p.class('set-mode-label').children(SkeletonText(h, choice.label)),
                        h.p.class('set-mode-detail').children(SkeletonText(h, choice.detail)),
                      ),
                  ),
              ),
            ),
          ],
        }),
        SettingRow(h, { label: 'Stages', children: [Skeleton(h, 'h-3 w-56')] }),
      ]),
    ],
  })
    .class('set-section')
    .attr('aria-busy', 'true');

/** How long typing rests on what isn't an address before the field says so. */
const ENTRY_PAUSE = Duration.millis(1200);

/**
 * Where focus goes once a person or address is taken off its list, with the button pressed: the
 * button of the one listed after it (else before it), or, none left, the field that adds to it (the
 * members' picker, or the group when it can't be used; the address field).
 */
const RemoveButton = Html.ref('AccessRemove', 'button');
const MembersField = Html.ref('AccessMembers', 'div');
const EmailInput = Html.ref('AccessEmail', 'input');

/** The entry beside `value` in `list`: the one after it, else the one before. */
const besideIn = (list: ReadonlyArray<string>, value: string): string | undefined => {
  const at = list.indexOf(value);
  return at === -1 ? undefined : (list[at + 1] ?? list[at - 1]);
};

/**
 * Whether an app had no one left to add from the platform's members last time, kept in this browser
 * by app: its next load draws that line from the start, rather than the picker it replaces.
 */
const noneMemory = stageMemory('access-none-to-add', Schema.Boolean);

const RememberNone = Command.make(
  'RememberAccessNone',
  { args: { app: Schema.String, none: Schema.Boolean } },
  ({ app, none }) => noneMemory.write(app, none),
);

/** The platform's members the app could let in beside the ones it does: not admins, not its org's. */
const candidatesOf = (
  platform: ReadonlyArray<PlatformMember>,
  owners: ReadonlyArray<string>,
  members: ReadonlyArray<string>,
) =>
  platform
    .filter(
      (m) =>
        m.role !== 'admin' &&
        !owners.some((o) => sameLogin(o, m.github)) &&
        !members.some((x) => sameLogin(x, m.github)),
    )
    .toSorted((a, b) => a.github.localeCompare(b.github));

const PolicyMessage = UiSchema.TaggedEnum({
  PickedProtect: { protect: AppAccess.fields.protect },
  PickedMember: { github: Schema.String },
  RemovedMember: { github: Schema.String },
  EditedEntry: { value: Schema.String },
  PausedEntry: { typed: Schema.String },
  LeftEntry: {},
  AddedEntry: {},
  RemovedEmail: { email: Schema.String },
  ClickedReset: {},
  Submitted: {},
  Confirmed: {},
  ClosedReview: {},
  Saved: {},
  FailedSave: { reason: Schema.String },
  /** The platform's members answered: whether anyone's left to add is remembered. */
  ReadPlatform: {},
});
type Msg = typeof PolicyMessage.Type;
type H = Html.H<Msg>;

/** The access as drafted, made on what's saved. */
interface Drafted extends AppAccess {
  /** The address field's text, trimmed and lowercased. */
  readonly entry: string;
  readonly entryOk: boolean;
  /** What a save sends: an address typed but not added yet goes with the rest, as it's plainly meant to. */
  readonly nextEmails: ReadonlyArray<string>;
}

const draftedOn = (saved: AppAccess, draft: AccessDraft): Drafted => ({
  ...accessAfter(saved, draft),
  entry: draft.typed.trim().toLowerCase(),
  entryOk: typedAddress(draft) !== undefined,
  nextEmails: accessAfter(saved, withTyped(saved, draft)).emails,
});

/** With the address typed on the list, when it's one that isn't there. */
const withTyped = (saved: AppAccess, draft: AccessDraft): AccessDraft => {
  const entry = typedAddress(draft);
  if (entry === undefined) return draft;
  const taken = { ...draft, typed: '' };
  return accessAfter(saved, draft).emails.includes(entry) ? taken : withListed(taken, 'emails', entry, true);
};

/** Everything a save would change, as the review's lines: what goes before what comes. */
const linesOf = (saved: AppAccess, next: Drafted): ReadonlyArray<DiffLine> => {
  const label = (protect: Protect) => PROTECT_CHOICES.find((c) => c.value === protect)!.label;
  const list = (field: string, was: ReadonlyArray<string>, now: ReadonlyArray<string>) => [
    ...was
      .filter((x) => !now.includes(x))
      .map((value) => ({ kind: 'removed' as const, field, value, prose: true })),
    ...now
      .filter((x) => !was.includes(x))
      .map((value) => ({ kind: 'added' as const, field, value, prose: true })),
  ];
  return [
    ...(next.protect === saved.protect
      ? []
      : list('protection', [label(saved.protect)], [label(next.protect)])),
    ...list('member', saved.members, next.members),
    ...list('email', saved.emails, next.nextEmails),
  ];
};

/** The draft someone has under way, wherever they've been since (`Work`). */
const draftIn = (work: Work | undefined, app: string): AccessDraft =>
  work?.places[placeOf(app)]?.access ?? NO_DRAFT;

const Policy = Html.component({
  name: 'AccessPolicy',
  props: Schema.Struct({
    app: AppName,
    org: Schema.String,
    /** Its org's members, who always get in. */
    owners: Schema.Array(Schema.String),
    access: AppAccess,
    stages: Schema.Array(AccessStage),
    /** The console's own app: its sign-in is the platform's, not set here. */
    fixed: Schema.Boolean,
  }),
  // What's drafted is `Work`'s, so it's still there after a look at another page.
  model: Schema.Struct({
    /** The address field's text as it's typed; null until it is, on this visit. */
    typing: Schema.NullOr(Schema.String),
    /**
     * The address field says what's wrong once an entry was tried (added, saved or left) or typing
     * rests on it, not at every key.
     */
    tried: Schema.Boolean,
    /** Bumped when the last member let in goes, so the picker takes focus (`SearchSelect.focus`). */
    focusPicker: Schema.NullOr(Schema.Finite),
    /** No one was left to add last time (null: not known), so that line holds the picker's place. */
    none: Schema.NullOr(Schema.Boolean),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: PolicyMessage,
  reads: {
    work: { owner: WorkKey, optional: true },
  },
  queries: {
    platform: { query: ListMembers, args: () => ({}), onChange: () => PolicyMessage.ReadPlatform() },
    // The tokens a save ends, for its review to count: the section under this reads them anyway.
    activity: {
      query: ListActivity,
      args: ({ props }) => (props.fixed ? undefined : { app: props.app, group: 'access' as const }),
    },
  },
  restore: (model) => ({ ...model, typing: null, asking: false, error: null, focusPicker: null }),
}).make({
  init: ({ props }) => ({
    typing: null,
    tried: false,
    focusPicker: null,
    none: noneMemory.read(props.app),
    asking: false,
    error: null,
  }),
  subscriptions: ({ model }) => {
    const { typing, tried } = model;
    return tried || typing === null || typing.trim() === '' || typedAddress({ ...NO_DRAFT, typed: typing })
      ? []
      : [
          // Restarted by every key: it fires once typing rests.
          Subscription.make('pause', typing, (typed) =>
            Stream.fromEffect(Effect.sleep(ENTRY_PAUSE)).pipe(
              Stream.map(() => PolicyMessage.PausedEntry({ typed })),
            ),
          ),
        ];
  },
  update: ($, message) => {
    const { app, access, fixed } = $.props;
    const { model } = $;
    const draft = draftIn($.reads.work, app);
    const now = accessAfter(access, draft);
    /** The draft as it's now, for `Work` to keep; none once it changes nothing. */
    const drafted = (next: AccessDraft) =>
      WorkMessage.DraftedAccess({ place: placeOf(app), draft: isNoDraft(next) ? null : next });
    const focus = (ref: Parameters<typeof HtmlCommand.Focus.make>[0]['ref']) =>
      HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop);
    switch (message._tag) {
      case 'PickedProtect': {
        const protect = message.protect === access.protect ? null : message.protect;
        return $.send(WorkKey, drafted({ ...draft, protect }));
      }
      // Picking adds to the list above; the picker itself stays empty, ready for the next.
      case 'PickedMember': {
        const { github } = message;
        return now.members.some((m) => sameLogin(m, github))
          ? model
          : $.evolve({ focusPicker: null }).send(
              WorkKey,
              drafted(withListed(draft, 'members', github, true)),
            );
      }
      case 'RemovedMember': {
        const { github } = message;
        const beside = besideIn(now.members, github);
        const next = drafted(withListed(draft, 'members', github, false));
        // The last one gone: on to the picker that adds them, as the address list's last goes to its
        // field. The picker is the field's own, so it moves focus itself; a picker that can't be used
        // yet (members still read) leaves it on the field's group.
        if (beside === undefined && !fixed && AsyncResult.isSuccess($.queries.platform)) {
          return $.evolve({ focusPicker: (model.focusPicker ?? 0) + 1 }).send(WorkKey, next);
        }
        return $.evolve({ focusPicker: null })
          .send(WorkKey, next)
          .run(focus(beside === undefined ? MembersField : RemoveButton.at(`member:${beside}`)));
      }
      case 'EditedEntry':
        return $.evolve({ typing: message.value }).send(WorkKey, drafted({ ...draft, typed: message.value }));
      case 'PausedEntry':
        return message.typed === model.typing ? $.evolve({ tried: true }) : model;
      case 'LeftEntry':
        return $.evolve({ tried: draft.typed.trim() !== '' });
      case 'AddedEntry':
        if (draft.typed.trim() === '') return model;
        return typedAddress(draft) === undefined
          ? $.evolve({ tried: true })
          : $.evolve({ typing: null, tried: false }).send(WorkKey, drafted(withTyped(access, draft)));
      case 'RemovedEmail': {
        const { email } = message;
        const beside = besideIn(now.emails, email);
        return $.send(WorkKey, drafted(withListed(draft, 'emails', email, false))).run(
          focus(beside === undefined ? EmailInput : RemoveButton.at(`email:${beside}`)),
        );
      }
      case 'ClickedReset':
        return $.evolve({ typing: null, tried: false }).send(WorkKey, drafted(NO_DRAFT));
      case 'Submitted': {
        // An address that isn't one stops the save, and says why.
        if (draft.typed.trim() !== '' && typedAddress(draft) === undefined)
          return $.evolve({ tried: true }).run(focus(EmailInput));
        return linesOf(access, draftedOn(access, draft)).length === 0
          ? model
          : $.evolve({ typing: null, tried: false, asking: true, error: null }).send(
              WorkKey,
              drafted(withTyped(access, draft)),
            );
      }
      case 'ClosedReview':
        return $.evolve({ asking: false });
      case 'Confirmed':
        return $.evolve({ error: null }).run(
          SetAccess.make({ app, draft: withTyped(access, draft) }).pipe(
            Command.match({
              onSuccess: () => PolicyMessage.Saved(),
              onFailure: (failure) => PolicyMessage.FailedSave({ reason: failureMessage(failure) }),
            }),
            // The draft goes once the record is read again, so the old access doesn't show meanwhile.
            Command.afterRefetch('5 seconds'),
          ),
        );
      case 'Saved':
        return $.evolve({ typing: null, tried: false, asking: false })
          .send(WorkKey, drafted(NO_DRAFT))
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `access:${app}`, title: 'Saved access', type: 'success' },
          });
      case 'FailedSave':
        return $.evolve({ error: message.reason });
      // As the page first draws it: the saved members, before any picked here.
      case 'ReadPlatform': {
        const { platform } = $.queries;
        if (!AsyncResult.isSuccess(platform)) return model;
        const none = candidatesOf(platform.value, $.props.owners, access.members).length === 0;
        return none === model.none
          ? model
          : $.evolve({ none }).run(RememberNone.make({ app, none }).pipe(Command.asNoop));
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, org, owners, access, stages, fixed } = h.props;
    const { platform, activity } = h.queries;
    const draft = draftIn(h.reads.work, app);
    const d = draftedOn(access, draft);
    const lines = linesOf(access, d);
    const changed = lines.length > 0;
    const touched = changed || draft.typed !== '';
    const undeployed = stages.every((stage) => !stage.deployed);
    const tokens = AsyncResult.isSuccess(activity) ? tokensOf(activity.value.items, Date.now()) : [];
    const valid = tokens.filter((token) => token.state === 'valid').length;
    return Section(h, {
      title: titleOf(app),
      note: HelpTip(h, {
        key: 'help',
        props: {
          label: 'About who can open them',
          text: `Members of ${org} and platform admins always get in.`,
        },
      }),
      children: [
        fixed
          ? h.p
              .class('set-lead')
              .children('The console is the platform’s own app: only platform members sign in to it.')
          : null,
        SettingRows(h, [
          SettingRow(h, { label: 'Protection', children: [protection(h, d.protect, fixed)] }),
          SettingRow(h, {
            label: 'Stages',
            children: [
              h.ul
                .class('set-stages')
                .attr('aria-label', 'Stages')
                .children(stages.map((stage) => stageRow(h, stage, d.protect))),
            ],
          }),
          // Every stage open: nobody is let in by name. The lists are kept for when one is protected again.
          d.protect === 'none'
            ? null
            : SettingRow(h, {
                label: 'Platform members',
                help: `People on the platform outside ${org}, signing in with GitHub.`,
                children: [
                  membersField(h, {
                    org,
                    owners,
                    members: d.members,
                    platform: AsyncResult.isSuccess(platform) ? platform.value : undefined,
                    failure: failureOf(platform),
                    fixed,
                    focusPicker: model.focusPicker,
                    none: model.none === true,
                  }),
                ],
              }),
          d.protect === 'none'
            ? null
            : SettingRow(h, {
                label: 'Email addresses',
                help: 'Anyone else, signing in with that address. @example.com lets in every address at a domain.',
                children: [emailsField(h, draft.typed, d, model.tried, fixed)],
              }),
        ]),
        fixed
          ? null
          : h.div.class('set-foot').children(
              Button(h, { size: 's', variant: 'primary', disabled: !changed })
                .id(h.id('save'))
                .attrs({
                  title: changed ? undefined : 'Nothing to save',
                  'aria-description': changed ? undefined : 'Nothing to save',
                })
                .on('click', PolicyMessage.Submitted())
                .children('Save'),
              touched
                ? Button(h, { size: 's', variant: 'link' })
                    .key('reset')
                    .on('click', PolicyMessage.ClickedReset())
                    .children('Reset')
                : null,
            ),
        ReviewDialog(h, {
          key: 'review',
          open: model.asking,
          title: `Change who can open ${app}`,
          where: { app, undeployed },
          target: ['stage protection and access'],
          access: whoOf(lines, access, d, undeployed),
          body: [
            Diff(h, { lines }),
            h.p
              .class('set-note')
              .children(
                undeployed
                  ? 'prod takes this policy when the first deploy creates it.'
                  : `Saving signs everyone out of protected stages until they sign in again${
                      valid === 0
                        ? ''
                        : `, and ends the ${valid === 1 ? 'access token' : `${valid} access tokens`} still valid`
                    }.`,
              ),
          ],
          confirmLabel: 'Save access',
          running: h.isRunning(SetAccess),
          error: model.error,
          returnTo: h.id('save'),
          onConfirm: PolicyMessage.Confirmed(),
          onClose: PolicyMessage.ClosedReview(),
        }),
      ],
    }).class('set-section');
  },
});

/**
 * Whose access changes, for the review's band: who's let in, who no longer is, and everyone a new key signs
 * out.
 */
const whoOf = (
  lines: ReadonlyArray<DiffLine>,
  saved: AppAccess,
  next: Drafted,
  undeployed: boolean,
): string => {
  const who = (kind: DiffLine['kind']) =>
    lines.filter((line) => line.kind === kind && line.field !== 'protection').map((line) => line.value);
  const gain = who('added');
  const lose = who('removed');
  return [
    gain.length === 0 ? '' : `${listed(gain)} let in`,
    lose.length === 0 ? '' : `${listed(lose)} no longer let in`,
    next.protect === saved.protect ? '' : PROTECT_CHOICES.find((c) => c.value === next.protect)!.label,
    undeployed ? '' : 'everyone on a protected stage signs in again',
  ]
    .filter(Boolean)
    .join(' · ');
};

const protection = (h: H, value: Protect, fixed: boolean) => {
  const name = h.id('protect');
  return h.div
    .class('set-modes')
    .attrs({ role: 'radiogroup', 'aria-label': 'Stage protection' })
    .children(
      PROTECT_CHOICES.map((choice) =>
        h.label
          .key(choice.value)
          .class('set-mode')
          .children(
            h.input
              .class('check')
              .attrs({
                type: 'radio',
                name,
                value: choice.value,
                'aria-labelledby': `${name}-${choice.value}`,
                'aria-describedby': `${name}-${choice.value}-detail`,
              })
              .disabled(fixed)
              .checked(value === choice.value)
              .on('change', PolicyMessage.PickedProtect({ protect: choice.value })),
            h.span
              .class('set-mode-text')
              .children(
                h.span.id(`${name}-${choice.value}`).class('set-mode-label').children(choice.label),
                h.span.id(`${name}-${choice.value}-detail`).class('set-mode-detail').children(choice.detail),
              ),
          ),
      ),
    );
};

/** A stage, whether the policy as drafted closes it, and where it answers. */
const stageRow = (h: H, stage: AccessStage, protect: Protect) =>
  h.li
    .key(stage.stage)
    .class('set-stage')
    .children(
      h.span.class('set-stage-name').children(StageName(h, stage.stage)),
      h.span
        .class('set-stage-who')
        .children(
          stageProtected(protect, stage.stage)
            ? [Icon(h, 'lock', 's'), Term(h, { key: `term:${stage.stage}`, props: { term: 'protected' } })]
            : 'Public',
        ),
      h.span
        .class('set-stage-host')
        .children(
          stage.deployed
            ? stage.host
            : [stage.host, 'not deployed yet'].filter((part) => part !== undefined).join(' · '),
        ),
    );

/**
 * Platform members the app lets in beside its org's, and a pick of the others: not its org's
 * members or platform admins, who always get in.
 */
const membersField = (
  h: H,
  options: {
    readonly org: string;
    readonly owners: ReadonlyArray<string>;
    readonly members: ReadonlyArray<string>;
    readonly platform: ReadonlyArray<PlatformMember> | undefined;
    /** Why the platform's members couldn't be read. */
    readonly failure: ApiFailure | undefined;
    readonly fixed: boolean;
    readonly focusPicker: number | null;
    /** No one was left to add last time: while the members are read, that line holds the place. */
    readonly none: boolean;
  },
) => {
  const { org, owners, members, platform, fixed, focusPicker } = options;
  const candidates = candidatesOf(platform ?? [], owners, members);
  // Someone let in who has since joined the org, or left the platform (the API refuses a list with them).
  const hintOf = (github: string) =>
    platform !== undefined && !platform.some((m) => sameLogin(m.github, github))
      ? h.span.class('set-warn').children('Not a platform member')
      : owners.some((o) => sameLogin(o, github))
        ? `In ${org}`
        : 'GitHub';
  // A group focus can land on once the last member let in is taken off the list.
  return h.div
    .ref(MembersField)
    .class('set-people')
    .attrs({ role: 'group', 'aria-label': 'Platform members let in', tabindex: '-1' })
    .children(
      members.length === 0
        ? null
        : h.ul
            .class('set-list')
            .attr('aria-label', 'Platform members')
            .children(
              members.map((m) =>
                person(h, m, {
                  label: [MemberName(h, m)],
                  hint: [hintOf(m)],
                  fixed,
                  onRemove: PolicyMessage.RemovedMember({ github: m }),
                  ref: RemoveButton.at(`member:${m}`),
                }),
              ),
            ),
      // The picker only when there's someone to pick; else a line says there isn't, in the picker's
      // height, so what's under it stays put whichever it turns out to be. A read that failed says
      // so in the same place, and at that height.
      platform === undefined && options.failure !== undefined
        ? h.div.class('set-none').children(
            ErrorState(h, {
              key: 'members-error',
              props: {
                title: 'Couldn’t load the platform’s members',
                inline: true,
                flush: true,
                failure: options.failure,
              },
            }),
          )
        : (platform !== undefined && candidates.length === 0) || (platform === undefined && options.none)
          ? h.p
              .class('set-none')
              .children(platform === undefined ? SkeletonText(h, NONE_TO_ADD) : NONE_TO_ADD)
          : fixed
            ? null
            : SearchSelect(h, {
                key: 'member-picker',
                props: {
                  label: 'Platform members',
                  name: 'Platform members',
                  options: candidates.map((m) => ({ value: m.github, label: m.github, avatar: m.github })),
                  value: null,
                  placeholder: platform === undefined ? 'Loading members…' : 'Add a platform member',
                  loading: platform === undefined,
                  focus: focusPicker,
                },
                onEmit: { Picked: ({ value }) => PolicyMessage.PickedMember({ github: value }) },
              }),
    );
};

const NONE_TO_ADD = 'No other platform members';

/** Anyone else, by address or by domain. Enter adds what's typed to the list. */
const emailsField = (h: H, typed: string, d: Drafted, tried: boolean, fixed: boolean) => {
  const id = h.id('emails');
  const wrong = tried && d.entry !== '' && !d.entryOk;
  const why =
    d.entry === '' || !d.entryOk
      ? 'Type an address or @domain'
      : d.emails.includes(d.entry)
        ? 'Already let in'
        : undefined;
  return h.div.class('set-people').children(
    d.emails.length === 0
      ? null
      : h.ul
          .class('set-list')
          .attr('aria-label', 'Email addresses')
          .children(
            d.emails.map((email) =>
              person(h, email, {
                label: [h.span.class('truncate').attr('title', email).children(email)],
                hint: [email.startsWith('@') ? `every address at ${email.slice(1)}` : null],
                fixed,
                onRemove: PolicyMessage.RemovedEmail({ email }),
                ref: RemoveButton.at(`email:${email}`),
              }),
            ),
          ),
    fixed
      ? null
      : h.div.class('set-inline').children(
          h.input
            .id(id)
            .ref(EmailInput)
            .class('ctl')
            .attrs({
              'data-size': 's',
              'aria-label': 'Email address or domain',
              autocomplete: 'off',
              autocapitalize: 'none',
              spellcheck: 'false',
              placeholder: 'name@example.com or @example.com',
              'aria-describedby': wrong ? `${id}-error` : undefined,
              'aria-invalid': wrong ? 'true' : undefined,
            })
            .value(typed)
            .on('input', ({ value }) => PolicyMessage.EditedEntry({ value }))
            .on('blur', PolicyMessage.LeftEntry())
            .on('keydown', ({ key }) => (key === 'Enter' ? PolicyMessage.AddedEntry() : undefined), {
              preventDefault: true,
            }),
          Button(h, { size: 's', disabled: why !== undefined })
            .attrs({ 'aria-label': 'Add address', title: why, 'aria-description': why })
            .on('click', PolicyMessage.AddedEntry())
            .children('Add'),
        ),
    wrong
      ? h.p
          .id(`${id}-error`)
          .class('field-error')
          .children('Enter an address like name@example.com, or a domain like @example.com.')
      : null,
  );
};

/** One person or address let in: who, a note on them, and a button that takes them off the list. */
const person = <L extends View.Children<Msg>, T extends View.Children<Msg>>(
  h: H,
  name: string,
  options: {
    readonly label: L;
    readonly hint: T;
    readonly fixed: boolean;
    readonly onRemove: Msg;
    readonly ref: ReturnType<typeof RemoveButton.at>;
  },
) =>
  h.li
    .key(name)
    .class('set-person')
    .children(
      h.span.class('set-person-name').children(options.label),
      h.span.class('set-person-note').children(options.hint),
      options.fixed
        ? null
        : IconButton(h, { icon: 'x', label: `Remove ${name}`, size: 'xs' })
            .ref(options.ref)
            .on('click', options.onRemove),
    );
