/**
 * An org's description and the GitHub account it links. Its owners change them here, both saved by
 * one review; everyone else in it reads them. The account decides whose repositories CI may deploy
 * the org's apps from, so changing it comes under the access band.
 */
import { GITHUB_LOGIN_PATTERN, type OrgRecord } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { listDayFormat } from '#domain/format';
import { managesOrg } from '#domain/orgs';
import { GetOrg } from '../../queries/orgs.ts';
import { GetMe } from '../../queries/session.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Diff } from '../../ui/Diff.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Button, ExternalLink, KeyValues, Section, Skeleton } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { UpdateOrg } from './commands.ts';

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

const ABOUT_GITHUB =
  'CI deploys of the org’s apps are also accepted from this account’s repositories, beside platform members’ own.';

const GeneralMessage = UiSchema.TaggedEnum({
  EditedDescription: { value: Schema.String },
  EditedGithub: { value: Schema.String },
  ClickedDiscard: {},
  Submitted: {},
  Confirmed: {},
  ClosedReview: {},
  Saved: {},
  Failed: { reason: Schema.String },
});
type Msg = typeof GeneralMessage.Type;
type H = Html.H<Msg>;

/** Both values, as they are or as they'd be. */
const Values = Schema.Struct({ description: Schema.String, github: Schema.String });
type Values = typeof Values.Type;

const savedOf = (org: OrgRecord): Values => ({
  description: org.description ?? '',
  github: org.github ?? '',
});

export const OrgGeneral = Html.component({
  name: 'OrgGeneral',
  props: Schema.Struct({
    org: Schema.String,
    /** Whether the reader owned it last time: which of its two forms it's drawn as while it's read. */
    manages: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** Drafts; null is the org's own value. */
    description: Schema.NullOr(Schema.String),
    github: Schema.NullOr(Schema.String),
    /** What's being asked about; kept as its review closes, so it fades out with its words. */
    asked: Schema.NullOr(Schema.Struct({ from: Values, to: Values })),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: GeneralMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  restore: (model) => ({ ...model, asked: null, asking: false, error: null }),
  queries: {
    org: { query: GetOrg, args: ({ props }) => ({ org: props.org }) },
    me: { query: GetMe, args: () => ({}) },
  },
}).make({
  init: () => ({ description: null, github: null, asked: null, asking: false, error: null }),
  update: {
    EditedDescription: ($, { value }) => $.evolve({ description: value }),
    EditedGithub: ($, { value }) => $.evolve({ github: value }),
    ClickedDiscard: ($) => $.evolve({ description: null, github: null }),
    Submitted: ($) => {
      const { org } = $.queries;
      if (!AsyncResult.isSuccess(org)) return $.model;
      const from = savedOf(org.value);
      const to = draftOf(from, $.model);
      return isChanged(from, to) && isAccount(to.github)
        ? $.evolve({ asked: { from, to }, asking: true, error: null })
        : $.model;
    },
    ClosedReview: ($) => $.evolve({ asking: false, error: null }),
    Confirmed: ($) => {
      const { asked } = $.model;
      if (asked === null) return $.model;
      const { from, to } = asked;
      return $.evolve({ error: null }).run(
        UpdateOrg.make({
          org: $.props.org,
          payload: {
            ...(from.description === to.description ? {} : { description: to.description }),
            ...(from.github === to.github ? {} : { github: to.github === '' ? null : to.github }),
          },
        }).pipe(
          Command.match({
            onSuccess: () => GeneralMessage.Saved(),
            onFailure: (failure) => GeneralMessage.Failed({ reason: failureMessage(failure) }),
          }),
          // The drafts give way to the org once it's read again, so the old values don't flash back.
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    Saved: ($) =>
      $.evolve({ asking: false, description: null, github: null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `org:${$.props.org}:general`, title: `Saved ${$.props.org}`, type: 'success' },
      }),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const org = AsyncResult.isSuccess(h.queries.org) ? h.queries.org.value : undefined;
    const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    const manages = org === undefined || me === undefined ? h.props.manages : managesOrg(org, me);
    const day = listDayFormat(h.reads.prefs?.utc === true);
    return Section(h, {
      title: 'General',
      ...(org === undefined
        ? {}
        : {
            note: `created ${day(org.createdAt) ?? 'today'}${org.createdBy === 'platform' ? '' : ` by ${org.createdBy}`}`,
          }),
      children: [
        manages ? form(h, org, model) : facts(h, org),
        model.asked === null || org === undefined
          ? null
          : ReviewDialog(h, {
              key: 'save',
              open: model.asking,
              title: `Change ${org.name}`,
              where: { org: org.name },
              ...reviewOf(h, org, model.asked),
              running: h.isRunning(UpdateOrg),
              error: model.error,
              onConfirm: GeneralMessage.Confirmed(),
              onClose: GeneralMessage.ClosedReview(),
            }),
      ],
    });
  },
});

const draftOf = (
  saved: Values,
  model: { readonly description: string | null; readonly github: string | null },
): Values => ({
  description: (model.description ?? saved.description).trim(),
  github: (model.github ?? saved.github).trim(),
});

const isChanged = (from: Values, to: Values) =>
  from.description !== to.description || from.github !== to.github;

/** An account GitHub could have, or none. */
const isAccount = (github: string) => github === '' || GITHUB_LOGIN_PATTERN.test(github);

const reviewOf = (h: H, org: OrgRecord, { from, to }: { readonly from: Values; readonly to: Values }) => {
  const linked = from.github !== to.github;
  const lines = (field: string, was: string, now: string, prose: boolean) =>
    was === now
      ? []
      : [
          { kind: 'removed' as const, field, value: was === '' ? 'none' : was, prose },
          { kind: 'added' as const, field, value: now === '' ? 'none' : now, prose },
        ];
  return {
    ...(linked
      ? {
          access: `${org.name} · CI deploys ${to.github === '' ? 'only from platform members’ repositories' : `from github.com/${to.github}`}`,
        }
      : {}),
    body: [
      Diff(h, {
        lines: [
          ...lines('description', from.description, to.description, true),
          ...lines('github account', from.github, to.github, false),
        ],
      }),
      linked
        ? h.p
            .class('set-note')
            .children(
              [
                from.github === ''
                  ? ''
                  : `CI deploys from github.com/${from.github} stop being accepted, unless it’s a platform member’s.`,
                to.github === ''
                  ? ''
                  : `CI may deploy the apps of ${org.name} from repositories of github.com/${to.github}.`,
              ]
                .filter(Boolean)
                .join(' '),
            )
        : null,
    ],
    confirmLabel: 'Save',
  };
};

const form = (
  h: H,
  org: OrgRecord | undefined,
  model: { readonly description: string | null; readonly github: string | null },
) => {
  const saved = org === undefined ? { description: '', github: '' } : savedOf(org);
  const draft = draftOf(saved, model);
  const changed = org !== undefined && isChanged(saved, draft);
  const wrong = !isAccount(draft.github);
  const description = h.id('description');
  const github = h.id('github');
  return h.form
    .class('org-form')
    .attr('novalidate', '')
    .on('submit', GeneralMessage.Submitted())
    .children(
      h.div.class('field').children(
        h.label.class('field-label').attr('for', description).children('Description'),
        h.input
          .id(description)
          .class('ctl')
          .attrs({
            maxlength: String(DESCRIPTION_MAX),
            autocomplete: 'off',
            'aria-describedby': h.id('description-hint'),
            readonly: org === undefined ? '' : undefined,
          })
          .value(model.description ?? saved.description)
          .on('input', ({ value }) => GeneralMessage.EditedDescription({ value })),
        h.p
          .id(h.id('description-hint'))
          .class('field-hint')
          .children('Shown under the org’s name in the list of orgs.'),
      ),
      h.div.class('field').children(
        h.div
          .class('org-label')
          .children(
            h.label.class('field-label').attr('for', github).children('GitHub account'),
            HelpTip(h, { key: 'github', props: { label: 'About the GitHub account', text: ABOUT_GITHUB } }),
          ),
        h.div.class('ctl-affix').children(
          h.span.class('ctl-affix-text').attr('aria-hidden', 'true').children('github.com/'),
          h.input
            .id(github)
            .class('ctl mono')
            .attrs({
              autocomplete: 'off',
              spellcheck: 'false',
              placeholder: org === undefined ? undefined : 'Not linked',
              'aria-invalid': wrong ? 'true' : undefined,
              'aria-describedby': wrong ? h.id('github-error') : undefined,
              readonly: org === undefined ? '' : undefined,
            })
            .value(model.github ?? saved.github)
            .on('input', ({ value }) => GeneralMessage.EditedGithub({ value })),
        ),
        wrong
          ? h.p
              .id(h.id('github-error'))
              .class('field-error')
              .children('Up to 39 letters, digits and single hyphens, not starting or ending with one.')
          : null,
      ),
      h.div.class('flex gap-2').children(
        Button(h, { size: 's', variant: 'primary', type: 'submit', disabled: !changed || wrong })
          .attr('title', changed ? undefined : 'Nothing to save')
          .children('Save'),
        changed
          ? Button(h, { size: 's', variant: 'link' })
              .on('click', GeneralMessage.ClickedDiscard())
              .children('Discard')
          : null,
      ),
    );
};

/** For a member who doesn't own it: as they are. */
const facts = (h: H, org: OrgRecord | undefined) =>
  KeyValues(h, [
    [
      'Description',
      org === undefined
        ? Skeleton(h, 'h-3 w-56')
        : org.description === undefined || org.description === ''
          ? h.span.class('t-secondary').children('None')
          : org.description,
    ],
    [
      'GitHub account',
      org === undefined
        ? Skeleton(h, 'h-3 w-32')
        : org.github === undefined
          ? h.span.class('t-secondary').children('Not linked')
          : ExternalLink(h, `https://github.com/${org.github}`, `github.com/${org.github}`),
    ],
  ]);
